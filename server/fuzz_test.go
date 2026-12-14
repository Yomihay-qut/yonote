package main

import (
	"bytes"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"runtime"
	"strings"
	"testing"
	"time"
)

type fuzzEnv struct {
	a      *app
	h      http.Handler
	token  string
	apiKey string
	noteID string
}

func newFuzzEnv(f *testing.F) *fuzzEnv {
	f.Helper()
	a, err := openApp(f.TempDir(), f.TempDir(), "https://notes.example.test")
	if err != nil {
		f.Fatal(err)
	}
	f.Cleanup(func() { a.db.Close() })
	if err := a.bootstrap("admin", "correct-horse-battery"); err != nil {
		f.Fatal(err)
	}
	h := a.routes()

	// Login once to obtain a valid session token.
	loginBody := `{"username":"admin","password":"correct-horse-battery","device":"fuzz"}`
	req := httptest.NewRequest("POST", "/api/login", strings.NewReader(loginBody))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != 200 {
		f.Fatalf("fuzz login failed: HTTP %d: %s", w.Code, w.Body.String())
	}
	var loginRes struct {
		Token string `json:"token"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &loginRes); err != nil {
		f.Fatal(err)
	}

	// Seed a few notes so search/attachments/MCP have realistic data to query.
	seedNotes := []mutation{
		{
			OpID: "fuzz-seed-1",
			Base: 0,
			Record: note("fuzz-note-001", "项目计划与复盘", "第一段正文：包含中文、English、123456、\"引号\" 与 special*chars."),
		},
		{
			OpID: "fuzz-seed-2",
			Base: 0,
			Record: note("fuzz-note-002", "Shopping List", "Milk, eggs, coffee, and 抹茶拿铁."),
		},
	}
	syncPayload, _ := json.Marshal(map[string]any{"mutations": seedNotes})
	req = httptest.NewRequest("POST", "/api/sync", bytes.NewReader(syncPayload))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+loginRes.Token)
	w = httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != 200 {
		f.Fatalf("fuzz seed sync failed: HTTP %d: %s", w.Code, w.Body.String())
	}

	// Create a scoped API key for MCP fuzzing.
	keyPayload := `{"name":"fuzz-mcp","scopes":["read","write","todo"],"folderIds":[]}`
	req = httptest.NewRequest("POST", "/api/keys", strings.NewReader(keyPayload))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+loginRes.Token)
	w = httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != 201 {
		f.Fatalf("fuzz create key failed: HTTP %d: %s", w.Code, w.Body.String())
	}
	var keyRes struct {
		Key string `json:"key"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &keyRes); err != nil {
		f.Fatal(err)
	}

	return &fuzzEnv{
		a:      a,
		h:      h,
		token:  loginRes.Token,
		apiKey: keyRes.Key,
		noteID: "fuzz-note-001",
	}
}

// FuzzMarkdownRoundTrip fuzzes the custom Markdown <-> TipTap JSON parser/serializer.
func FuzzMarkdownRoundTrip(f *testing.F) {
	f.Add("# Title\n\n- [ ] task\n- [x] **bold** *italic* `code` [link](https://example.com)\n\n> quote", "## append\n\ntext")
	f.Add("```go\nfmt.Println(\"hi\")\n```\n---\n1. one\n2. two", "")
	f.Add(">>>>> nested quote", "~~strike~~ `unclosed")
	f.Add("**__``[[(())]]", "\r\n\x00\xff")
	f.Add(strings.Repeat(">", 512)+" deep", "")
	f.Add(strings.Repeat("> ", 256)+"spaced", "")
	f.Add("", "")

	f.Fuzz(func(t *testing.T, md string, extra string) {
		start := time.Now()
		doc := markdownToDoc(md)
		if doc == nil {
			t.Fatal("markdownToDoc returned nil")
		}
		if elapsed := time.Since(start); elapsed > 500*time.Millisecond {
			t.Fatalf("markdownToDoc slow (%v) on len=%d", elapsed, len(md))
		}
		if _, err := json.Marshal(doc); err != nil {
			t.Fatalf("marshal doc failed: %v", err)
		}
		out := docToMarkdown(doc)
		doc2 := markdownToDoc(out)
		if doc2 == nil {
			t.Fatal("second markdownToDoc returned nil")
		}
		merged := appendMarkdownToDoc(doc, extra)
		if merged == nil {
			t.Fatal("appendMarkdownToDoc returned nil")
		}
		if _, err := json.Marshal(merged); err != nil {
			t.Fatalf("marshal merged doc failed: %v", err)
		}
	})
}

// TestMarkdownQuoteAmplification measures CPU/memory amplification of nested blockquotes
// at safe input sizes (1KB–20KB) without exhausting host RAM.
func TestMarkdownQuoteAmplification(t *testing.T) {
	for _, n := range []int{1000, 5000, 10000, 20000} {
		input := strings.Repeat(">", n) + "x"
		runtime.GC()
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		start := time.Now()
		doc := markdownToDoc(input)
		raw, err := json.Marshal(doc)
		elapsed := time.Since(start)
		runtime.ReadMemStats(&after)
		if err != nil {
			t.Fatalf("n=%d marshal error: %v", n, err)
		}
		allocBytes := after.TotalAlloc - before.TotalAlloc
		t.Logf("input=%d B -> json=%d B, totalAlloc=%.2f MB (%.0fx), elapsed=%v",
			len(input), len(raw), float64(allocBytes)/(1024*1024), float64(allocBytes)/float64(len(input)), elapsed)
	}
}

// FuzzSearchFTS5 fuzzes GET /api/search?q=... against SQLite FTS5 trigram and LIKE fallback.
func FuzzSearchFTS5(f *testing.F) {
	env := newFuzzEnv(f)
	f.Add("计划")
	f.Add("项目计划")
	f.Add(`"unclosed quote`)
	f.Add(`""`)
	f.Add(`a OR b NOT c NEAR(x, y)`)
	f.Add(`* ^ : ( ) { } [ ]`)
	f.Add(`\%_\\`)
	f.Add("\x00\x01\x02\xff")
	f.Add(strings.Repeat("字", 600))

	f.Fuzz(func(t *testing.T, q string) {
		target := "/api/search?q=" + url.QueryEscape(q)
		req := httptest.NewRequest("GET", target, nil)
		req.Header.Set("Authorization", "Bearer "+env.token)
		w := httptest.NewRecorder()
		env.h.ServeHTTP(w, req)
		if w.Code >= 500 {
			t.Fatalf("HTTP %d on search q=%q: %s", w.Code, q, w.Body.String())
		}
	})
}

// FuzzSyncMutations fuzzes POST /api/sync with arbitrary JSON payloads.
func FuzzSyncMutations(f *testing.F) {
	env := newFuzzEnv(f)
	f.Add([]byte(`{"mutations":[]}`))
	f.Add([]byte(`{"mutations":[{"opId":"op1","base":0,"record":{"id":"note-12345678","kind":"note","value":{"title":"t","plainText":"b"}}}]}`))
	f.Add([]byte(`{"mutations":[{"opId":"op2","base":-1,"record":{"id":"../etc/passwd","kind":"folder","value":{"name":"","module":"bad"}}}]}`))
	f.Add([]byte(`{"mutations":[{"opId":"op3","base":999999,"record":{"id":"fuzz-note-001","kind":"note","value":{"purged":true}}}]}`))
	f.Add([]byte(`{invalid json`))
	f.Add([]byte(`null`))

	f.Fuzz(func(t *testing.T, body []byte) {
		if len(body) > 256<<10 {
			return
		}
		req := httptest.NewRequest("POST", "/api/sync", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+env.token)
		w := httptest.NewRecorder()
		env.h.ServeHTTP(w, req)
		if w.Code >= 500 {
			t.Fatalf("HTTP %d on /api/sync body=%q: %s", w.Code, string(body), w.Body.String())
		}
	})
}

// FuzzMCPHandler fuzzes POST /mcp JSON-RPC handling and tool dispatch.
func FuzzMCPHandler(f *testing.F) {
	env := newFuzzEnv(f)
	f.Add([]byte(`{"jsonrpc":"2.0","id":1,"method":"initialize"}`))
	f.Add([]byte(`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`))
	f.Add([]byte(`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"search_notes","arguments":{"query":"\"\" OR *"}}}`))
	f.Add([]byte(`{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"read_note","arguments":{"id":"fuzz-note-001","offset":-100,"limit":999999}}}`))
	f.Add([]byte(`{"jsonrpc":"2.0","id":"str","method":"tools/call","params":{"name":"unknown_tool","arguments":null}}`))
	f.Add([]byte(`not-json`))

	f.Fuzz(func(t *testing.T, body []byte) {
		if len(body) > 256<<10 {
			return
		}
		req := httptest.NewRequest("POST", "/mcp", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+env.apiKey)
		w := httptest.NewRecorder()
		env.h.ServeHTTP(w, req)
		if w.Code >= 500 {
			t.Fatalf("HTTP %d on /mcp body=%q: %s", w.Code, string(body), w.Body.String())
		}
	})
}

// FuzzAttachmentCheckAndUpload fuzzes attachment check & multipart upload validation.
func FuzzAttachmentCheckAndUpload(f *testing.F) {
	env := newFuzzEnv(f)
	f.Add("att-fuzz-0001", "fuzz-note-001", strings.Repeat("a", 64), "hello.txt", []byte("sample content"))
	f.Add("../evil", "fuzz-note-001", "not-a-hash", "../../etc/passwd", []byte{0, 1, 2, 3})
	f.Add("att-fuzz-0002", "missing-note", strings.Repeat("0", 64), ".\x00/\\..", []byte{})

	f.Fuzz(func(t *testing.T, id, noteID, hash, filename string, data []byte) {
		if len(data) > 64<<10 {
			return
		}
		// 1. Check endpoint
		checkBody, _ := json.Marshal(map[string]string{
			"id":       id,
			"noteId":   noteID,
			"hash":     hash,
			"filename": filename,
		})
		req := httptest.NewRequest("POST", "/api/attachments/check", bytes.NewReader(checkBody))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+env.token)
		w := httptest.NewRecorder()
		env.h.ServeHTTP(w, req)
		if w.Code >= 500 {
			t.Fatalf("HTTP %d on /api/attachments/check id=%q filename=%q: %s", w.Code, id, filename, w.Body.String())
		}

		// 2. Multipart upload endpoint
		var buf bytes.Buffer
		mw := multipart.NewWriter(&buf)
		part, err := mw.CreateFormFile("file", filename)
		if err != nil {
			return
		}
		_, _ = io.Copy(part, bytes.NewReader(data))
		_ = mw.WriteField("id", id)
		_ = mw.WriteField("noteId", noteID)
		_ = mw.Close()

		req = httptest.NewRequest("POST", "/api/attachments", &buf)
		req.Header.Set("Content-Type", mw.FormDataContentType())
		req.Header.Set("Authorization", "Bearer "+env.token)
		w = httptest.NewRecorder()
		env.h.ServeHTTP(w, req)
		if w.Code >= 500 {
			t.Fatalf("HTTP %d on /api/attachments id=%q filename=%q: %s", w.Code, id, filename, w.Body.String())
		}
	})
}
