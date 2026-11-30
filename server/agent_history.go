package main

import (
	"database/sql"
	"encoding/json"
	"strconv"
	"strings"
	"unicode/utf8"
)

func agentHistorySource(p agentPrincipal) string {
	name := strings.TrimSpace(p.KeyName)
	if name != "" {
		return "agent:" + name
	}
	return "agent"
}

func noteMarkdown(v record) string {
	md := docToMarkdown(v.Value["content"])
	if md == "" {
		md = stringValue(v.Value, "plainText")
	}
	return md
}

type agentNoteCommit struct {
	HistoryID    string `json:"historyId"`
	Version      int64  `json:"version"`
	Source       string `json:"source"`
	CreatedAt    string `json:"createdAt"`
	UpdatedAt    string `json:"updatedAt"`
	Title        string `json:"title"`
	CharCount    int    `json:"charCount"`
	AddedLines   int    `json:"addedLines"`
	RemovedLines int    `json:"removedLines"`
	TitleChanged bool   `json:"titleChanged"`
}

type agentNoteHistoryResult struct {
	NoteID         string            `json:"noteId"`
	CurrentVersion int64             `json:"currentVersion"`
	CurrentTitle   string            `json:"currentTitle"`
	TotalCommits   int               `json:"totalCommits"`
	Commits        []agentNoteCommit `json:"commits"`
}

type agentNoteDiffResult struct {
	NoteID        string `json:"noteId"`
	FromVersion   int64  `json:"fromVersion"`
	ToVersion     int64  `json:"toVersion"`
	FromHistoryID string `json:"fromHistoryId,omitempty"`
	ToHistoryID   string `json:"toHistoryId,omitempty"`
	FromSource    string `json:"fromSource"`
	ToSource      string `json:"toSource"`
	FromTime      string `json:"fromTime,omitempty"`
	ToTime        string `json:"toTime"`
	TitleChanged  bool   `json:"titleChanged"`
	OldTitle      string `json:"oldTitle"`
	NewTitle      string `json:"newTitle"`
	Identical     bool   `json:"identical"`
	AddedLines    int    `json:"addedLines"`
	RemovedLines  int    `json:"removedLines"`
	HunkCount     int    `json:"hunkCount"`
	Diff          string `json:"diff"`
}

// A read transaction keeps authorization, the current version and both ends of
// a comparison consistent. Only selected payloads leave the transaction.
type noteHistory struct {
	tx                              *sql.Tx
	uid, id, folder, title, updated string
	version                         int64
}

func (a *app) openNoteHistory(p agentPrincipal, id string) (*noteHistory, error) {
	tx, err := a.db.Begin()
	if err != nil {
		return nil, err
	}
	h := &noteHistory{tx: tx, uid: p.User.ID, id: id}
	err = tx.QueryRow(`SELECT version,updated,COALESCE(json_extract(payload,'$.folderId'),''),COALESCE(json_extract(payload,'$.title'),'')
 FROM records WHERE user_id=? AND id=? AND kind='note' AND deleted IS NULL AND COALESCE(json_extract(payload,'$.purged'),0)=0`, h.uid, id).Scan(&h.version, &h.updated, &h.folder, &h.title)
	if err == sql.ErrNoRows {
		err = apiError{404, "备忘不存在"}
	}
	if err == nil && !p.folderAllowed(h.folder) {
		err = apiError{403, "当前密钥无权访问该文件夹中的备忘"}
	}
	if err != nil {
		tx.Rollback()
		return nil, err
	}
	return h, nil
}

type snapshot struct {
	ID, CreatedAt, Source string
	Version               int64
	raw                   []byte
	current               bool
}

func (s snapshot) unpack() (record, error) {
	var r record
	var err error
	switch {
	case s.current:
		err = json.Unmarshal(s.raw, &r.Value)
		r.UpdatedAt = s.CreatedAt
	case s.raw != nil:
		err = json.Unmarshal(s.raw, &r)
	}
	if s.Version != 0 {
		r.Version = s.Version
	}
	return r, err
}

// Old databases store the version inside the snapshot JSON.
const historyVersion = "CASE WHEN version=0 THEN COALESCE(json_extract(record,'$.version'),0) ELSE version END"
const historyScope = " FROM history WHERE user_id=? AND note_id=?"
const historyOrder = " ORDER BY created DESC,rowid DESC"
const snapshotFields = "SELECT id,created,COALESCE(NULLIF(source,''),'user')," + historyVersion + ",record"

func (h *noteHistory) find(where string, args ...any) (snapshot, error) {
	var s snapshot
	params := append([]any{h.uid, h.id}, args...)
	err := h.tx.QueryRow(snapshotFields+historyScope+where+historyOrder+" LIMIT 1", params...).Scan(&s.ID, &s.CreatedAt, &s.Source, &s.Version, &s.raw)
	return s, err
}

func (h *noteHistory) live() (snapshot, error) {
	s := snapshot{CreatedAt: h.updated, Source: "user", Version: h.version, current: true}
	err := h.tx.QueryRow("SELECT payload FROM records WHERE user_id=? AND id=?", h.uid, h.id).Scan(&s.raw)
	if err != nil {
		return snapshot{}, err
	}
	var version int64
	var id, source string
	err = h.tx.QueryRow("SELECT id,COALESCE(NULLIF(source,''),'user'),"+historyVersion+historyScope+historyOrder+" LIMIT 1", h.uid, h.id).Scan(&id, &source, &version)
	if err == nil && version == s.Version {
		s.ID, s.Source = id, source
	}
	if err == sql.ErrNoRows {
		err = nil
	}
	return s, err
}

type refKind int

const (
	diffRef refKind = iota // either an exact history ID or a version
	versionRef
	historyIDRef
)

func (h *noteHistory) resolve(ref string, kind refKind) (snapshot, error) {
	if kind != historyIDRef && (ref == "" || ref == "current" || ref == "latest") {
		return h.live()
	}
	if kind != versionRef {
		s, err := h.find(" AND id=?", ref)
		if err != sql.ErrNoRows || kind == historyIDRef {
			return s, err
		}
	}
	v, err := strconv.ParseInt(ref, 10, 64)
	if err != nil || v <= 0 {
		if kind == versionRef {
			return snapshot{}, bad("无效的版本号参数")
		}
		return snapshot{}, sql.ErrNoRows
	}
	if v == h.version {
		return h.live()
	}
	return h.find(" AND "+historyVersion+"=?", v)
}

func (h *noteHistory) previous(to snapshot) (snapshot, error) {
	var s snapshot
	var err error
	if to.ID != "" {
		s, err = h.find(" AND (created,rowid)<(SELECT created,rowid FROM history WHERE id=?)", to.ID)
	} else {
		s, err = h.find(" AND "+historyVersion+"!=?", to.Version)
	}
	if err == sql.ErrNoRows {
		return snapshot{Source: "empty"}, nil
	}
	return s, err
}

func (h *noteHistory) missingVersion(label, ref string) error {
	rows, err := h.tx.Query("SELECT "+historyVersion+historyScope+historyOrder, h.uid, h.id)
	if err != nil {
		return err
	}
	defer rows.Close()
	seen := map[int64]bool{h.version: true}
	versions := []string{strconv.FormatInt(h.version, 10)}
	for rows.Next() && len(versions) < 8 {
		var v int64
		if err := rows.Scan(&v); err != nil {
			return err
		}
		if !seen[v] {
			versions = append(versions, strconv.FormatInt(v, 10))
			seen[v] = true
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	return apiError{404, "未找到" + label + "版本 " + ref + "（可用版本：" + strings.Join(versions, ", ") + "）"}
}

func (a *app) agentReadNoteAt(p agentPrincipal, id, version, historyID string) (agentNoteDetail, error) {
	ref, kind := strings.TrimSpace(version), versionRef
	if hid := strings.TrimSpace(historyID); hid != "" {
		ref, kind = hid, historyIDRef
	}
	if kind == versionRef && (ref == "" || ref == "current" || ref == "latest") {
		return a.agentReadNote(p, id)
	}
	h, err := a.openNoteHistory(p, id)
	if err != nil {
		return agentNoteDetail{}, err
	}
	defer h.tx.Rollback()
	chosen, err := h.resolve(ref, kind)
	if err == sql.ErrNoRows {
		err = apiError{404, "未找到指定的历史版本"}
	}
	if err != nil {
		return agentNoteDetail{}, err
	}
	folder := "默认"
	if h.folder != "" {
		err = h.tx.QueryRow("SELECT COALESCE(NULLIF(json_extract(payload,'$.name'),''),'默认') FROM records WHERE user_id=? AND id=? AND kind='folder' AND deleted IS NULL", h.uid, h.folder).Scan(&folder)
		if err != nil && err != sql.ErrNoRows {
			return agentNoteDetail{}, err
		}
	}
	if err = h.tx.Commit(); err != nil {
		return agentNoteDetail{}, err
	}
	r, err := chosen.unpack()
	if err != nil {
		return agentNoteDetail{}, err
	}
	return noteDetail(id, h.folder, folder, r), nil
}

func (a *app) agentListNoteHistory(p agentPrincipal, id string, limit int) (agentNoteHistoryResult, error) {
	if limit <= 0 {
		limit = 20
	}
	limit = min(limit, 100)
	h, err := a.openNoteHistory(p, id)
	if err != nil {
		return agentNoteHistoryResult{}, err
	}
	defer h.tx.Rollback()
	// The scalar count uses the note index. Only the requested page and its
	// predecessor carry record JSON, in the same snapshot as the live header.
	rows, err := h.tx.Query(`SELECT id,created,COALESCE(NULLIF(source,''),'user'),version,record,
 (SELECT count(*) FROM history WHERE user_id=?1 AND note_id=?2)
 FROM history WHERE user_id=?1 AND note_id=?2 ORDER BY created DESC,rowid DESC LIMIT ?3`, h.uid, id, limit+1)
	if err != nil {
		return agentNoteHistoryResult{}, err
	}
	defer rows.Close()
	var page []snapshot
	total := 0
	for rows.Next() {
		var s snapshot
		if err := rows.Scan(&s.ID, &s.CreatedAt, &s.Source, &s.Version, &s.raw, &total); err != nil {
			return agentNoteHistoryResult{}, err
		}
		page = append(page, s)
	}
	if err = rows.Err(); err != nil {
		return agentNoteHistoryResult{}, err
	}
	if err = h.tx.Commit(); err != nil {
		return agentNoteHistoryResult{}, err
	}
	commits := make([]agentNoteCommit, min(limit, len(page)))
	var prevMD, prevTitle string
	for i := len(page) - 1; i >= 0; i-- {
		s := page[i]
		r, err := s.unpack()
		if err != nil {
			return agentNoteHistoryResult{}, err
		}
		md, title := noteMarkdown(r), stringValue(r.Value, "title")
		if i < len(commits) {
			added, removed := diffLineStats(prevMD, md)
			commits[i] = agentNoteCommit{HistoryID: s.ID, Version: r.Version, Source: s.Source, CreatedAt: s.CreatedAt, UpdatedAt: r.UpdatedAt, Title: title, CharCount: utf8.RuneCountInString(md), AddedLines: added, RemovedLines: removed, TitleChanged: title != prevTitle}
		}
		prevMD, prevTitle = md, title
	}
	return agentNoteHistoryResult{NoteID: id, CurrentVersion: h.version, CurrentTitle: h.title, TotalCommits: total, Commits: commits}, nil
}

func (a *app) agentDiffNote(p agentPrincipal, id, fromRef, toRef string, contextLines int) (agentNoteDiffResult, error) {
	h, err := a.openNoteHistory(p, id)
	if err != nil {
		return agentNoteDiffResult{}, err
	}
	defer h.tx.Rollback()
	fromRef, toRef = strings.TrimSpace(fromRef), strings.TrimSpace(toRef)
	toSnap, err := h.resolve(toRef, diffRef)
	if err == sql.ErrNoRows {
		err = h.missingVersion("目标", toRef)
	}
	if err != nil {
		return agentNoteDiffResult{}, err
	}
	var fromSnap snapshot
	switch fromRef {
	case "", "previous":
		fromSnap, err = h.previous(toSnap)
	case "empty", "0":
		fromSnap = snapshot{Source: "empty"}
	default:
		fromSnap, err = h.resolve(fromRef, diffRef)
	}
	if err == sql.ErrNoRows {
		err = h.missingVersion("起始", fromRef)
	}
	if err != nil {
		return agentNoteDiffResult{}, err
	}
	if err = h.tx.Commit(); err != nil {
		return agentNoteDiffResult{}, err
	}
	old, err := fromSnap.unpack()
	if err != nil {
		return agentNoteDiffResult{}, err
	}
	next, err := toSnap.unpack()
	if err != nil {
		return agentNoteDiffResult{}, err
	}
	oldTitle := stringValue(old.Value, "title")
	newTitle := stringValue(next.Value, "title")
	oldMD := noteMarkdown(old)
	newMD := noteMarkdown(next)
	diff := computeUnifiedDiff(oldMD, newMD, contextLines)
	identical := diff.Identical && oldTitle == newTitle

	return agentNoteDiffResult{
		NoteID:        id,
		FromVersion:   fromSnap.Version,
		ToVersion:     toSnap.Version,
		FromHistoryID: fromSnap.ID,
		ToHistoryID:   toSnap.ID,
		FromSource:    fromSnap.Source,
		ToSource:      toSnap.Source,
		FromTime:      fromSnap.CreatedAt,
		ToTime:        toSnap.CreatedAt,
		TitleChanged:  oldTitle != newTitle,
		OldTitle:      oldTitle,
		NewTitle:      newTitle,
		Identical:     identical,
		AddedLines:    diff.AddedLines,
		RemovedLines:  diff.RemovedLines,
		HunkCount:     diff.HunkCount,
		Diff:          diff.Unified,
	}, nil
}
