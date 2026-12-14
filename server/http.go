package main

import (
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
)

type apiError struct {
	status int
	msg    string
}

func (e apiError) Error() string { return e.msg }
func bad(s string) error         { return apiError{400, s} }

func output(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func decodeLimit(w http.ResponseWriter, r *http.Request, v any, maxBytes int64) error {
	r.Body = http.MaxBytesReader(w, r.Body, maxBytes)
	d := json.NewDecoder(r.Body)
	if e := d.Decode(v); e != nil {
		return bad("请求内容格式错误或超出大小限制")
	}
	var extra any
	if d.Decode(&extra) != io.EOF {
		return bad("请求格式错误")
	}
	return nil
}

func decode(w http.ResponseWriter, r *http.Request, v any) error {
	return decodeLimit(w, r, v, 8<<20)
}

func fail(w http.ResponseWriter, e error) {
	var ae apiError
	if errors.As(e, &ae) {
		output(w, ae.status, map[string]string{"error": ae.msg})
	} else {
		log.Printf("request failed: %v", e)
		output(w, 500, map[string]string{"error": "服务暂时繁忙，请稍后重试"})
	}
}

type handler func(http.ResponseWriter, *http.Request, user) error

func (a *app) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/health", func(w http.ResponseWriter, r *http.Request) {
		output(w, 200, map[string]string{"status": "ok"})
	})
	mux.HandleFunc("GET /api/setup", a.setupStatus)
	mux.HandleFunc("POST /api/setup", a.setup)
	mux.HandleFunc("POST /api/login", a.login)
	mux.HandleFunc("GET /api/me", a.auth(false, a.me))
	mux.HandleFunc("POST /api/sync", a.auth(false, a.push))
	mux.HandleFunc("GET /api/changes", a.auth(false, a.pull))
	mux.HandleFunc("GET /api/search", a.auth(false, a.search))
	mux.HandleFunc("GET /api/history/{id}", a.auth(false, a.history))
	mux.HandleFunc("DELETE /api/records/{id}", a.auth(false, a.purge))
	mux.HandleFunc("POST /api/attachments/check", a.auth(false, a.checkAttachment))
	mux.HandleFunc("POST /api/attachments", a.auth(false, a.upload))
	mux.HandleFunc("GET /api/attachments/{id}", a.auth(false, a.download))
	mux.HandleFunc("DELETE /api/attachments/{id}", a.auth(false, a.removeAttachment))
	mux.HandleFunc("GET /api/shares/{id}", a.auth(false, a.listShares))
	mux.HandleFunc("POST /api/shares/{id}", a.auth(false, a.createShare))
	mux.HandleFunc("DELETE /api/shares/{token}", a.auth(false, a.revokeShare))
	mux.HandleFunc("GET /api/public/{token}", a.publicShare)
	mux.HandleFunc("GET /api/public/{token}/attachments/{id}", a.publicAttachment)
	mux.HandleFunc("GET /api/devices", a.auth(false, a.devices))
	mux.HandleFunc("DELETE /api/devices/{id}", a.auth(false, a.revokeDevice))
	mux.HandleFunc("GET /api/keys", a.auth(false, a.listAPIKeys))
	mux.HandleFunc("POST /api/keys", a.auth(false, a.createAPIKey))
	mux.HandleFunc("DELETE /api/keys/{id}", a.auth(false, a.revokeAPIKey))
	mux.HandleFunc("GET /api/agent/folders", a.authAgent("read", a.httpAgentFolders))
	mux.HandleFunc("GET /api/agent/notes", a.authAgent("read", a.httpAgentListNotes))
	mux.HandleFunc("GET /api/agent/notes/{id}", a.authAgent("read", a.httpAgentReadNote))
	mux.HandleFunc("GET /api/agent/notes/{id}/history", a.authAgent("read", a.httpAgentNoteHistory))
	mux.HandleFunc("GET /api/agent/notes/{id}/diff", a.authAgent("read", a.httpAgentNoteDiff))
	mux.HandleFunc("POST /api/agent/notes", a.authAgent("write", a.httpAgentCreateNote))
	mux.HandleFunc("PATCH /api/agent/notes/{id}", a.authAgent("write", a.httpAgentUpdateNote))
	mux.HandleFunc("POST /api/agent/notes/{id}/edit", a.authAgent("write", a.httpAgentEditNote))
	mux.HandleFunc("POST /api/agent/notes/{id}/append", a.authAgent("write", a.httpAgentAppendNote))
	mux.HandleFunc("POST /api/agent/diary/append", a.authAgent("write", a.httpAgentAppendDiary))
	mux.HandleFunc("DELETE /api/agent/notes/{id}", a.authAgent("write", a.httpAgentTrashNote))
	mux.HandleFunc("GET /api/agent/todos", a.authAgent("read", a.httpAgentListTodos))
	mux.HandleFunc("POST /api/agent/todos", a.authAgent("todo", a.httpAgentCreateTodo))
	mux.HandleFunc("PATCH /api/agent/todos/{id}", a.authAgent("todo", a.httpAgentUpdateTodo))
	mux.HandleFunc("DELETE /api/agent/todos/{id}", a.authAgent("todo", a.httpAgentTrashTodo))
	mux.HandleFunc("/mcp", a.handleMCP)
	mux.HandleFunc("GET /api/admin/users", a.auth(true, a.users))
	mux.HandleFunc("POST /api/admin/users", a.auth(true, a.createUser))
	mux.HandleFunc("PATCH /api/admin/users/{id}", a.auth(true, a.updateUser))
	mux.HandleFunc("DELETE /api/admin/users/{id}", a.auth(true, a.deleteUser))
	mux.HandleFunc("/", a.serveWeb)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self' data:; connect-src 'self' https:; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'")
		if strings.HasPrefix(r.URL.Path, "/api/") || r.URL.Path == "/mcp" {
			w.Header().Set("Cache-Control", "no-store")
		}
		origin := r.Header.Get("Origin")
		allowed := origin == "https://localhost" ||
			origin == "capacitor://localhost" ||
			origin == "http://localhost" ||
			origin == "https://tauri.localhost" ||
			origin == "http://tauri.localhost" ||
			origin == a.origin
		if allowed && origin != "" {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Headers", "Authorization,Content-Type")
			w.Header().Set("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS")
		}
		if r.Method == "OPTIONS" {
			if !allowed {
				w.WriteHeader(403)
			} else {
				w.WriteHeader(204)
			}
			return
		}
		mux.ServeHTTP(w, r)
	})
}

func (a *app) serveEmbeddedFile(w http.ResponseWriter, r *http.Request, webFS fs.FS, name string) bool {
	f, err := webFS.Open(name)
	if err != nil {
		return false
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || info.IsDir() {
		return false
	}
	rs, ok := f.(io.ReadSeeker)
	if !ok {
		return false
	}
	if strings.HasSuffix(name, ".webmanifest") {
		w.Header().Set("Content-Type", "application/manifest+json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
	} else if name == "sw.js" || name == "index.html" {
		w.Header().Set("Cache-Control", "no-cache")
	}
	http.ServeContent(w, r, info.Name(), info.ModTime(), rs)
	return true
}

func (a *app) serveWeb(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/api/") {
		output(w, 404, map[string]string{"error": "接口不存在"})
		return
	}
	rel := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
	if a.web != "" {
		cleanWeb := filepath.Clean(a.web)
		p := filepath.Join(cleanWeb, filepath.FromSlash(rel))
		if p == cleanWeb || strings.HasPrefix(p, cleanWeb+string(filepath.Separator)) {
			if st, err := os.Stat(p); err == nil && !st.IsDir() {
				if strings.HasSuffix(p, ".webmanifest") {
					w.Header().Set("Content-Type", "application/manifest+json; charset=utf-8")
					w.Header().Set("Cache-Control", "no-cache")
				} else if strings.HasSuffix(p, string(filepath.Separator)+"sw.js") {
					w.Header().Set("Cache-Control", "no-cache")
				}
				http.ServeFile(w, r, p)
				return
			}
		}
		if s, e := os.Stat(filepath.Join(cleanWeb, "index.html")); e == nil && !s.IsDir() {
			w.Header().Set("Cache-Control", "no-cache")
			http.ServeFile(w, r, filepath.Join(cleanWeb, "index.html"))
			return
		}
	}
	if webFS := embeddedWeb(); webFS != nil {
		if rel != "" && a.serveEmbeddedFile(w, r, webFS, rel) {
			return
		}
		if a.serveEmbeddedFile(w, r, webFS, "index.html") {
			return
		}
	}
	http.NotFound(w, r)
}

func intQuery(r *http.Request, key string) int64 {
	n, _ := strconv.ParseInt(r.URL.Query().Get(key), 10, 64)
	return n
}
