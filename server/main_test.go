package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

type testClient struct {
	t     *testing.T
	a     *app
	h     http.Handler
	token string
	uid   string
}

func newTestClient(t *testing.T) *testClient {
	t.Helper()
	a, e := openApp(t.TempDir(), t.TempDir(), "https://notes.example.test")
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { a.db.Close() })
	if e = a.bootstrap("admin", "correct-horse-battery"); e != nil {
		t.Fatal(e)
	}
	c := &testClient{t: t, a: a, h: a.routes()}
	r := c.request("POST", "/api/login", map[string]any{"username": "admin", "password": "correct-horse-battery", "device": "test"})
	var login struct {
		Token string
		User  user
	}
	mustJSON(t, r, 200, &login)
	c.token = login.Token
	c.uid = login.User.ID
	return c
}
func (c *testClient) request(method, path string, body any) *httptest.ResponseRecorder {
	c.t.Helper()
	var b io.Reader
	if body != nil {
		raw, e := json.Marshal(body)
		if e != nil {
			c.t.Fatal(e)
		}
		b = bytes.NewReader(raw)
	}
	r := httptest.NewRequest(method, path, b)
	r.Header.Set("Content-Type", "application/json")
	if c.token != "" {
		r.Header.Set("Authorization", "Bearer "+c.token)
	}
	w := httptest.NewRecorder()
	c.h.ServeHTTP(w, r)
	return w
}
func mustJSON(t *testing.T, w *httptest.ResponseRecorder, status int, v any) {
	t.Helper()
	if w.Code != status {
		t.Fatalf("HTTP %d, expected %d: %s", w.Code, status, w.Body.String())
	}
	if v != nil {
		if e := json.Unmarshal(w.Body.Bytes(), v); e != nil {
			t.Fatalf("decode: %v: %s", e, w.Body.String())
		}
	}
}
func note(id, title, body string) record {
	return record{ID: id, Kind: "note", Value: map[string]any{"title": title, "plainText": body, "content": map[string]any{"type": "doc", "content": []any{map[string]any{"type": "paragraph", "content": []any{map[string]any{"type": "text", "text": body}}}}}}}
}
func (c *testClient) mutate(v record, base int64, op string) receipt {
	c.t.Helper()
	var result struct{ Receipts []receipt }
	mustJSON(c.t, c.request("POST", "/api/sync", map[string]any{"mutations": []mutation{{OpID: op, Base: base, Record: v}}}), 200, &result)
	if len(result.Receipts) != 1 {
		c.t.Fatal("expected one receipt")
	}
	return result.Receipts[0]
}
func (c *testClient) push(v record, base int64) receipt { return c.mutate(v, base, randomID()) }
func (c *testClient) records() []record {
	c.t.Helper()
	var out struct{ Records []record }
	mustJSON(c.t, c.request("GET", "/api/changes", nil), 200, &out)
	return out.Records
}
func (c *testClient) other(username string) *testClient {
	c.t.Helper()
	mustJSON(c.t, c.request("POST", "/api/admin/users", map[string]any{"username": username, "password": "another-strong-password"}), 201, nil)
	other := &testClient{t: c.t, a: c.a, h: c.h}
	var login struct {
		Token string
		User  user
	}
	mustJSON(c.t, other.request("POST", "/api/login", map[string]any{"username": username, "password": "another-strong-password", "device": "other"}), 200, &login)
	other.token = login.Token
	other.uid = login.User.ID
	return other
}
func (c *testClient) upload(id, noteID, filename, content string) *httptest.ResponseRecorder {
	c.t.Helper()
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, e := writer.CreateFormFile("file", filename)
	if e != nil {
		c.t.Fatal(e)
	}
	io.WriteString(part, content)
	writer.WriteField("id", id)
	writer.WriteField("noteId", noteID)
	writer.Close()
	r := httptest.NewRequest("POST", "/api/attachments", &body)
	r.Header.Set("Content-Type", writer.FormDataContentType())
	r.Header.Set("Authorization", "Bearer "+c.token)
	w := httptest.NewRecorder()
	c.h.ServeHTTP(w, r)
	return w
}
func deleted(r record) record { s := now(); r.DeletedAt = &s; return r }

func TestSyncConflictIdempotencyAndIsolation(t *testing.T) {
	c := newTestClient(t)
	other := c.other("second-user")
	first := c.push(note("note-0001", "原始标题", "原始内容"), 0)
	left := first.Record
	left.Value = cloneValue(left.Value)
	left.Value["plainText"] = "电脑修改"
	left.Value["content"] = map[string]any{"type": "doc", "content": []any{map[string]any{"type": "paragraph", "content": []any{map[string]any{"type": "text", "text": "电脑修改"}}}}}
	saved := c.push(left, first.Record.Version)
	right := note(first.Record.ID, "手机标题", "手机离线修改")
	result := c.mutate(right, first.Record.Version, "op-offline-phone")
	if result.Conflict == nil || stringValue(result.Conflict.Value, "plainText") != "电脑修改" || !strings.HasSuffix(stringValue(result.Conflict.Value, "title"), "（冲突副本）") {
		t.Fatalf("missing displaced content: %#v", result)
	}
	if stringValue(result.Record.Value, "plainText") != "手机离线修改" || result.Record.Version <= saved.Record.Version {
		t.Fatal("latest commit did not win")
	}
	count := len(c.records())
	again := c.mutate(right, first.Record.Version, "op-offline-phone")
	if again.Record.Version != result.Record.Version || len(c.records()) != count {
		t.Fatal("retry duplicated a mutation")
	}
	if len(other.records()) != 0 {
		t.Fatal("another user's changes leaked")
	}
	var hist []map[string]any
	mustJSON(t, other.request("GET", "/api/history/"+first.Record.ID, nil), 200, &hist)
	if len(hist) > 0 {
		t.Fatal("history leaked")
	}
	mustJSON(t, other.request("DELETE", "/api/records/"+first.Record.ID, nil), 404, nil)
	mustJSON(t, other.request("GET", "/api/admin/users", nil), 403, nil)
}

func TestConcurrentEditsPreserveEveryVersion(t *testing.T) {
	c := newTestClient(t)
	start := c.push(note("concurrent-note", "开始", "base"), 0)
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			v := note("concurrent-note", fmt.Sprint("标题", i), fmt.Sprint("body", i))
			raw, _ := json.Marshal(map[string]any{"mutations": []mutation{{OpID: fmt.Sprintf("concurrent-%d", i), Base: start.Record.Version, Record: v}}})
			r := httptest.NewRequest("POST", "/api/sync", bytes.NewReader(raw))
			r.Header.Set("Authorization", "Bearer "+c.token)
			w := httptest.NewRecorder()
			c.h.ServeHTTP(w, r)
			if w.Code != 200 {
				t.Errorf("concurrent save: %d %s", w.Code, w.Body.String())
			}
		}(i)
	}
	wg.Wait()
	var n int
	c.a.db.QueryRow("SELECT count(*) FROM records WHERE user_id=? AND kind='note'", c.uid).Scan(&n)
	if n != 8 {
		t.Fatalf("want 8 preserved versions, got %d", n)
	}
}

func TestFolderDeletionAndStaleReferences(t *testing.T) {
	c := newTestClient(t)
	folder := c.push(record{ID: "folder-note-one", Kind: "folder", Value: map[string]any{"name": "工作", "module": "note"}}, 0)
	initial := note("folder-member", "文件夹成员", "hello")
	initial.Value["folderId"] = folder.Record.ID
	saved := c.push(initial, 0)
	todo := record{ID: "wrong-module", Kind: "todo", Value: map[string]any{"title": "待办", "folderId": folder.Record.ID}}
	mustJSON(t, c.request("POST", "/api/sync", map[string]any{"mutations": []mutation{{OpID: randomID(), Record: todo}}}), 400, nil)
	c.push(deleted(folder.Record), folder.Record.Version)
	var payload string
	if e := c.a.db.QueryRow("SELECT payload FROM records WHERE user_id=? AND id=?", c.uid, initial.ID).Scan(&payload); e != nil {
		t.Fatal(e)
	}
	if strings.Contains(payload, folder.Record.ID) {
		t.Fatal("deleted folder left dangling membership")
	}
	stale := saved.Record
	stale.Value = cloneValue(stale.Value)
	stale.Value["plainText"] = "offline update"
	result := c.push(stale, saved.Record.Version)
	if stringValue(result.Record.Value, "folderId") != "" {
		t.Fatal("stale folder edit should move to default")
	}
	other := c.other("folder-other-user")
	stolen := note("stolen-folder-reference", "bad", "body")
	stolen.Value["folderId"] = folder.Record.ID
	mustJSON(t, other.request("POST", "/api/sync", map[string]any{"mutations": []mutation{{OpID: randomID(), Record: stolen}}}), 400, nil)
}

func TestHistorySearchTrashAndPermanentDelete(t *testing.T) {
	c := newTestClient(t)
	first := c.mutate(note("history-note", "门诊记录", "需要保存的独特内容"), 0, "original-create-op")
	changed := note(first.Record.ID, "门诊记录更新", "需要保存的新版本内容")
	second := c.push(changed, first.Record.Version)
	third := c.push(note(first.Record.ID, "门诊记录再次更新", "需要保存的第三次内容"), second.Record.Version)
	var hist []struct{ Record record }
	mustJSON(t, c.request("GET", "/api/history/"+first.Record.ID, nil), 200, &hist)
	if len(hist) != 2 {
		t.Fatalf("history window should preserve original and latest: %d", len(hist))
	}
	if stringValue(hist[0].Record.Value, "plainText") != "需要保存的第三次内容" || stringValue(hist[1].Record.Value, "plainText") != "需要保存的独特内容" {
		t.Fatal("history lost initial or latest snapshot")
	}
	for _, q := range []string{"门诊", "第三次内容", "门"} {
		var hits []record
		mustJSON(t, c.request("GET", "/api/search?q="+url.QueryEscape(q), nil), 200, &hits)
		if len(hits) != 1 {
			t.Fatalf("Chinese search %s: %d hits", q, len(hits))
		}
	}
	trash := c.push(deleted(third.Record), third.Record.Version)
	var hits []record
	mustJSON(t, c.request("GET", "/api/search?q="+url.QueryEscape("门诊"), nil), 200, &hits)
	if len(hits) != 0 {
		t.Fatal("trashed record appeared in search")
	}
	restore := trash.Record
	restore.DeletedAt = nil
	restored := c.push(restore, trash.Record.Version)
	if restored.Record.DeletedAt != nil {
		t.Fatal("restore failed")
	}
	trash = c.push(deleted(restored.Record), restored.Record.Version)
	mustJSON(t, c.request("DELETE", "/api/records/"+first.Record.ID, nil), 200, nil)
	var all []record = c.records()
	if len(all) != 1 || !boolValue(all[0].Value, "purged") {
		t.Fatal("permanent deletion retained original pull bodies")
	}
	mustJSON(t, c.request("GET", "/api/history/"+first.Record.ID, nil), 200, &hist)
	if len(hist) != 0 {
		t.Fatal("permanent deletion retained history")
	}
	createRetry := c.mutate(note("history-note", "门诊记录", "需要保存的独特内容"), 0, "original-create-op")
	if !boolValue(createRetry.Record.Value, "purged") || createRetry.Conflict != nil || len(c.records()) != 1 {
		t.Fatal("retrying original create resurrected permanently deleted content")
	}
	replay := c.push(trash.Record, trash.Record.Version)
	if !boolValue(replay.Record.Value, "purged") || replay.Conflict != nil {
		t.Fatal("replayed deletion resurrected content")
	}
	offline := c.push(note(first.Record.ID, "new work", "fresh offline edit"), third.Record.Version)
	if !boolValue(offline.Record.Value, "purged") || offline.Conflict == nil || offline.Conflict.ID == first.Record.ID || stringValue(offline.Conflict.Value, "plainText") != "fresh offline edit" {
		t.Fatal("offline work should recover under a new ID while old ID stays purged")
	}
}

func TestAttachmentsQuotaDedupShareScopeAndConflictRetention(t *testing.T) {
	c := newTestClient(t)
	other := c.other("files-other-user")
	r := note("attachment-note", "附件备忘", "body")
	r.Value["content"] = map[string]any{"type": "doc", "content": []any{map[string]any{"type": "attachment", "attrs": map[string]any{"attachmentId": "attachment-one", "name": "file.txt", "size": 10}}}}
	first := c.push(r, 0)
	c.a.db.Exec("UPDATE users SET quota=10 WHERE id=?", c.uid)
	mustJSON(t, c.upload("attachment-one", r.ID, "file.txt", "1234567890"), 200, nil)
	mustJSON(t, c.upload("attachment-one", r.ID, "file.txt", "1234567890"), 200, nil)
	mustJSON(t, c.upload("attachment-two", r.ID, "second.txt", "1234567890"), 200, nil)
	mustJSON(t, c.upload("attachment-three", r.ID, "extra.txt", "abcdefghij"), 413, nil)
	var me user
	mustJSON(t, c.request("GET", "/api/me", nil), 200, &me)
	if me.Used != 10 {
		t.Fatalf("dedup charged twice: %d", me.Used)
	}
	mustJSON(t, other.request("GET", "/api/attachments/attachment-one", nil), 404, nil)
	mustJSON(t, other.upload("steal-attachment", r.ID, "steal.txt", "x"), 400, nil)
	var share struct{ Token string }
	mustJSON(t, c.request("POST", "/api/shares/"+r.ID, nil), 201, &share)
	public := &testClient{t: t, a: c.a, h: c.h}
	w := public.request("GET", "/api/public/"+share.Token+"/attachments/attachment-one", nil)
	if w.Code != 200 || w.Body.String() != "1234567890" {
		t.Fatal("public attachment unavailable")
	}
	mustJSON(t, public.request("GET", "/api/public/"+share.Token+"/attachments/attachment-two", nil), 404, nil)
	// A conflict copy shares the same referenced asset; purging the old original keeps it alive.
	c.push(note(r.ID, "new version", "new content without attachment"), first.Record.Version)
	conflict := c.push(note(r.ID, "another offline version", "latest body"), first.Record.Version)
	if conflict.Conflict == nil {
		t.Fatal("missing conflict")
	}
	// Ensure a new conflict copy of the original attachment-bearing content.
	originalAgain := c.push(r, 0)
	copyResult := c.push(note(r.ID, "last", "last"), 0)
	if copyResult.Conflict == nil {
		t.Fatal("missing asset conflict")
	}
	copyID := copyResult.Conflict.ID
	_ = originalAgain
	var copyShare struct{ Token string }
	mustJSON(t, c.request("POST", "/api/shares/"+copyID, nil), 201, &copyShare)
	current := copyResult.Record
	trash := c.push(deleted(current), current.Version)
	_ = trash
	mustJSON(t, c.request("DELETE", "/api/records/"+r.ID, nil), 200, nil)
	if w = public.request("GET", "/api/public/"+copyShare.Token+"/attachments/attachment-one", nil); w.Code != 200 || w.Body.String() != "1234567890" {
		t.Fatalf("purging original lost conflict copy asset: %d %s", w.Code, w.Body.String())
	}
	mustJSON(t, c.request("DELETE", "/api/shares/"+copyShare.Token, nil), 200, nil)
	mustJSON(t, public.request("GET", "/api/public/"+copyShare.Token, nil), 404, nil)
}

func TestAdminPasswordResetDisablesDevicesAndUsers(t *testing.T) {
	c := newTestClient(t)
	other := c.other("admin-managed-user")
	var devices []map[string]any
	mustJSON(t, other.request("GET", "/api/devices", nil), 200, &devices)
	if len(devices) != 1 || devices[0]["current"] != true {
		t.Fatal("device listing incorrect")
	}
	mustJSON(t, c.request("PATCH", "/api/admin/users/"+other.uid, map[string]any{"password": "replacement-strong-password", "quota": 1024}), 200, nil)
	mustJSON(t, other.request("GET", "/api/me", nil), 401, nil)
	other.token = ""
	var login struct {
		Token string
		User  user
	}
	mustJSON(t, other.request("POST", "/api/login", map[string]any{"username": "admin-managed-user", "password": "replacement-strong-password"}), 200, &login)
	other.token = login.Token
	if login.User.Quota != 1024 {
		t.Fatal("quota update missing")
	}
	mustJSON(t, c.request("PATCH", "/api/admin/users/"+other.uid, map[string]any{"disabled": true}), 200, nil)
	mustJSON(t, other.request("GET", "/api/me", nil), 401, nil)
	mustJSON(t, c.request("PATCH", "/api/admin/users/"+c.uid, map[string]any{"disabled": true}), 400, nil)
	mustJSON(t, c.request("PATCH", "/api/admin/users/"+other.uid, map[string]any{"disabled": false}), 200, nil)
	other.token = ""
	mustJSON(t, other.request("POST", "/api/login", map[string]any{"username": "admin-managed-user", "password": "replacement-strong-password"}), 200, &login)
	other.token = login.Token
	mustJSON(t, other.request("GET", "/api/devices", nil), 200, &devices)
	mustJSON(t, other.request("DELETE", "/api/devices/"+devices[0]["id"].(string), nil), 200, nil)
	mustJSON(t, other.request("GET", "/api/me", nil), 401, nil)
}

func TestExpiredTrashCleanupAndBootstrapSafety(t *testing.T) {
	c := newTestClient(t)
	saved := c.push(note("expired-trash-note", "old note", "body"), 0)
	c.push(deleted(saved.Record), saved.Record.Version)
	past := time.Now().UTC().Add(-31 * 24 * time.Hour).Format(time.RFC3339Nano)
	c.a.db.Exec("UPDATE records SET deleted=? WHERE user_id=? AND id=?", past, c.uid, saved.Record.ID)
	c.a.cleanup()
	var payload string
	c.a.db.QueryRow("SELECT payload FROM records WHERE user_id=? AND id=?", c.uid, saved.Record.ID).Scan(&payload)
	if payload != "{\"purged\":true}" {
		t.Fatal("expired trash not purged")
	}
	a, e := openApp(t.TempDir(), t.TempDir(), "")
	if e != nil {
		t.Fatal(e)
	}
	defer a.db.Close()
	if e = a.bootstrap("admin", "weak"); e == nil {
		t.Fatal("weak bootstrap password accepted")
	}
}

func TestCORSAndMalformedRequests(t *testing.T) {
	c := newTestClient(t)
	for _, origin := range []string{"https://localhost", "capacitor://localhost", "https://notes.example.test"} {
		r := httptest.NewRequest("OPTIONS", "/api/sync", nil)
		r.Header.Set("Origin", origin)
		w := httptest.NewRecorder()
		c.h.ServeHTTP(w, r)
		if w.Code != 204 || w.Header().Get("Access-Control-Allow-Origin") != origin {
			t.Fatalf("CORS rejected app origin: %s", origin)
		}
	}
	r := httptest.NewRequest("OPTIONS", "/api/sync", nil)
	r.Header.Set("Origin", "https://hostile.example")
	w := httptest.NewRecorder()
	c.h.ServeHTTP(w, r)
	if w.Code != 403 {
		t.Fatal("unexpected cross-origin access")
	}
	r = httptest.NewRequest("POST", "/api/sync", strings.NewReader("{garbled"))
	r.Header.Set("Authorization", "Bearer "+c.token)
	w = httptest.NewRecorder()
	c.h.ServeHTTP(w, r)
	mustJSON(t, w, 400, nil)
	mustJSON(t, c.request("GET", "/api/missing", nil), 404, nil)
}

func TestPublicShareAndSPARoutes(t *testing.T) {
	c := newTestClient(t)
	index := "<!doctype html><html lang=\"zh-CN\"><body>yonote app shell</body></html>"
	if e := os.WriteFile(filepath.Join(c.a.web, "index.html"), []byte(index), 0600); e != nil {
		t.Fatal(e)
	}
	if e := os.WriteFile(filepath.Join(c.a.web, "app.js"), []byte("export const app = 'yonote';"), 0600); e != nil {
		t.Fatal(e)
	}
	if e := os.WriteFile(filepath.Join(c.a.web, "version.txt"), []byte(appVersion+"\n"), 0600); e != nil {
		t.Fatal(e)
	}
	version := c.request("GET", "/version.txt", nil)
	if version.Code != 200 || version.Body.String() != appVersion+"\n" || version.Header().Get("Cache-Control") != "no-cache" {
		t.Fatalf("unexpected version response: %d %q %v", version.Code, version.Body.String(), version.Header())
	}
	saved := c.push(note("public-page-note", "分享标题", "公开正文"), 0)
	var link struct{ Token string }
	mustJSON(t, c.request("POST", "/api/shares/"+saved.Record.ID, nil), 201, &link)
	public := &testClient{t: t, a: c.a, h: c.h}
	var shared record
	mustJSON(t, public.request("GET", "/api/public/"+link.Token, nil), 200, &shared)
	if stringValue(shared.Value, "plainText") != "公开正文" {
		t.Fatal("public API did not return shared content")
	}
	for _, path := range []string{"/", "/s/" + link.Token} {
		w := public.request("GET", path, nil)
		if w.Code != 200 || w.Body.String() != index {
			t.Fatalf("SPA route %s: %d %s", path, w.Code, w.Body.String())
		}
	}
	w := public.request("GET", "/app.js", nil)
	if w.Code != 200 || w.Body.String() != "export const app = 'yonote';" {
		t.Fatal("static assets did not resolve under configured web root")
	}
	mustJSON(t, public.request("GET", "/api/me", nil), 401, nil)
	mustJSON(t, c.request("DELETE", "/api/shares/"+link.Token, nil), 200, nil)
	mustJSON(t, public.request("GET", "/api/public/"+link.Token, nil), 404, nil)
}

func TestAdminDeleteUserAndKeyPrefix(t *testing.T) {
	c := newTestClient(t)
	other := c.other("temp-delete-user")
	saved := other.push(note("temp-user-note-01", "临时笔记", "将被清理"), 0)
	var share struct{ Token string }
	mustJSON(t, other.request("POST", "/api/shares/"+saved.Record.ID, nil), 201, &share)
	var createdKey struct {
		Key  string     `json:"key"`
		Item apiKeyInfo `json:"item"`
	}
	mustJSON(t, other.request("POST", "/api/keys", map[string]any{"name": "bot", "scopes": []string{"read"}}), 201, &createdKey)
	if len(createdKey.Item.Prefix) != 6 || createdKey.Item.Prefix != createdKey.Key[:6] {
		t.Fatalf("expected 6-char key prefix, got %q for %q", createdKey.Item.Prefix, createdKey.Key)
	}

	// Non-admin cannot delete accounts.
	mustJSON(t, other.request("DELETE", "/api/admin/users/"+c.uid, nil), 403, nil)
	// Admin cannot delete self.
	mustJSON(t, c.request("DELETE", "/api/admin/users/"+c.uid, nil), 400, nil)
	// Missing user returns 404.
	mustJSON(t, c.request("DELETE", "/api/admin/users/nonexistent-id", nil), 404, nil)

	// Delete target user and verify cascade cleanup.
	mustJSON(t, c.request("DELETE", "/api/admin/users/"+other.uid, nil), 200, nil)
	mustJSON(t, other.request("GET", "/api/me", nil), 401, nil)
	var users []user
	mustJSON(t, c.request("GET", "/api/admin/users", nil), 200, &users)
	for _, u := range users {
		if u.ID == other.uid {
			t.Fatal("deleted user still listed")
		}
	}
	var remaining int
	c.a.db.QueryRow("SELECT count(*) FROM records WHERE user_id=?", other.uid).Scan(&remaining)
	if remaining != 0 {
		t.Fatalf("expected 0 records for deleted user, got %d", remaining)
	}
}

func TestSyncStateDeltaHashShortCircuitCompactAndInstantDedup(t *testing.T) {
	c := newTestClient(t)

	// 1. Multiple edits to one note produce only ONE latest record on full pull from cursor=0.
	first := c.push(note("delta-note-01", "版本1", "内容1"), 0)
	curVer := first.Record.Version
	for i := 2; i <= 5; i++ {
		res := c.push(note("delta-note-01", fmt.Sprintf("版本%d", i), fmt.Sprintf("内容%d", i)), curVer)
		curVer = res.Record.Version
	}
	pulled := c.records()
	if len(pulled) != 1 || pulled[0].Version != curVer || stringValue(pulled[0].Value, "title") != "版本5" {
		t.Fatalf("expected 1 latest record on cursor=0 pull, got %d: %#v", len(pulled), pulled)
	}

	// 2. Content-hash short-circuit: pushing identical content (even with stale base) does not bump version or create conflict.
	var shortResp struct {
		Receipts        []compactReceipt `json:"receipts"`
		NextCursor      *int64           `json:"nextCursor"`
		HasOtherChanges *bool            `json:"hasOtherChanges"`
	}
	sameNote := note("delta-note-01", "版本5", "内容5")
	mustJSON(t, c.request("POST", "/api/sync", map[string]any{
		"mutations": []mutation{{OpID: randomID(), Base: 1, Record: sameNote}},
		"cursor":    curVer,
		"compact":   true,
	}), 200, &shortResp)
	if len(shortResp.Receipts) != 1 || !shortResp.Receipts[0].Unchanged || shortResp.Receipts[0].Version != curVer {
		t.Fatalf("expected unchanged short-circuit at version %d, got %#v", curVer, shortResp.Receipts)
	}
	if shortResp.Receipts[0].Record != nil || shortResp.Receipts[0].Conflict != nil {
		t.Fatalf("compact unchanged receipt should omit body and conflict: %#v", shortResp.Receipts[0])
	}
	if shortResp.HasOtherChanges == nil || *shortResp.HasOtherChanges || shortResp.NextCursor == nil || *shortResp.NextCursor != curVer {
		t.Fatalf("expected hasOtherChanges=false and nextCursor=%d, got %#v", curVer, shortResp)
	}

	// 3. Compact batch push with echo-skip nextCursor when no other device wrote, vs hasOtherChanges=true when another record changed.
	var batchResp struct {
		Receipts        []compactReceipt `json:"receipts"`
		NextCursor      *int64           `json:"nextCursor"`
		HasOtherChanges *bool            `json:"hasOtherChanges"`
	}
	mustJSON(t, c.request("POST", "/api/sync", map[string]any{
		"mutations": []mutation{
			{OpID: randomID(), Base: 0, Record: note("batch-note-a", "批量A", "正文A")},
			{OpID: randomID(), Base: 0, Record: note("batch-note-b", "批量B", "正文B")},
		},
		"cursor":  curVer,
		"compact": true,
	}), 200, &batchResp)
	if len(batchResp.Receipts) != 2 || batchResp.Receipts[0].Record != nil || batchResp.Receipts[1].Record != nil {
		t.Fatalf("compact receipts should omit record body: %#v", batchResp.Receipts)
	}
	if batchResp.HasOtherChanges == nil || *batchResp.HasOtherChanges || batchResp.NextCursor == nil || *batchResp.NextCursor <= curVer {
		t.Fatalf("expected echo-skip nextCursor > %d, got %#v", curVer, batchResp)
	}
	staleCursor := curVer
	// Now simulate another device writing note C, then this device pushes note D with staleCursor -> must signal hasOtherChanges=true.
	c.push(note("remote-note-c", "另一端C", "正文C"), 0)
	var otherResp struct {
		Receipts        []compactReceipt `json:"receipts"`
		NextCursor      *int64           `json:"nextCursor"`
		HasOtherChanges *bool            `json:"hasOtherChanges"`
	}
	mustJSON(t, c.request("POST", "/api/sync", map[string]any{
		"mutations": []mutation{{OpID: randomID(), Base: 0, Record: note("local-note-d", "本端D", "正文D")}},
		"cursor":    staleCursor,
		"compact":   true,
	}), 200, &otherResp)
	if otherResp.HasOtherChanges == nil || !*otherResp.HasOtherChanges || otherResp.NextCursor != nil {
		t.Fatalf("expected hasOtherChanges=true when remote changes exist, got %#v", otherResp)
	}

	// 4. Attachment SHA-256 instant dedup check.
	fileContent := "duplicate-image-bytes-for-instant-dedup"
	hash := hashToken(fileContent)
	var checkMiss struct {
		Exists bool `json:"exists"`
	}
	mustJSON(t, c.request("POST", "/api/attachments/check", map[string]any{
		"id": "attach-instant-1", "noteId": "batch-note-a", "hash": hash, "filename": "a.txt",
	}), 200, &checkMiss)
	if checkMiss.Exists {
		t.Fatal("expected exists=false before first upload")
	}
	mustJSON(t, c.upload("attach-instant-1", "batch-note-a", "a.txt", fileContent), 200, nil)

	var checkHit struct {
		Exists bool   `json:"exists"`
		Hash   string `json:"hash"`
	}
	mustJSON(t, c.request("POST", "/api/attachments/check", map[string]any{
		"id": "attach-instant-2", "noteId": "batch-note-b", "hash": hash, "filename": "b.txt",
	}), 200, &checkHit)
	if !checkHit.Exists || checkHit.Hash != hash {
		t.Fatalf("expected instant dedup hit with hash %s, got %#v", hash, checkHit)
	}
	dl := c.request("GET", "/api/attachments/attach-instant-2", nil)
	if dl.Code != 200 || dl.Body.String() != fileContent {
		t.Fatalf("instant-dedup attachment not downloadable: %d %q", dl.Code, dl.Body.String())
	}
}

func TestFirstRunWebSetupAndEmbeddedUI(t *testing.T) {
	a, e := openApp(t.TempDir(), "", "https://notes.example.test")
	if e != nil {
		t.Fatal(e)
	}
	defer a.db.Close()
	if e = a.bootstrap("", ""); e != nil {
		t.Fatalf("empty bootstrap should allow web setup, got: %v", e)
	}
	h := a.routes()
	req := func(method, path string, body any) *httptest.ResponseRecorder {
		var rBody io.Reader
		if body != nil {
			raw, _ := json.Marshal(body)
			rBody = bytes.NewReader(raw)
		}
		r := httptest.NewRequest(method, path, rBody)
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Origin", "http://tauri.localhost")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}

	// 1. Embedded web UI serves index.html & allows Tauri CORS preflight.
	webRes := req("GET", "/", nil)
	if webRes.Code != 200 || !strings.Contains(webRes.Body.String(), "<title>") {
		t.Fatalf("embedded web fallback failed: %d", webRes.Code)
	}
	if got := webRes.Header().Get("Access-Control-Allow-Origin"); got != "http://tauri.localhost" {
		t.Fatalf("expected Tauri CORS allow-origin, got %q", got)
	}

	// 2. Fresh DB reports needsSetup = true.
	var status struct {
		NeedsSetup bool `json:"needsSetup"`
	}
	mustJSON(t, req("GET", "/api/setup", nil), 200, &status)
	if !status.NeedsSetup {
		t.Fatal("expected needsSetup=true before initialization")
	}

	// 3. Reject weak password < 12 chars.
	mustJSON(t, req("POST", "/api/setup", map[string]string{
		"username": "admin",
		"password": "short",
		"device":   "桌面端",
	}), 400, nil)

	// 4. Create first admin & return bearer session.
	var setupRes struct {
		Token string `json:"token"`
		User  user   `json:"user"`
	}
	mustJSON(t, req("POST", "/api/setup", map[string]string{
		"username": "admin",
		"password": "correct-horse-battery",
		"device":   "Windows 桌面",
	}), 200, &setupRes)
	if setupRes.Token == "" || !setupRes.User.Admin || setupRes.User.Username != "admin" {
		t.Fatalf("unexpected setup response: %#v", setupRes)
	}

	// 5. Subsequent status reports needsSetup = false & POST /api/setup locks out with 403.
	mustJSON(t, req("GET", "/api/setup", nil), 200, &status)
	if status.NeedsSetup {
		t.Fatal("expected needsSetup=false after admin initialized")
	}
	mustJSON(t, req("POST", "/api/setup", map[string]string{
		"username": "attacker",
		"password": "correct-horse-battery",
	}), 403, nil)
}

func richNote(id, title string, blocks []any) record {
	doc := map[string]any{"type": "doc", "content": blocks}
	return record{
		ID:   id,
		Kind: "note",
		Value: map[string]any{
			"title":     title,
			"content":   doc,
			"plainText": docPlainText(doc),
		},
	}
}

func paraBlock(text string, marks ...map[string]any) map[string]any {
	txt := map[string]any{"type": "text", "text": text}
	if len(marks) > 0 {
		ms := make([]any, len(marks))
		for i, m := range marks {
			ms[i] = m
		}
		txt["marks"] = ms
	}
	return map[string]any{"type": "paragraph", "content": []any{txt}}
}

func TestThreeWayMergeNonOverlappingAndConflictDedup(t *testing.T) {
	c := newTestClient(t)
	base := c.push(richNote("merge-note-01", "病历记录", []any{
		paraBlock("第一段基线"),
		paraBlock("第二段保持不变"),
		paraBlock("第三段基线"),
	}), 0)

	// Device A edits paragraph 1 with bold mark on top of base.
	devA := richNote("merge-note-01", "病历记录", []any{
		paraBlock("第一段电脑加粗修改", map[string]any{"type": "bold"}),
		paraBlock("第二段保持不变"),
		paraBlock("第三段基线"),
	})
	afterA := c.push(devA, base.Record.Version)

	// Device B edits paragraph 3 and appends paragraph 4 based on the stale base version (compact mode).
	devB := richNote("merge-note-01", "病历记录", []any{
		paraBlock("第一段基线"),
		paraBlock("第二段保持不变"),
		paraBlock("第三段手机修改"),
		paraBlock("第四段手机新增"),
	})
	var compactResp struct {
		Receipts []compactReceipt `json:"receipts"`
	}
	mustJSON(t, c.request("POST", "/api/sync", map[string]any{
		"compact": true,
		"mutations": []mutation{{
			OpID:   "op-merge-non-overlap",
			Base:   base.Record.Version,
			Record: devB,
		}},
	}), 200, &compactResp)

	if len(compactResp.Receipts) != 1 {
		t.Fatalf("expected 1 receipt, got %#v", compactResp.Receipts)
	}
	r := compactResp.Receipts[0]
	if r.Conflict != nil {
		t.Fatalf("non-overlapping edits should auto-merge without creating a conflict copy: %#v", r.Conflict)
	}
	if r.Record == nil {
		t.Fatal("compact receipt must include full merged record when server auto-merges")
	}
	mergedPT := stringValue(r.Record.Value, "plainText")
	for _, want := range []string{"第一段电脑加粗修改", "第二段保持不变", "第三段手机修改", "第四段手机新增"} {
		if !strings.Contains(mergedPT, want) {
			t.Fatalf("merged plainText missing %q:\n%s", want, mergedPT)
		}
	}
	// Verify rich mark from Device A survived the merge intact.
	rawMerged, _ := json.Marshal(r.Record.Value["content"])
	if !strings.Contains(string(rawMerged), `"type":"bold"`) {
		t.Fatalf("expected bold mark from server side to be preserved, got %s", string(rawMerged))
	}
	if r.Version <= afterA.Record.Version {
		t.Fatalf("merged version %d should advance past %d", r.Version, afterA.Record.Version)
	}

	// Overlapping edit on the SAME paragraph (paragraph 2) must fall back to a conflict copy.
	ovBase := r.Record
	ovA := richNote("merge-note-01", "病历记录", []any{
		paraBlock("第一段电脑加粗修改", map[string]any{"type": "bold"}),
		paraBlock("第二段设备A改动"),
		paraBlock("第三段手机修改"),
		paraBlock("第四段手机新增"),
	})
	afterOvA := c.push(ovA, ovBase.Version)

	ovB := richNote("merge-note-01", "病历记录", []any{
		paraBlock("第一段电脑加粗修改", map[string]any{"type": "bold"}),
		paraBlock("第二段设备B不同改动"),
		paraBlock("第三段手机修改"),
		paraBlock("第四段手机新增"),
	})
	resConflict := c.mutate(ovB, ovBase.Version, "op-overlap-conflict-1")
	if resConflict.Conflict == nil {
		t.Fatal("overlapping edit on same paragraph must create a conflict copy")
	}
	countAfterFirstConflict := len(c.records())

	// Restoring server back to ovA and colliding again with an identical displaced copy should dedup conflict copies.
	c.push(ovA, resConflict.Record.Version)
	resConflict2 := c.mutate(ovB, afterOvA.Record.Version, "op-overlap-conflict-2")
	if resConflict2.Conflict != nil {
		t.Fatalf("identical active conflict copy should be deduplicated, got %#v", resConflict2.Conflict)
	}
	if len(c.records()) != countAfterFirstConflict {
		t.Fatalf("expected record count to stay %d after dedup, got %d", countAfterFirstConflict, len(c.records()))
	}
}

func TestLoginTrustedProxyRateLimitAndArgon2Cap(t *testing.T) {
	c := newTestClient(t)

	loginReq := func(remoteAddr, realIP, xff, username, password string) *httptest.ResponseRecorder {
		raw, _ := json.Marshal(map[string]string{
			"username": username,
			"password": password,
			"device":   "proxy-test",
		})
		r := httptest.NewRequest("POST", "/api/login", bytes.NewReader(raw))
		r.Header.Set("Content-Type", "application/json")
		r.RemoteAddr = remoteAddr
		if realIP != "" {
			r.Header.Set("X-Real-IP", realIP)
		}
		if xff != "" {
			r.Header.Set("X-Forwarded-For", xff)
		}
		w := httptest.NewRecorder()
		c.h.ServeHTTP(w, r)
		return w
	}

	// 1. Default (no trusted proxies configured): spoofed X-Real-IP / X-Forwarded-For must NOT bypass RemoteAddr rate limit.
	for i := 0; i < 12; i++ {
		w := loginReq("127.0.0.1:10001", fmt.Sprintf("203.0.113.%d", i+1), fmt.Sprintf("198.51.100.%d", i+1), "nobody", "wrong")
		if w.Code != 401 {
			t.Fatalf("attempt %d expected 401, got %d", i+1, w.Code)
		}
	}
	if w := loginReq("127.0.0.1:10002", "203.0.113.99", "", "admin", "correct-horse-battery"); w.Code != 429 {
		t.Fatalf("without trusted proxies, expected shared 127.0.0.1 bucket 429, got %d", w.Code)
	}

	// 2. Reject invalid trusted proxy specs.
	if err := c.a.setTrustedProxies("127.0.0.1,bad-ip"); err == nil {
		t.Fatal("expected error for invalid trusted proxy specification")
	}

	// 3. Configure trusted proxies and clear previous attempt state.
	if err := c.a.setTrustedProxies("127.0.0.1, ::1, 10.0.0.0/8"); err != nil {
		t.Fatalf("setTrustedProxies failed: %v", err)
	}
	c.a.loginMu.Lock()
	c.a.attempts = map[string]attempt{}
	c.a.loginMu.Unlock()

	// Attacker 1.2.3.4 via local Nginx exhausts its own bucket.
	for i := 0; i < 12; i++ {
		if w := loginReq("127.0.0.1:20001", "1.2.3.4", "", "nobody", "wrong"); w.Code != 401 {
			t.Fatalf("attacker attempt %d expected 401, got %d", i+1, w.Code)
		}
	}
	if w := loginReq("127.0.0.1:20001", "1.2.3.4", "", "nobody", "wrong"); w.Code != 429 {
		t.Fatalf("attacker 1.2.3.4 expected 429, got %d", w.Code)
	}

	// Legitimate user 5.6.7.8 via IPv4 and IPv6 trusted proxies is NOT locked out.
	if w := loginReq("127.0.0.1:20002", "5.6.7.8", "", "admin", "correct-horse-battery"); w.Code != 200 {
		t.Fatalf("legitimate user via IPv4 proxy expected 200, got %d: %s", w.Code, w.Body.String())
	}
	if w := loginReq("[::1]:20003", "5.6.7.8", "", "admin", "correct-horse-battery"); w.Code != 200 {
		t.Fatalf("legitimate user via IPv6 proxy expected 200, got %d: %s", w.Code, w.Body.String())
	}

	// Right-to-left X-Forwarded-For parsing skips trusted proxy 10.0.0.5 and attributes to locked 1.2.3.4 (ignoring spoofed leftmost 9.9.9.9).
	if w := loginReq("127.0.0.1:20004", "", "9.9.9.9, 1.2.3.4, 10.0.0.5", "admin", "correct-horse-battery"); w.Code != 429 {
		t.Fatalf("XFF right-to-left expected 429 for 1.2.3.4, got %d: %s", w.Code, w.Body.String())
	}

	// Untrusted direct peer 8.8.8.8 spoofing X-Real-IP: 1.2.3.4 uses its own bucket (8.8.8.8) and succeeds.
	if w := loginReq("8.8.8.8:30001", "1.2.3.4", "", "admin", "correct-horse-battery"); w.Code != 200 {
		t.Fatalf("untrusted direct peer should ignore X-Real-IP and use own bucket, got %d: %s", w.Code, w.Body.String())
	}

	// 4. Argon2id semaphore cap returns 503 + Retry-After when saturated, and recovers once released.
	for i := 0; i < cap(c.a.loginSem); i++ {
		c.a.loginSem <- struct{}{}
	}
	w503 := loginReq("127.0.0.1:20005", "9.8.7.6", "", "admin", "correct-horse-battery")
	if w503.Code != 503 || w503.Header().Get("Retry-After") == "" {
		t.Fatalf("expected 503 with Retry-After when Argon2 semaphore saturated, got %d header=%q", w503.Code, w503.Header().Get("Retry-After"))
	}
	for i := 0; i < cap(c.a.loginSem); i++ {
		<-c.a.loginSem
	}
	if w200 := loginReq("127.0.0.1:20005", "9.8.7.6", "", "admin", "correct-horse-battery"); w200.Code != 200 {
		t.Fatalf("expected 200 after semaphore released, got %d: %s", w200.Code, w200.Body.String())
	}
}

func TestCausalPrevOpIDsPreventLostResponseSelfConflict(t *testing.T) {
	c := newTestClient(t)
	base := c.push(richNote("causal-self-1", "标题", []any{
		paraBlock("第一段初始"),
		paraBlock("第二段初始"),
	}), 0)

	// 1. Client sends op2 based on v1, server commits v2, but response is lost in transit.
	edit2 := richNote("causal-self-1", "标题", []any{
		paraBlock("第一段第一次修改"),
		paraBlock("第二段初始"),
	})
	op2 := "op-causal-lost-2"
	res2 := c.mutate(edit2, base.Record.Version, op2)

	// 2. Client continues editing the SAME paragraph while still holding stale base=v1,
	// carrying prevOpIds=[op2]. Server should advance base to v2 and avoid a conflict copy.
	edit3 := richNote("causal-self-1", "标题", []any{
		paraBlock("第一段最终修改"),
		paraBlock("第二段初始"),
	})
	var syncResp struct {
		Receipts []receipt `json:"receipts"`
	}
	mustJSON(t, c.request("POST", "/api/sync", map[string]any{
		"mutations": []mutation{{
			OpID:      "op-causal-follow-3",
			Base:      base.Record.Version,
			PrevOpIDs: []string{op2},
			Record:    edit3,
		}},
	}), 200, &syncResp)
	r3 := syncResp.Receipts[0]
	if r3.Conflict != nil {
		t.Fatalf("expected causal prevOpIds to suppress self-conflict, got %#v", r3.Conflict)
	}
	if r3.Record.Version <= res2.Record.Version {
		t.Fatalf("expected version > %d, got %d", res2.Record.Version, r3.Record.Version)
	}

	// 3. Safety check: if a prior unacked op triggered a cross-device server auto-merge (ServerMerged=true),
	// causal advancement MUST NOT skip conflict/merge protection so the other device's edit is never lost.
	otherDev := richNote("causal-self-1", "标题", []any{
		paraBlock("第一段最终修改"),
		paraBlock("第二段另一设备新增内容"),
	})
	afterOther := c.push(otherDev, r3.Record.Version)

	edit4 := richNote("causal-self-1", "标题", []any{
		paraBlock("第一段客户端第四次修改"),
		paraBlock("第二段初始"),
	})
	op4 := "op-causal-merged-4"
	var resp4 struct {
		Receipts []receipt `json:"receipts"`
	}
	mustJSON(t, c.request("POST", "/api/sync", map[string]any{
		"mutations": []mutation{{
			OpID:   op4,
			Base:   r3.Record.Version,
			Record: edit4,
		}},
	}), 200, &resp4)
	r4 := resp4.Receipts[0]
	if !r4.ServerMerged || r4.Conflict != nil {
		t.Fatalf("expected op4 to auto-merge with ServerMerged=true, got %#v", r4)
	}

	// Client never received r4 (lost response), keeps editing paragraph 2 on stale base=r3 with prevOpIds=[op4].
	edit5 := richNote("causal-self-1", "标题", []any{
		paraBlock("第一段客户端第四次修改"),
		paraBlock("第二段客户端冲突修改"),
	})
	var resp5 struct {
		Receipts []receipt `json:"receipts"`
	}
	mustJSON(t, c.request("POST", "/api/sync", map[string]any{
		"mutations": []mutation{{
			OpID:      "op-causal-after-merge-5",
			Base:      r3.Record.Version,
			PrevOpIDs: []string{op4},
			Record:    edit5,
		}},
	}), 200, &resp5)
	r5 := resp5.Receipts[0]
	if r5.Conflict == nil {
		t.Fatalf("expected conflict copy instead of overwriting other device edit when prevOp was ServerMerged, got %#v (afterOther=%d)", r5, afterOther.Record.Version)
	}
	if !strings.Contains(stringValue(r5.Conflict.Value, "plainText"), "第二段另一设备新增内容") {
		t.Fatalf("conflict copy lost other device edit: %s", stringValue(r5.Conflict.Value, "plainText"))
	}
}

func TestThreeWayMergeFindsCoalescedHistoryAncestorViaReceipts(t *testing.T) {
	c := newTestClient(t)
	v1 := c.push(richNote("merge-coalesced-1", "病历", []any{
		paraBlock("第一段基线"),
		paraBlock("第二段不变"),
		paraBlock("第三段基线"),
	}), 0)

	// Second user edit within 5 minutes (count=1 -> inserts 2nd history row for v2).
	v2 := c.push(richNote("merge-coalesced-1", "病历", []any{
		paraBlock("第一段版本2"),
		paraBlock("第二段不变"),
		paraBlock("第三段基线"),
	}), v1.Record.Version)

	// Third user edit within 5 minutes (count=2 -> coalesces/overwrites the v2 row in history table with v3).
	v3 := c.push(richNote("merge-coalesced-1", "病历", []any{
		paraBlock("第一段版本3"),
		paraBlock("第二段不变"),
		paraBlock("第三段基线"),
	}), v2.Record.Version)

	// Verify v2 is no longer in history table so the receipts fallback is actually exercised.
	var histCount int
	if err := c.a.db.QueryRow("SELECT count(*) FROM history WHERE user_id=? AND note_id=? AND version=?", c.uid, "merge-coalesced-1", v2.Record.Version).Scan(&histCount); err != nil {
		t.Fatal(err)
	}
	if histCount != 0 {
		t.Fatalf("expected v2 (%d) to be coalesced out of history table, got count=%d", v2.Record.Version, histCount)
	}

	// Another device edits paragraph 3 based on v2 (which was coalesced from history).
	devB := richNote("merge-coalesced-1", "病历", []any{
		paraBlock("第一段版本2"),
		paraBlock("第二段不变"),
		paraBlock("第三段另一设备修改"),
	})
	res := c.mutate(devB, v2.Record.Version, "op-merge-via-receipts")
	if res.Conflict != nil {
		t.Fatalf("expected three-way merge using receipts fallback to avoid conflict copy, got %#v (v3=%d)", res.Conflict, v3.Record.Version)
	}
	pt := stringValue(res.Record.Value, "plainText")
	if !strings.Contains(pt, "第一段版本3") || !strings.Contains(pt, "第三段另一设备修改") {
		t.Fatalf("merged content missing expected edits: %s", pt)
	}
}
