package main

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"
)

func (a *app) recordNoteHistory(tx *sql.Tx, uid string, v record, source string) error {
	if source == "" {
		source = "user"
	}
	// Preserve actor boundaries (user vs agent) and all agent writes as distinct commits,
	// while coalescing rapid consecutive user sync edits inside a 5-minute window after the initial snapshot.
	var hid, created, prevSource string
	he := tx.QueryRow(
		"SELECT id,created,COALESCE(NULLIF(source,''),'user') FROM history WHERE user_id=? AND note_id=? ORDER BY created DESC, rowid DESC LIMIT 1",
		uid, v.ID,
	).Scan(&hid, &created, &prevSource)
	raw, _ := json.Marshal(v)
	stamp := now()
	ct, _ := time.Parse(time.RFC3339Nano, created)
	var count int
	_ = tx.QueryRow("SELECT count(*) FROM history WHERE user_id=? AND note_id=?", uid, v.ID).Scan(&count)
	var e error
	if source == "user" && he == nil && prevSource == "user" && time.Since(ct) < 5*time.Minute && count > 1 {
		_, e = tx.Exec("UPDATE history SET record=?, version=? WHERE id=?", string(raw), v.Version, hid)
	} else {
		_, e = tx.Exec(
			"INSERT INTO history(id,user_id,note_id,created,record,source,version) VALUES(?,?,?,?,?,?,?)",
			randomID(), uid, v.ID, stamp, string(raw), source, v.Version,
		)
	}
	if e != nil {
		return e
	}
	_, e = tx.Exec(
		"DELETE FROM history WHERE user_id=? AND note_id=? AND id NOT IN (SELECT id FROM history WHERE user_id=? AND note_id=? ORDER BY created DESC, rowid DESC LIMIT 100)",
		uid, v.ID, uid, v.ID,
	)
	return e
}

func (a *app) history(w http.ResponseWriter, r *http.Request, u user) error {
	rows, e := a.db.Query(
		"SELECT id,created,record,COALESCE(NULLIF(source,''),'user'),version FROM history WHERE user_id=? AND note_id=? ORDER BY created DESC, rowid DESC",
		u.ID, r.PathValue("id"),
	)
	if e != nil {
		return e
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var id, created, raw, source string
		var version int64
		if err := rows.Scan(&id, &created, &raw, &source, &version); err != nil {
			return err
		}
		var v record
		_ = json.Unmarshal([]byte(raw), &v)
		if version == 0 {
			version = v.Version
		}
		out = append(out, map[string]any{
			"id":        id,
			"createdAt": created,
			"source":    source,
			"version":   version,
			"record":    v,
		})
	}
	output(w, 200, out)
	return rows.Err()
}

func (a *app) search(w http.ResponseWriter, r *http.Request, u user) error {
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	if !utf8.ValidString(q) || strings.ContainsRune(q, 0) {
		return bad("搜索关键词包含无效字符")
	}
	if q == "" {
		output(w, 200, []record{})
		return nil
	}
	if len(q) > 500 {
		return bad("关键词过长")
	}
	var rows *sql.Rows
	var e error
	if len([]rune(q)) >= 3 {
		term := "\"" + strings.ReplaceAll(q, "\"", "\"\"") + "\""
		rows, e = a.db.Query(`SELECT r.id,r.kind,r.version,r.updated,r.deleted,r.payload FROM records r JOIN search s ON s.record_id=r.id AND s.user_id=r.user_id WHERE search MATCH ? AND r.user_id=? AND r.deleted IS NULL LIMIT 100`, term, u.ID)
	} else {
		like := "%" + strings.NewReplacer("\\", "\\\\", "%", "\\%", "_", "\\_").Replace(q) + "%"
		rows, e = a.db.Query(`SELECT id,kind,version,updated,deleted,payload FROM records WHERE user_id=? AND deleted IS NULL AND kind!='folder' AND (json_extract(payload,'$.title') LIKE ? ESCAPE '\' OR json_extract(payload,'$.plainText') LIKE ? ESCAPE '\' OR json_extract(payload,'$.note') LIKE ? ESCAPE '\') LIMIT 100`, u.ID, like, like, like)
	}
	if e != nil {
		return e
	}
	defer rows.Close()
	out := []record{}
	for rows.Next() {
		v, e := scanRecord(rows)
		if e != nil {
			return e
		}
		out = append(out, v)
	}
	output(w, 200, out)
	return rows.Err()
}
