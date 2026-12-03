package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func (c *testClient) agentRequest(key, method, path string, body any) *httptest.ResponseRecorder {
	c.t.Helper()
	var b *bytes.Reader
	if body != nil {
		raw, e := json.Marshal(body)
		if e != nil {
			c.t.Fatal(e)
		}
		b = bytes.NewReader(raw)
	} else {
		b = bytes.NewReader(nil)
	}
	r := httptest.NewRequest(method, path, b)
	r.Header.Set("Content-Type", "application/json")
	if key != "" {
		r.Header.Set("Authorization", "Bearer "+key)
	}
	w := httptest.NewRecorder()
	c.h.ServeHTTP(w, r)
	return w
}

func TestMarkdownRoundTripAndAppendPreservesImages(t *testing.T) {
	md := "# 今日计划\n\n- [ ] 写文档\n- [x] **发布** `v0.7.0`\n\n| 药物 | 剂量 |\n| --- | --- |\n| **丙戊酸钠** | `500mg` |\n| 阿立哌唑 | 2.5mg |\n\n> 保持简洁\n\n```go\nfmt.Println(\"ok\")\n```"
	doc := markdownToDoc(md)
	out := docToMarkdown(doc)
	for _, want := range []string{"# 今日计划", "- [ ] 写文档", "- [x] **发布** `v0.7.0`", "| 药物 | 剂量 |", "| **丙戊酸钠** | `500mg` |", "> 保持简洁", "```go", `fmt.Println("ok")`} {
		if !strings.Contains(out, want) {
			t.Fatalf("round-trip missing %q in:\n%s", want, out)
		}
	}
	if plain := docPlainText(doc); !strings.Contains(plain, "丙戊酸钠 | 500mg") {
		t.Fatalf("table plainText extraction missing cell content: %q", plain)
	}
	// Existing image node must survive appendMarkdownToDoc
	content := doc["content"].([]any)
	content = append(content, map[string]any{"type": "image", "attrs": map[string]any{"src": "attachment://img1"}})
	doc["content"] = content
	merged := appendMarkdownToDoc(doc, "## 补充\n\n晚间复盘")
	raw, _ := json.Marshal(merged)
	if !strings.Contains(string(raw), "attachment://img1") || !strings.Contains(string(raw), "晚间复盘") {
		t.Fatalf("append lost image or new text: %s", string(raw))
	}
}

func TestAPIKeyLifecycleAndPrivilegeSeparation(t *testing.T) {
	c := newTestClient(t)
	var created struct {
		Key  string `json:"key"`
		Item struct {
			ID string `json:"id"`
		} `json:"item"`
	}
	mustJSON(t, c.request("POST", "/api/keys", map[string]any{
		"name":   "Codex",
		"scopes": []string{"read", "write", "todo"},
	}), 201, &created)
	if !strings.HasPrefix(created.Key, "yn_") || created.Item.ID == "" {
		t.Fatalf("expected yn_ prefix and item.id, got %q %q", created.Key, created.Item.ID)
	}

	// List keys returns metadata without secret
	listW := c.request("GET", "/api/keys", nil)
	if listW.Code != 200 || strings.Contains(listW.Body.String(), created.Key) {
		t.Fatalf("list keys leaked secret or failed: %d %s", listW.Code, listW.Body.String())
	}

	// API key must NOT work on user/admin/device/key/sync/purge endpoints
	for _, tc := range []struct{ m, p string }{
		{"GET", "/api/me"},
		{"GET", "/api/admin/users"},
		{"GET", "/api/devices"},
		{"GET", "/api/keys"},
		{"POST", "/api/sync"},
		{"DELETE", "/api/records/note1"},
	} {
		w := c.agentRequest(created.Key, tc.m, tc.p, nil)
		if w.Code != 401 {
			t.Fatalf("API key allowed on %s %s: HTTP %d", tc.m, tc.p, w.Code)
		}
	}

	// Device token must NOT work on /api/agent/* or /mcp
	if w := c.request("GET", "/api/agent/notes", nil); w.Code != 401 {
		t.Fatalf("device token allowed on /api/agent/notes: %d", w.Code)
	}
	if w := c.request("POST", "/mcp", map[string]any{"jsonrpc": "2.0", "id": 1, "method": "ping"}); w.Code != 401 {
		t.Fatalf("device token allowed on /mcp: %d", w.Code)
	}

	// API key works on /api/agent/notes, then stops immediately after revocation
	if w := c.agentRequest(created.Key, "GET", "/api/agent/notes", nil); w.Code != 200 {
		t.Fatalf("agent list notes failed: %d %s", w.Code, w.Body.String())
	}
	mustJSON(t, c.request("DELETE", "/api/keys/"+created.Item.ID, nil), 200, nil)
	if w := c.agentRequest(created.Key, "GET", "/api/agent/notes", nil); w.Code != 401 {
		t.Fatalf("revoked key still accepted: %d", w.Code)
	}
}

func TestAgentScopesFolderIsolationAndSoftDelete(t *testing.T) {
	c := newTestClient(t)
	// Seed two folders and two notes via normal sync
	c.push(record{ID: "folder-work", Kind: "folder", Value: map[string]any{"name": "工作", "module": "note"}}, 0)
	c.push(record{ID: "folder-priv", Kind: "folder", Value: map[string]any{"name": "私密", "module": "note"}}, 0)
	c.push(record{ID: "note-work-1", Kind: "note", Value: map[string]any{"title": "周报", "folderId": "folder-work", "plainText": "工作内容", "content": markdownToDoc("工作内容")}}, 0)
	c.push(record{ID: "note-priv-1", Kind: "note", Value: map[string]any{"title": "密码本", "folderId": "folder-priv", "plainText": "绝密", "content": markdownToDoc("绝密")}}, 0)

	// 1. Read-only key
	var ro struct{ Key string }
	mustJSON(t, c.request("POST", "/api/keys", map[string]any{"name": "RO", "scopes": []string{"read"}}), 201, &ro)
	if w := c.agentRequest(ro.Key, "POST", "/api/agent/notes", map[string]any{"title": "x", "markdown": "y"}); w.Code != 403 {
		t.Fatalf("read-only key created note: %d", w.Code)
	}
	if w := c.agentRequest(ro.Key, "POST", "/api/agent/todos", map[string]any{"title": "x"}); w.Code != 403 {
		t.Fatalf("read-only key created todo: %d", w.Code)
	}

	// 2. Folder-restricted key (only folder-work)
	var scoped struct{ Key string }
	mustJSON(t, c.request("POST", "/api/keys", map[string]any{
		"name":      "WorkOnly",
		"scopes":    []string{"read", "write"},
		"folderIds": []string{"folder-work"},
	}), 201, &scoped)

	listW := c.agentRequest(scoped.Key, "GET", "/api/agent/notes", nil)
	if listW.Code != 200 || !strings.Contains(listW.Body.String(), "note-work-1") || strings.Contains(listW.Body.String(), "note-priv-1") {
		t.Fatalf("folder isolation failed in list: %s", listW.Body.String())
	}
	if w := c.agentRequest(scoped.Key, "GET", "/api/agent/notes/note-priv-1", nil); w.Code != 403 {
		t.Fatalf("folder-scoped key read private note: %d", w.Code)
	}
	if w := c.agentRequest(scoped.Key, "POST", "/api/agent/notes", map[string]any{"title": "bad", "folderId": "folder-priv", "markdown": "x"}); w.Code != 403 {
		t.Fatalf("folder-scoped key wrote to private folder: %d", w.Code)
	}

	// 3. Soft-delete only (note moves to trash, not purged)
	mustJSON(t, c.agentRequest(scoped.Key, "DELETE", "/api/agent/notes/note-work-1", nil), 200, nil)
	var deletedAt *string
	var payload string
	if e := c.a.db.QueryRow("SELECT deleted, payload FROM records WHERE user_id=? AND id='note-work-1'", c.uid).Scan(&deletedAt, &payload); e != nil {
		t.Fatal(e)
	}
	if deletedAt == nil || *deletedAt == "" || strings.Contains(payload, `"purged":true`) {
		t.Fatalf("expected soft delete only, got deleted=%v payload=%s", deletedAt, payload)
	}

	// 4. Cross-user isolation
	mustJSON(t, c.request("POST", "/api/admin/users", map[string]any{"username": "bob", "password": "bob-secret-password"}), 201, nil)
	var bobLogin struct{ Token string }
	mustJSON(t, c.request("POST", "/api/login", map[string]any{"username": "bob", "password": "bob-secret-password"}), 200, &bobLogin)
	bobClient := &testClient{t: t, a: c.a, h: c.h, token: bobLogin.Token}
	var bobKey struct{ Key string }
	mustJSON(t, bobClient.request("POST", "/api/keys", map[string]any{"name": "Bob", "scopes": []string{"read", "write"}}), 201, &bobKey)
	if w := bobClient.agentRequest(bobKey.Key, "GET", "/api/agent/notes/note-priv-1", nil); w.Code != 404 {
		t.Fatalf("bob accessed admin note: %d", w.Code)
	}
}

func TestAgentDiaryAndTodos(t *testing.T) {
	c := newTestClient(t)
	var k struct{ Key string }
	mustJSON(t, c.request("POST", "/api/keys", map[string]any{"name": "All", "scopes": []string{"read", "write", "todo"}}), 201, &k)

	var d1, d2 struct {
		ID       string `json:"id"`
		Markdown string `json:"markdown"`
	}
	mustJSON(t, c.agentRequest(k.Key, "POST", "/api/agent/diary/append", map[string]any{"date": "2026-11-20", "markdown": "上午完成了接口设计"}), 200, &d1)
	mustJSON(t, c.agentRequest(k.Key, "POST", "/api/agent/diary/append", map[string]any{"date": "2026-11-20", "markdown": "晚上测试全部通过"}), 200, &d2)
	if d1.ID != d2.ID || !strings.Contains(d2.Markdown, "上午完成了接口设计") || !strings.Contains(d2.Markdown, "晚上测试全部通过") {
		t.Fatalf("diary append mismatch: id1=%s id2=%s md=%q", d1.ID, d2.ID, d2.Markdown)
	}

	var todo struct {
		ID   string `json:"id"`
		Done bool   `json:"done"`
	}
	mustJSON(t, c.agentRequest(k.Key, "POST", "/api/agent/todos", map[string]any{"title": "部署 v0.7.0", "remindAt": "2026-11-20T10:00:00Z"}), 201, &todo)
	done := true
	mustJSON(t, c.agentRequest(k.Key, "PATCH", "/api/agent/todos/"+todo.ID, map[string]any{"done": &done}), 200, &todo)
	if !todo.Done {
		t.Fatal("todo not marked done")
	}
	mustJSON(t, c.agentRequest(k.Key, "DELETE", "/api/agent/todos/"+todo.ID, nil), 200, nil)
}

func TestMCPStreamableHTTP(t *testing.T) {
	c := newTestClient(t)
	var full, ro struct{ Key string }
	mustJSON(t, c.request("POST", "/api/keys", map[string]any{"name": "Full", "scopes": []string{"read", "write", "todo"}}), 201, &full)
	mustJSON(t, c.request("POST", "/api/keys", map[string]any{"name": "RO", "scopes": []string{"read"}}), 201, &ro)

	if w := c.agentRequest(full.Key, "GET", "/mcp", nil); w.Code != 405 {
		t.Fatalf("GET /mcp expected 405, got %d", w.Code)
	}
	if w := c.agentRequest(full.Key, "DELETE", "/mcp", nil); w.Code != 204 {
		t.Fatalf("DELETE /mcp expected 204, got %d", w.Code)
	}

	// initialize
	var initResp struct {
		Result struct {
			ProtocolVersion string `json:"protocolVersion"`
		} `json:"result"`
	}
	mustJSON(t, c.agentRequest(full.Key, "POST", "/mcp", map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "initialize",
		"params": map[string]any{"protocolVersion": "2025-03-26"},
	}), 200, &initResp)
	if initResp.Result.ProtocolVersion != "2025-03-26" {
		t.Fatalf("unexpected protocolVersion: %q", initResp.Result.ProtocolVersion)
	}

	// notification
	if w := c.agentRequest(full.Key, "POST", "/mcp", map[string]any{"jsonrpc": "2.0", "method": "notifications/initialized"}); w.Code != 202 {
		t.Fatalf("notification expected 202, got %d", w.Code)
	}

	// tools/list filters by scopes
	var fullTools, roTools struct {
		Result struct {
			Tools []struct{ Name string } `json:"tools"`
		} `json:"result"`
	}
	mustJSON(t, c.agentRequest(full.Key, "POST", "/mcp", map[string]any{"jsonrpc": "2.0", "id": 2, "method": "tools/list"}), 200, &fullTools)
	mustJSON(t, c.agentRequest(ro.Key, "POST", "/mcp", map[string]any{"jsonrpc": "2.0", "id": 3, "method": "tools/list"}), 200, &roTools)
	if len(fullTools.Result.Tools) != 17 || len(roTools.Result.Tools) != 7 {
		t.Fatalf("unexpected tool counts: full=%d ro=%d", len(fullTools.Result.Tools), len(roTools.Result.Tools))
	}

	// tools/call create_note
	w := c.agentRequest(full.Key, "POST", "/mcp", map[string]any{
		"jsonrpc": "2.0", "id": 4, "method": "tools/call",
		"params": map[string]any{
			"name":      "create_note",
			"arguments": map[string]any{"title": "MCP 笔记", "markdown": "来自 MCP"},
		},
	})
	if w.Code != 200 || !strings.Contains(w.Body.String(), "MCP 笔记") {
		t.Fatalf("MCP create_note failed: %d %s", w.Code, w.Body.String())
	}

	// Chunked read_note prevents MCP client truncation on long Chinese notes
	longText := strings.Repeat("这是一段用于测试长笔记分段读取的中文内容。\n", 400)
	noteDetail := agentNoteDetail{ID: "note-long-1", Title: "长笔记", Markdown: longText}
	var rebuilt strings.Builder
	offset := 0
	chunks := 0
	for {
		part := sliceNoteForMCP(noteDetail, offset, 1200)
		rebuilt.WriteString(part["markdown"].(string))
		chunks++
		if !part["hasMore"].(bool) {
			break
		}
		offset = part["nextOffset"].(int)
		if chunks > 20 {
			t.Fatal("infinite pagination loop")
		}
	}
	if chunks < 3 || rebuilt.String() != longText {
		t.Fatalf("chunked read mismatch: chunks=%d len=%d want=%d", chunks, len(rebuilt.String()), len(longText))
	}
}

func TestSecurityHardening(t *testing.T) {
	c := newTestClient(t)
	// Minimized health endpoint
	h := c.request("GET", "/api/health", nil)
	if h.Code != 200 || strings.Contains(h.Body.String(), "version") || strings.Contains(h.Body.String(), "yonote") {
		t.Fatalf("health leaked version/app: %s", h.Body.String())
	}
	// CSP drops localhost
	csp := h.Header().Get("Content-Security-Policy")
	if strings.Contains(csp, "localhost") || strings.Contains(csp, "127.0.0.1") {
		t.Fatalf("CSP still allows localhost: %s", csp)
	}
	// Login 4KB limit
	big := map[string]any{"username": strings.Repeat("a", 5000), "password": "x"}
	if w := c.request("POST", "/api/login", big); w.Code != 400 {
		t.Fatalf("oversized login expected 400, got %d", w.Code)
	}
	// Login 429 Retry-After
	for i := 0; i < 12; i++ {
		c.request("POST", "/api/login", map[string]any{"username": "nobody", "password": "wrong"})
	}
	w429 := c.request("POST", "/api/login", map[string]any{"username": "nobody", "password": "wrong"})
	if w429.Code != 429 || w429.Header().Get("Retry-After") == "" {
		t.Fatalf("expected 429 with Retry-After, got %d header=%q", w429.Code, w429.Header().Get("Retry-After"))
	}
	// PWA manifest must be served with application/manifest+json under X-Content-Type-Options: nosniff
	if err := os.WriteFile(filepath.Join(c.a.web, "manifest.webmanifest"), []byte(`{"name":"yonote"}`), 0644); err != nil {
		t.Fatal(err)
	}
	mw := c.request("GET", "/manifest.webmanifest", nil)
	if mw.Code != 200 || !strings.Contains(mw.Header().Get("Content-Type"), "application/manifest+json") {
		t.Fatalf("expected application/manifest+json for manifest.webmanifest, got %d %q", mw.Code, mw.Header().Get("Content-Type"))
	}
}

func callMCPTool[T any](t *testing.T, c *testClient, key, name string, args map[string]any, out *T) {
	t.Helper()
	w := c.agentRequest(key, "POST", "/mcp", map[string]any{
		"jsonrpc": "2.0",
		"id":      99,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      name,
			"arguments": args,
		},
	})
	if w.Code != 200 {
		t.Fatalf("MCP %s HTTP %d: %s", name, w.Code, w.Body.String())
	}
	var rpc struct {
		Result struct {
			IsError bool `json:"isError"`
			Content []struct {
				Text string `json:"text"`
			} `json:"content"`
		} `json:"result"`
		Error *mcpError `json:"error"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &rpc); err != nil {
		t.Fatalf("MCP %s decode rpc: %v", name, err)
	}
	if rpc.Error != nil || rpc.Result.IsError || len(rpc.Result.Content) == 0 {
		t.Fatalf("MCP %s failed: rpcErr=%v res=%+v", name, rpc.Error, rpc.Result)
	}
	if out != nil {
		if err := json.Unmarshal([]byte(rpc.Result.Content[0].Text), out); err != nil {
			t.Fatalf("MCP %s decode payload: %v: %s", name, err, rpc.Result.Content[0].Text)
		}
	}
}

func TestNoteHistoryActorBoundaryAndDiff(t *testing.T) {
	c := newTestClient(t)
	c.push(record{ID: "folder-med", Kind: "folder", Value: map[string]any{"name": "病历", "module": "note"}}, 0)
	c.push(record{ID: "folder-priv", Kind: "folder", Value: map[string]any{"name": "私密", "module": "note"}}, 0)

	var createdKey struct{ Key string }
	mustJSON(t, c.request("POST", "/api/keys", map[string]any{
		"name":      "DeepSeek",
		"scopes":    []string{"read", "write"},
		"folderIds": []string{"folder-med"},
	}), 201, &createdKey)

	// 1. User creates initial note via sync.
	initialMD := "第一行\n姓名：张三\n性别：男\n用药：无"
	r1 := c.push(record{
		ID:   "note-med-1",
		Kind: "note",
		Value: map[string]any{
			"title":     "病历记录",
			"folderId":  "folder-med",
			"plainText": initialMD,
			"content":   markdownToDoc(initialMD),
		},
	}, 0)

	// 2. AI updates the note via MCP/agent.
	aiMD := "第一行\n姓名：张三\n性别：男\n用药：丙戊酸钠 0.5g bid"
	var aiUpdated agentNoteDetail
	mustJSON(t, c.agentRequest(createdKey.Key, "PATCH", "/api/agent/notes/note-med-1", map[string]any{
		"markdown": aiMD,
	}), 200, &aiUpdated)
	vAI := aiUpdated.Version

	// 3. Within 5 minutes (same minute!), user modifies the note via /api/sync.
	// Crucially, the user edit MUST NOT overwrite the AI snapshot in history!
	userMD := "第一行\n姓名：张三\n性别：男\n用药：丙戊酸钠 0.5g bid\n备注：睡眠改善"
	rUser := c.push(record{
		ID:   "note-med-1",
		Kind: "note",
		Value: map[string]any{
			"title":     "病历记录（已复查）",
			"folderId":  "folder-med",
			"plainText": userMD,
			"content":   markdownToDoc(userMD),
		},
	}, vAI)
	vUser := rUser.Record.Version

	// 4. Verify REST /api/agent/notes/{id}/history preserves all 3 commits with correct actor sources.
	var histRes agentNoteHistoryResult
	mustJSON(t, c.agentRequest(createdKey.Key, "GET", "/api/agent/notes/note-med-1/history", nil), 200, &histRes)
	if histRes.TotalCommits != 3 || len(histRes.Commits) != 3 {
		t.Fatalf("expected 3 preserved commits across user/agent boundary, got total=%d len=%d", histRes.TotalCommits, len(histRes.Commits))
	}
	if histRes.Commits[0].Version != vUser || histRes.Commits[0].Source != "user" {
		t.Fatalf("latest commit mismatch: %+v (want version=%d user)", histRes.Commits[0], vUser)
	}
	if !histRes.Commits[0].TitleChanged || histRes.Commits[0].AddedLines != 2 || histRes.Commits[0].RemovedLines != 0 {
		t.Fatalf("unexpected latest commit diff stats: %+v", histRes.Commits[0])
	}
	if histRes.Commits[1].Version != vAI || histRes.Commits[1].Source != "agent:DeepSeek" {
		t.Fatalf("AI commit was overwritten or mislabeled: %+v (want version=%d agent:DeepSeek)", histRes.Commits[1], vAI)
	}
	if histRes.Commits[2].Version != r1.Record.Version || histRes.Commits[2].Source != "user" {
		t.Fatalf("initial commit mismatch: %+v", histRes.Commits[2])
	}

	// 5. Verify default diff_note (no from/to) automatically diffs previous (AI) -> current (user).
	var defaultDiff agentNoteDiffResult
	callMCPTool(t, c, createdKey.Key, "diff_note", map[string]any{"id": "note-med-1"}, &defaultDiff)
	if defaultDiff.FromVersion != vAI || defaultDiff.ToVersion != vUser || defaultDiff.Identical {
		t.Fatalf("default diff mismatch: %+v", defaultDiff)
	}
	if !defaultDiff.TitleChanged || defaultDiff.AddedLines != 2 || defaultDiff.RemovedLines != 0 || !strings.Contains(defaultDiff.Diff, "+备注：睡眠改善") {
		t.Fatalf("unexpected default diff output: %+v", defaultDiff)
	}

	// 6. Verify explicit numeric version & historyId diff + identical diff + historical read_note.
	var explicitDiff agentNoteDiffResult
	mustJSON(t, c.agentRequest(createdKey.Key, "GET", fmt.Sprintf("/api/agent/notes/note-med-1/diff?from=%d&to=%d", r1.Record.Version, vAI), nil), 200, &explicitDiff)
	if explicitDiff.AddedLines != 1 || explicitDiff.RemovedLines != 1 || !strings.Contains(explicitDiff.Diff, "-用药：无") || !strings.Contains(explicitDiff.Diff, "+用药：丙戊酸钠 0.5g bid") {
		t.Fatalf("explicit version diff mismatch: %+v", explicitDiff)
	}

	var byHistoryID agentNoteDiffResult
	callMCPTool(t, c, createdKey.Key, "diff_note", map[string]any{
		"id":   "note-med-1",
		"from": histRes.Commits[1].HistoryID,
		"to":   histRes.Commits[0].HistoryID,
	}, &byHistoryID)
	if byHistoryID.Diff != defaultDiff.Diff {
		t.Fatalf("historyId diff mismatch:\ngot:\n%s\nwant:\n%s", byHistoryID.Diff, defaultDiff.Diff)
	}

	var sameDiff agentNoteDiffResult
	callMCPTool(t, c, createdKey.Key, "diff_note", map[string]any{
		"id":   "note-med-1",
		"from": vUser,
		"to":   vUser,
	}, &sameDiff)
	if !sameDiff.Identical || sameDiff.Diff != "" {
		t.Fatalf("expected identical diff, got %+v", sameDiff)
	}

	var oldSnap agentNoteDetail
	callMCPTool(t, c, createdKey.Key, "read_note", map[string]any{
		"id":      "note-med-1",
		"version": vAI,
	}, &oldSnap)
	if oldSnap.Version != vAI || oldSnap.Markdown != aiUpdated.Markdown || oldSnap.Title != "病历记录" {
		t.Fatalf("historical read_note mismatch: %+v", oldSnap)
	}

	// 7. Folder isolation, soft delete, and cross-user isolation checks.
	c.push(record{
		ID:   "note-priv-1",
		Kind: "note",
		Value: map[string]any{
			"title":     "隐私笔记",
			"folderId":  "folder-priv",
			"plainText": "机密",
			"content":   markdownToDoc("机密"),
		},
	}, 0)
	if w := c.agentRequest(createdKey.Key, "GET", "/api/agent/notes/note-priv-1/history", nil); w.Code != 403 {
		t.Fatalf("folder-restricted key accessed private history: %d", w.Code)
	}
	if w := c.agentRequest(createdKey.Key, "GET", "/api/agent/notes/note-priv-1/diff", nil); w.Code != 403 {
		t.Fatalf("folder-restricted key accessed private diff: %d", w.Code)
	}

	// Soft deleted note returns 404.
	mustJSON(t, c.agentRequest(createdKey.Key, "DELETE", "/api/agent/notes/note-med-1", nil), 200, nil)
	if w := c.agentRequest(createdKey.Key, "GET", "/api/agent/notes/note-med-1/history", nil); w.Code != 404 {
		t.Fatalf("trashed note history should return 404, got %d", w.Code)
	}

	// 8. Chunked diff_note pagination in MCP for large diffs.
	var oldLines, newLines []string
	for i := 0; i < 200; i++ {
		oldLines = append(oldLines, fmt.Sprintf("第 %03d 行原始内容，用于验证分段 diff 返回不会截断。", i))
		if i%2 == 0 {
			newLines = append(newLines, fmt.Sprintf("第 %03d 行修改后内容，确保上下文与偏移严格一致。", i))
		} else {
			newLines = append(newLines, fmt.Sprintf("第 %03d 行原始内容，用于验证分段 diff 返回不会截断。", i))
		}
	}
	c.push(record{
		ID:   "note-big-1",
		Kind: "note",
		Value: map[string]any{
			"title":     "大文档",
			"folderId":  "folder-med",
			"plainText": strings.Join(oldLines, "\n"),
			"content":   markdownToDoc(strings.Join(oldLines, "\n")),
		},
	}, 0)
	var bigUpdated agentNoteDetail
	mustJSON(t, c.agentRequest(createdKey.Key, "PATCH", "/api/agent/notes/note-big-1", map[string]any{
		"markdown": strings.Join(newLines, "\n"),
	}), 200, &bigUpdated)

	var fullDiffResp agentNoteDiffResult
	mustJSON(t, c.agentRequest(createdKey.Key, "GET", "/api/agent/notes/note-big-1/diff", nil), 200, &fullDiffResp)
	var rebuilt strings.Builder
	offset := 0
	chunks := 0
	for {
		var part struct {
			Diff       string `json:"diff"`
			HasMore    bool   `json:"hasMore"`
			NextOffset int    `json:"nextOffset"`
		}
		callMCPTool(t, c, createdKey.Key, "diff_note", map[string]any{
			"id":     "note-big-1",
			"offset": offset,
			"limit":  800,
		}, &part)
		rebuilt.WriteString(part.Diff)
		chunks++
		if !part.HasMore {
			break
		}
		offset = part.NextOffset
		if chunks > 40 {
			t.Fatal("diff_note pagination loop")
		}
	}
	if chunks < 3 || rebuilt.String() != fullDiffResp.Diff {
		t.Fatalf("chunked diff_note mismatch: chunks=%d len=%d want=%d", chunks, len(rebuilt.String()), len(fullDiffResp.Diff))
	}
}

func TestComputeUnifiedDiff(t *testing.T) {
	if res := computeUnifiedDiff("a\nb\nc", "a\nb\nc", 3); !res.Identical || res.Unified != "" {
		t.Fatalf("identical strings should produce empty diff, got %+v", res)
	}

	oldTxt := "L1\nL2\nL3\nL4\nL5\nL6\nL7\nL8\nL9\nL10"
	newTxt := "L1\nL2_edit\nL3\nL4\nL5\nL6\nL7\nL8\nL9\nL10\nL11"
	res := computeUnifiedDiff(oldTxt, newTxt, 1)
	if res.Identical || res.HunkCount != 2 || res.AddedLines != 2 || res.RemovedLines != 1 {
		t.Fatalf("multi-hunk diff mismatch: %+v", res)
	}
	if !strings.Contains(res.Unified, "-L2\n+L2_edit") || !strings.Contains(res.Unified, "+L11") {
		t.Fatalf("unexpected unified diff body:\n%s", res.Unified)
	}

	// Large 2000-line diff should complete quickly via anchor divide-and-conquer.
	var aLines, bLines []string
	for i := 0; i < 2000; i++ {
		line := fmt.Sprintf("行号-%d-内容", i)
		aLines = append(aLines, line)
		if i == 1000 {
			bLines = append(bLines, line+"-修改")
		} else {
			bLines = append(bLines, line)
		}
	}
	start := time.Now()
	bigRes := computeUnifiedDiff(strings.Join(aLines, "\n"), strings.Join(bLines, "\n"), 3)
	if time.Since(start) > 500*time.Millisecond || bigRes.AddedLines != 1 || bigRes.RemovedLines != 1 {
		t.Fatalf("large diff failed or too slow (%v): %+v", time.Since(start), bigRes)
	}

	// Shifted alternating template should yield 1 deletion and 1 insertion rather than 600/600.
	shiftA := make([]string, 600)
	shiftB := make([]string, 600)
	for i := 0; i < 600; i++ {
		if i%2 == 0 {
			shiftA[i] = "A"
			shiftB[i] = "B"
		} else {
			shiftA[i] = "B"
			shiftB[i] = "A"
		}
	}
	if shiftRes := computeUnifiedDiff(strings.Join(shiftA, "\n"), strings.Join(shiftB, "\n"), 1); shiftRes.AddedLines != 1 || shiftRes.RemovedLines != 1 {
		t.Fatalf("shifted alternating template mismatch: %+v", shiftRes)
	}

	// Repeated template with 2 localized edits should match cleanly.
	tmplA := make([]string, 2000)
	for i := range tmplA {
		tmplA[i] = fmt.Sprintf("tmpl-%d", i%4)
	}
	tmplB := append([]string(nil), tmplA...)
	tmplB[100] += "-mod"
	tmplB[1800] += "-mod"
	if tmplRes := computeUnifiedDiff(strings.Join(tmplA, "\n"), strings.Join(tmplB, "\n"), 1); tmplRes.AddedLines != 2 || tmplRes.RemovedLines != 2 {
		t.Fatalf("repeated template mismatch: %+v", tmplRes)
	}

	// Scattered edits every other line in 2000 lines should remain exact.
	scatA := make([]string, 2000)
	scatB := make([]string, 2000)
	for i := 0; i < 2000; i++ {
		scatA[i] = fmt.Sprintf("row-%d", i)
		if i%2 == 0 {
			scatB[i] = scatA[i] + "-changed"
		} else {
			scatB[i] = scatA[i]
		}
	}
	if scatRes := computeUnifiedDiff(strings.Join(scatA, "\n"), strings.Join(scatB, "\n"), 0); scatRes.AddedLines != 1000 || scatRes.RemovedLines != 1000 {
		t.Fatalf("scattered edits mismatch: %+v", scatRes)
	}

	// Bare \r normalization and 0-context insertion headers (head / middle / tail).
	if crRes := computeUnifiedDiff("a\rb\rc", "a\r\nb\nc", 3); !crRes.Identical {
		t.Fatalf("CR normalization failed: %+v", crRes)
	}
	if headIns := computeUnifiedDiff("a\nb", "x\na\nb", 0); !strings.Contains(headIns.Unified, "@@ -0,0 +1,1 @@\n+x") {
		t.Fatalf("0-context head insertion header mismatch:\n%s", headIns.Unified)
	}
	if midIns := computeUnifiedDiff("a\nc", "a\nb\nc", 0); !strings.Contains(midIns.Unified, "@@ -1,0 +2,1 @@\n+b") {
		t.Fatalf("0-context mid insertion header mismatch:\n%s", midIns.Unified)
	}
	if tailIns := computeUnifiedDiff("a\nb", "a\nb\nz", 0); !strings.Contains(tailIns.Unified, "@@ -2,0 +3,1 @@\n+z") {
		t.Fatalf("0-context tail insertion header mismatch:\n%s", tailIns.Unified)
	}
}

func callMCPToolExpectError(t *testing.T, c *testClient, key, name string, args map[string]any) string {
	t.Helper()
	w := c.agentRequest(key, "POST", "/mcp", map[string]any{
		"jsonrpc": "2.0",
		"id":      100,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      name,
			"arguments": args,
		},
	})
	if w.Code != 200 {
		t.Fatalf("MCP %s HTTP %d: %s", name, w.Code, w.Body.String())
	}
	var rpc struct {
		Result struct {
			IsError bool `json:"isError"`
			Content []struct {
				Text string `json:"text"`
			} `json:"content"`
		} `json:"result"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &rpc); err != nil {
		t.Fatalf("decode rpc: %v", err)
	}
	if !rpc.Result.IsError || len(rpc.Result.Content) == 0 {
		t.Fatalf("expected MCP error for %s, got %+v", name, rpc.Result)
	}
	return rpc.Result.Content[0].Text
}

func TestMCPLocalEditTailQueryAndLightReceipts(t *testing.T) {
	c := newTestClient(t)
	var k struct{ Key string }
	mustJSON(t, c.request("POST", "/api/keys", map[string]any{"name": "Agent", "scopes": []string{"read", "write"}}), 201, &k)

	// Build a long rich-text note containing an untouched image node, a colored text block,
	// a repeated word ("重复词"), a 12.1 formatted entry, and a 12.2 raw entry at the tail.
	nodes := []any{}
	for i := 1; i <= 40; i++ {
		nodes = append(nodes, paragraphNode(fmt.Sprintf("第 %02d 段历史病历记录，包含用于测试长文档定位与局部替换的充实文本内容。重复词", i)))
	}
	nodes = append(nodes, map[string]any{
		"type":  "image",
		"attrs": map[string]any{"attachmentId": "img-keep-1", "alt": "检查报告"},
	})
	nodes = append(nodes, map[string]any{
		"type": "paragraph",
		"content": []any{
			map[string]any{
				"type":  "text",
				"text":  "带高亮和颜色的重点医嘱",
				"marks": []any{map[string]any{"type": "textStyle", "attrs": map[string]any{"color": "#d97706"}}},
			},
		},
	})
	tailDoc := markdownToDoc("- **12.1**｜嗜睡4分，脑子过电1分\n- 伏硫西汀停掉。\n\n12.2 嗜睡5 脑子过电0 坐立难安x分疲惫7分。\n\n用药照常\n\n非常疲惫，什么都不想干。")
	nodes = append(nodes, asSlice(tailDoc["content"])...)
	richDoc := map[string]any{"type": "doc", "content": nodes}

	pushed := c.push(record{
		ID:   "note-long-rich",
		Kind: "note",
		Value: map[string]any{
			"title":     "病历记录版（精简）",
			"folderId":  "",
			"plainText": docPlainText(richDoc),
			"content":   richDoc,
		},
	}, 0)
	v0 := pushed.Record.Version

	// 1. search_notes returns contextual snippet around "12.2" + charCount (not head of note).
	var searchRes []agentNoteSummary
	callMCPTool(t, c, k.Key, "search_notes", map[string]any{"query": "12.2"}, &searchRes)
	if len(searchRes) != 1 || !strings.Contains(searchRes[0].Excerpt, "12.2 嗜睡5") || searchRes[0].CharCount < 1200 {
		t.Fatalf("search_notes should return hit snippet and charCount, got %+v", searchRes)
	}

	// 2. read_note(tail=300) fetches only the end of the note cleanly.
	var tailRes struct {
		Markdown      string `json:"markdown"`
		Offset        int    `json:"offset"`
		TotalChars    int    `json:"totalChars"`
		ReturnedChars int    `json:"returnedChars"`
		HasBefore     bool   `json:"hasBefore"`
		HasMore       bool   `json:"hasMore"`
		Version       int64  `json:"version"`
	}
	callMCPTool(t, c, k.Key, "read_note", map[string]any{"id": "note-long-rich", "tail": 300}, &tailRes)
	if !tailRes.HasBefore || tailRes.HasMore || tailRes.Offset <= 0 || tailRes.ReturnedChars > 350 {
		t.Fatalf("tail read metadata unexpected: %+v", tailRes)
	}
	if !strings.Contains(tailRes.Markdown, "**12.1**") || !strings.Contains(tailRes.Markdown, "12.2 嗜睡5") {
		t.Fatalf("tail read missing recent entries:\n%s", tailRes.Markdown)
	}

	// 3. read_note(query="12.2") locates exact snippet, line and offset without pulling full doc.
	var queryRes struct {
		TotalMatches int `json:"totalMatches"`
		Matches      []struct {
			Line    int    `json:"line"`
			Offset  int    `json:"offset"`
			Snippet string `json:"snippet"`
		} `json:"matches"`
	}
	callMCPTool(t, c, k.Key, "read_note", map[string]any{"id": "note-long-rich", "query": "12.2"}, &queryRes)
	if queryRes.TotalMatches != 1 || len(queryRes.Matches) != 1 || queryRes.Matches[0].Line < 40 || !strings.Contains(queryRes.Matches[0].Snippet, "12.2 嗜睡5") {
		t.Fatalf("in-note query unexpected: %+v", queryRes)
	}

	// 4. edit_note formats only the 12.2 tail block, returns light receipt (no full markdown), and preserves image + color marks.
	var editReceipt map[string]any
	callMCPTool(t, c, k.Key, "edit_note", map[string]any{
		"id":              "note-long-rich",
		"expectedVersion": v0,
		"edits": []map[string]any{
			{
				"oldText": "12.2 嗜睡5 脑子过电0 坐立难安x分疲惫7分。\n\n用药照常\n\n非常疲惫，什么都不想干。",
				"newText": "- **12.2**｜嗜睡5分，脑子过电0分，坐立难安x分，疲惫7分\n- 用药照常。\n- 非常疲惫，什么都不想干。",
			},
		},
	}, &editReceipt)
	if _, leakedFullMD := editReceipt["markdown"]; leakedFullMD {
		t.Fatalf("edit_note receipt must not return full markdown: %+v", editReceipt)
	}
	diffStr, _ := editReceipt["diff"].(string)
	if !strings.Contains(diffStr, "+- **12.2**｜嗜睡5分") {
		t.Fatalf("edit_note receipt missing concise diff: %+v", editReceipt)
	}
	v1 := int64(editReceipt["version"].(float64))
	if v1 <= v0 {
		t.Fatalf("expected version to advance: v0=%d v1=%d", v0, v1)
	}

	// Verify untouched ProseMirror image & textStyle mark survived in SQLite verbatim.
	var rawPayload string
	if err := c.a.db.QueryRow("SELECT payload FROM records WHERE user_id=? AND id='note-long-rich'", c.uid).Scan(&rawPayload); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(rawPayload, `"attachmentId":"img-keep-1"`) || !strings.Contains(rawPayload, `"color":"#d97706"`) {
		t.Fatalf("edit_note lost untouched rich blocks: %s", rawPayload)
	}

	// 5. Negative safety guards: non-unique match, missing match, stale expectedVersion, atomic rollback on batch failure.
	if msg := callMCPToolExpectError(t, c, k.Key, "edit_note", map[string]any{
		"id":    "note-long-rich",
		"edits": []map[string]any{{"oldText": "重复词", "newText": "X"}},
	}); !strings.Contains(msg, "匹配到") {
		t.Fatalf("expected ambiguity error, got %q", msg)
	}
	if msg := callMCPToolExpectError(t, c, k.Key, "edit_note", map[string]any{
		"id":    "note-long-rich",
		"edits": []map[string]any{{"oldText": "不存在的文本", "newText": "X"}},
	}); !strings.Contains(msg, "未在正文中找到") {
		t.Fatalf("expected not-found error, got %q", msg)
	}
	if msg := callMCPToolExpectError(t, c, k.Key, "edit_note", map[string]any{
		"id":              "note-long-rich",
		"expectedVersion": v0, // stale
		"edits":           []map[string]any{{"oldText": "用药照常。", "newText": "用药照常（更新）。"}},
	}); !strings.Contains(msg, "版本已变更") {
		t.Fatalf("expected version conflict error, got %q", msg)
	}
	// Atomic multi-edit: edit #1 valid, edit #2 missing -> edit #1 must NOT persist.
	_ = callMCPToolExpectError(t, c, k.Key, "edit_note", map[string]any{
		"id": "note-long-rich",
		"edits": []map[string]any{
			{"oldText": "用药照常。", "newText": "不该落盘的修改"},
			{"oldText": "绝对不存在的片段", "newText": "Y"},
		},
	})
	var afterRollback struct {
		Markdown string `json:"markdown"`
	}
	callMCPTool(t, c, k.Key, "read_note", map[string]any{"id": "note-long-rich", "tail": 300}, &afterRollback)
	if strings.Contains(afterRollback.Markdown, "不该落盘的修改") || !strings.Contains(afterRollback.Markdown, "用药照常。") {
		t.Fatalf("failed batch edit was not atomic:\n%s", afterRollback.Markdown)
	}

	// 6. append_to_note also returns a lightweight receipt without full markdown.
	var appendReceipt map[string]any
	callMCPTool(t, c, k.Key, "append_to_note", map[string]any{
		"id":       "note-long-rich",
		"markdown": "晚间补充一条",
	}, &appendReceipt)
	if _, leaked := appendReceipt["markdown"]; leaked {
		t.Fatalf("append_to_note MCP receipt must not leak full markdown: %+v", appendReceipt)
	}
	if diffA, _ := appendReceipt["diff"].(string); !strings.Contains(diffA, "+晚间补充一条") {
		t.Fatalf("append_to_note receipt missing diff: %+v", appendReceipt)
	}

	// 7. REST POST /api/agent/notes/{id}/edit works and returns full detail for REST callers.
	var restEdited agentNoteDetail
	mustJSON(t, c.agentRequest(k.Key, "POST", "/api/agent/notes/note-long-rich/edit", map[string]any{
		"edits": []map[string]any{{"oldText": "晚间补充一条", "newText": "晚间补充（已整理）"}},
	}), 200, &restEdited)
	if !strings.Contains(restEdited.Markdown, "晚间补充（已整理）") {
		t.Fatalf("REST edit_note failed: %+v", restEdited)
	}
}
