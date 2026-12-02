package main

import (
	"net/http"
	"strconv"
	"strings"
)

func (a *app) httpAgentFolders(w http.ResponseWriter, r *http.Request, p agentPrincipal) error {
	folders, e := a.agentListFolders(p)
	if e != nil {
		return e
	}
	output(w, 200, folders)
	return nil
}

func (a *app) httpAgentListNotes(w http.ResponseWriter, r *http.Request, p agentPrincipal) error {
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	notes, e := a.agentListNotes(p, r.URL.Query().Get("q"), r.URL.Query().Get("folder"), limit)
	if e != nil {
		return e
	}
	output(w, 200, notes)
	return nil
}

func (a *app) httpAgentReadNote(w http.ResponseWriter, r *http.Request, p agentPrincipal) error {
	q := r.URL.Query()
	note, e := a.agentReadNoteAt(p, r.PathValue("id"), q.Get("version"), q.Get("historyId"))
	if e != nil {
		return e
	}
	output(w, 200, note)
	return nil
}

func (a *app) httpAgentNoteHistory(w http.ResponseWriter, r *http.Request, p agentPrincipal) error {
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	res, e := a.agentListNoteHistory(p, r.PathValue("id"), limit)
	if e != nil {
		return e
	}
	output(w, 200, res)
	return nil
}

func (a *app) httpAgentNoteDiff(w http.ResponseWriter, r *http.Request, p agentPrincipal) error {
	q := r.URL.Query()
	ctxLines := -1
	if raw := strings.TrimSpace(q.Get("context")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil {
			ctxLines = n
		}
	}
	res, e := a.agentDiffNote(p, r.PathValue("id"), q.Get("from"), q.Get("to"), ctxLines)
	if e != nil {
		return e
	}
	output(w, 200, res)
	return nil
}

func (a *app) httpAgentCreateNote(w http.ResponseWriter, r *http.Request, p agentPrincipal) error {
	var in struct {
		Title    string `json:"title"`
		Markdown string `json:"markdown"`
		FolderID string `json:"folderId"`
		Folder   string `json:"folder"`
		Pinned   bool   `json:"pinned"`
		Starred  bool   `json:"starred"`
	}
	if e := decodeLimit(w, r, &in, 512<<10); e != nil {
		return e
	}
	note, e := a.agentCreateNote(p, in.Title, in.Markdown, in.FolderID, in.Folder, in.Pinned, in.Starred)
	if e != nil {
		return e
	}
	output(w, 201, note)
	return nil
}

func (a *app) httpAgentUpdateNote(w http.ResponseWriter, r *http.Request, p agentPrincipal) error {
	var patch notePatch
	if e := decodeLimit(w, r, &patch, 512<<10); e != nil {
		return e
	}
	note, e := a.agentUpdateNote(p, r.PathValue("id"), patch)
	if e != nil {
		return e
	}
	output(w, 200, note)
	return nil
}

func (a *app) httpAgentEditNote(w http.ResponseWriter, r *http.Request, p agentPrincipal) error {
	var in struct {
		Edits           []noteTextEdit `json:"edits"`
		ExpectedVersion *int64         `json:"expectedVersion"`
	}
	if e := decodeLimit(w, r, &in, 512<<10); e != nil {
		return e
	}
	out, e := a.agentEditNote(p, r.PathValue("id"), in.Edits, in.ExpectedVersion)
	if e != nil {
		return e
	}
	output(w, 200, out.Detail)
	return nil
}

func (a *app) httpAgentAppendNote(w http.ResponseWriter, r *http.Request, p agentPrincipal) error {
	var in struct {
		Markdown  string `json:"markdown"`
		Timestamp bool   `json:"timestamp"`
	}
	if e := decodeLimit(w, r, &in, 512<<10); e != nil {
		return e
	}
	note, e := a.agentAppendNote(p, r.PathValue("id"), in.Markdown, in.Timestamp)
	if e != nil {
		return e
	}
	output(w, 200, note)
	return nil
}

func (a *app) httpAgentAppendDiary(w http.ResponseWriter, r *http.Request, p agentPrincipal) error {
	var in struct {
		Markdown  string `json:"markdown"`
		Date      string `json:"date"`
		Folder    string `json:"folder"`
		Timestamp *bool  `json:"timestamp"`
	}
	if e := decodeLimit(w, r, &in, 512<<10); e != nil {
		return e
	}
	addTS := true
	if in.Timestamp != nil {
		addTS = *in.Timestamp
	}
	note, e := a.agentAppendDiary(p, in.Markdown, in.Date, in.Folder, addTS)
	if e != nil {
		return e
	}
	output(w, 200, note)
	return nil
}

func (a *app) httpAgentTrashNote(w http.ResponseWriter, r *http.Request, p agentPrincipal) error {
	if e := a.agentSoftDelete(p, "note", r.PathValue("id")); e != nil {
		return e
	}
	output(w, 200, map[string]bool{"ok": true, "trashed": true})
	return nil
}

func (a *app) httpAgentListTodos(w http.ResponseWriter, r *http.Request, p agentPrincipal) error {
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	todos, e := a.agentListTodos(p, r.URL.Query().Get("done"), r.URL.Query().Get("q"), r.URL.Query().Get("folder"), limit)
	if e != nil {
		return e
	}
	output(w, 200, todos)
	return nil
}

func (a *app) httpAgentCreateTodo(w http.ResponseWriter, r *http.Request, p agentPrincipal) error {
	var in struct {
		Title    string `json:"title"`
		Note     string `json:"note"`
		FolderID string `json:"folderId"`
		Folder   string `json:"folder"`
		Pinned   bool   `json:"pinned"`
	}
	if e := decodeLimit(w, r, &in, 128<<10); e != nil {
		return e
	}
	todo, e := a.agentCreateTodo(p, in.Title, in.Note, in.FolderID, in.Folder, in.Pinned)
	if e != nil {
		return e
	}
	output(w, 201, todo)
	return nil
}

func (a *app) httpAgentUpdateTodo(w http.ResponseWriter, r *http.Request, p agentPrincipal) error {
	var patch todoPatch
	if e := decodeLimit(w, r, &patch, 128<<10); e != nil {
		return e
	}
	todo, e := a.agentUpdateTodo(p, r.PathValue("id"), patch)
	if e != nil {
		return e
	}
	output(w, 200, todo)
	return nil
}

func (a *app) httpAgentTrashTodo(w http.ResponseWriter, r *http.Request, p agentPrincipal) error {
	if e := a.agentSoftDelete(p, "todo", r.PathValue("id")); e != nil {
		return e
	}
	output(w, 200, map[string]bool{"ok": true, "trashed": true})
	return nil
}
