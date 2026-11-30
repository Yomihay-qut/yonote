package main

import (
	"encoding/json"
	"net/http"
	"strings"
	"time"
)

type apiKeyInfo struct {
	ID         string   `json:"id"`
	Name       string   `json:"name"`
	Prefix     string   `json:"prefix"`
	Scopes     []string `json:"scopes"`
	FolderIDs  []string `json:"folderIds"`
	CreatedAt  string   `json:"createdAt"`
	LastUsedAt string   `json:"lastUsedAt"`
}

type agentPrincipal struct {
	User      user
	KeyID     string
	KeyName   string
	lastUsed  string
	Scopes    map[string]bool
	FolderIDs []string
	FolderSet map[string]bool
}

func (p agentPrincipal) hasScope(scope string) bool {
	return p.Scopes[scope]
}

func (p agentPrincipal) folderAllowed(folderID string) bool {
	if len(p.FolderIDs) == 0 {
		return true
	}
	return p.FolderSet[folderID]
}

var validAgentScopes = map[string]bool{
	"read":  true,
	"write": true,
	"todo":  true,
}

// --- User-facing API Key management (requires device session token, never an API key) ---

func (a *app) listAPIKeys(w http.ResponseWriter, r *http.Request, u user) error {
	rows, e := a.db.Query(
		"SELECT id,name,prefix,scopes,folder_ids,created_at,COALESCE(last_used_at,'') FROM api_keys WHERE user_id=? ORDER BY created_at DESC",
		u.ID,
	)
	if e != nil {
		return e
	}
	defer rows.Close()
	out := []apiKeyInfo{}
	for rows.Next() {
		var item apiKeyInfo
		var scopesRaw, foldersRaw string
		if e = rows.Scan(&item.ID, &item.Name, &item.Prefix, &scopesRaw, &foldersRaw, &item.CreatedAt, &item.LastUsedAt); e != nil {
			return e
		}
		if len(item.Prefix) > 6 {
			item.Prefix = item.Prefix[:6]
		}
		_ = json.Unmarshal([]byte(scopesRaw), &item.Scopes)
		_ = json.Unmarshal([]byte(foldersRaw), &item.FolderIDs)
		if item.Scopes == nil {
			item.Scopes = []string{}
		}
		if item.FolderIDs == nil {
			item.FolderIDs = []string{}
		}
		out = append(out, item)
	}
	output(w, 200, out)
	return rows.Err()
}

func (a *app) createAPIKey(w http.ResponseWriter, r *http.Request, u user) error {
	var in struct {
		Name      string   `json:"name"`
		Scopes    []string `json:"scopes"`
		FolderIDs []string `json:"folderIds"`
	}
	if e := decodeLimit(w, r, &in, 4<<10); e != nil {
		return e
	}
	name := strings.TrimSpace(in.Name)
	if len(name) < 1 || len(name) > 80 {
		return bad("密钥名称需为 1–80 字符")
	}
	seenScope := map[string]bool{}
	scopes := []string{}
	for _, s := range in.Scopes {
		s = strings.TrimSpace(s)
		if !validAgentScopes[s] {
			return bad("不支持的权限项：" + s)
		}
		if !seenScope[s] {
			seenScope[s] = true
			scopes = append(scopes, s)
		}
	}
	if len(scopes) == 0 {
		return bad("请至少选择一项权限")
	}
	seenFolder := map[string]bool{}
	folderIDs := []string{}
	for _, fid := range in.FolderIDs {
		fid = strings.TrimSpace(fid)
		if len(fid) > 80 {
			return bad("文件夹 ID 无效")
		}
		if !seenFolder[fid] {
			seenFolder[fid] = true
			folderIDs = append(folderIDs, fid)
		}
	}
	var count int
	if e := a.db.QueryRow("SELECT count(*) FROM api_keys WHERE user_id=?", u.ID).Scan(&count); e != nil {
		return e
	}
	if count >= 30 {
		return bad("最多可创建 30 个接入密钥")
	}

	rawKey := "yn_" + randomToken()
	prefix := rawKey[:6]
	id := randomID()
	createdAt := now()
	scopesJSON, _ := json.Marshal(scopes)
	foldersJSON, _ := json.Marshal(folderIDs)

	if _, e := a.db.Exec(
		"INSERT INTO api_keys(id,user_id,name,prefix,key_hash,scopes,folder_ids,created_at,last_used_at) VALUES(?,?,?,?,?,?,?,?,?)",
		id, u.ID, name, prefix, hashToken(rawKey), string(scopesJSON), string(foldersJSON), createdAt, "",
	); e != nil {
		return e
	}
	output(w, 201, map[string]any{
		"key": rawKey,
		"item": apiKeyInfo{
			ID:        id,
			Name:      name,
			Prefix:    prefix,
			Scopes:    scopes,
			FolderIDs: folderIDs,
			CreatedAt: createdAt,
		},
	})
	return nil
}

func (a *app) revokeAPIKey(w http.ResponseWriter, r *http.Request, u user) error {
	if _, e := a.db.Exec("DELETE FROM api_keys WHERE user_id=? AND id=?", u.ID, r.PathValue("id")); e != nil {
		return e
	}
	output(w, 200, map[string]bool{"ok": true})
	return nil
}

// --- Scoped Agent Authentication & Rate Limiting ---

func (a *app) authenticateAgent(r *http.Request) (agentPrincipal, error) {
	auth := r.Header.Get("Authorization")
	if !strings.HasPrefix(auth, "Bearer ") {
		return agentPrincipal{}, apiError{401, "缺少有效密钥"}
	}
	rawKey := strings.TrimSpace(strings.TrimPrefix(auth, "Bearer "))
	if !strings.HasPrefix(rawKey, "yn_") || len(rawKey) < 20 || len(rawKey) > 128 {
		return agentPrincipal{}, apiError{401, "密钥无效或已吊销"}
	}
	var p agentPrincipal
	var scopesRaw, foldersRaw string
	e := a.db.QueryRow(
		`SELECT k.id,k.name,k.scopes,k.folder_ids,COALESCE(k.last_used_at,''),u.id,u.username,u.admin,u.quota,u.disabled
		 FROM api_keys k JOIN users u ON u.id=k.user_id
		 WHERE k.key_hash=?`,
		hashToken(rawKey),
	).Scan(&p.KeyID, &p.KeyName, &scopesRaw, &foldersRaw, &p.lastUsed, &p.User.ID, &p.User.Username, &p.User.Admin, &p.User.Quota, &p.User.Disabled)
	if e != nil || p.User.Disabled {
		return agentPrincipal{}, apiError{401, "密钥无效或已吊销"}
	}
	var scopes []string
	_ = json.Unmarshal([]byte(scopesRaw), &scopes)
	p.Scopes = map[string]bool{}
	for _, s := range scopes {
		p.Scopes[s] = true
	}
	_ = json.Unmarshal([]byte(foldersRaw), &p.FolderIDs)
	p.FolderSet = map[string]bool{}
	for _, f := range p.FolderIDs {
		p.FolderSet[f] = true
	}
	return p, nil
}

func (a *app) markAgentUsed(p agentPrincipal) {
	if activityDue(p.lastUsed) {
		_, _ = a.db.Exec("UPDATE api_keys SET last_used_at=? WHERE id=? AND COALESCE(last_used_at,'')=?", now(), p.KeyID, p.lastUsed)
	}
}

func (a *app) checkAgentRate(keyID string) bool {
	a.agentMu.Lock()
	defer a.agentMu.Unlock()
	at := a.agentHits[keyID]
	if time.Since(at.start) > time.Minute {
		at = attempt{start: time.Now()}
	}
	at.count++
	a.agentHits[keyID] = at
	if len(a.agentHits) > 4096 {
		for k, v := range a.agentHits {
			if time.Since(v.start) > time.Minute {
				delete(a.agentHits, k)
			}
		}
	}
	return at.count <= 90
}

type agentHandler func(http.ResponseWriter, *http.Request, agentPrincipal) error

func (a *app) authAgent(requiredScope string, h agentHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		p, e := a.authenticateAgent(r)
		if e != nil {
			fail(w, e)
			return
		}
		if !a.checkAgentRate(p.KeyID) {
			w.Header().Set("Retry-After", "60")
			fail(w, apiError{429, "请求过于频繁，请稍后再试"})
			return
		}
		if requiredScope != "" && !p.hasScope(requiredScope) {
			fail(w, apiError{403, "当前密钥无此操作权限"})
			return
		}
		a.markAgentUsed(p)
		if e = h(w, r, p); e != nil {
			fail(w, e)
		}
	}
}
