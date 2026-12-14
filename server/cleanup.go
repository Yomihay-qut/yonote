package main

import (
	"encoding/json"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

func (a *app) purge(w http.ResponseWriter, r *http.Request, u user) error {
	if err := a.purgeRecord(u.ID, r.PathValue("id")); err != nil {
		return err
	}
	output(w, 200, map[string]bool{"ok": true})
	return nil
}

func (a *app) purgeRecord(uid, id string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	tx, e := a.db.Begin()
	if e != nil {
		return e
	}
	defer tx.Rollback()
	v, e := getRecord(tx, uid, id)
	if e != nil {
		return apiError{404, "记录不存在"}
	}
	if v.DeletedAt == nil {
		return bad("请先移入最近删除")
	}
	// Durable minimal tombstone prevents offline clients from replaying purged content as a normal update.
	v.Value = map[string]any{"purged": true}
	if v.Kind == "folder" {
		return bad("文件夹通过同步删除")
	}
	v, e = writeRecord(tx, uid, v)
	if e != nil {
		return e
	}
	for _, q := range []string{"DELETE FROM history WHERE user_id=? AND note_id=?", "DELETE FROM shares WHERE user_id=? AND note_id=?"} {
		if _, e = tx.Exec(q, uid, v.ID); e != nil {
			return e
		}
	}
	if e = retireNoteAttachments(tx, uid, v.ID); e != nil {
		return e
	}
	// Retain operation IDs with sanitized tombstone responses. Deleting the
	// receipt would turn a network retry of the original create into a new edit.
	rawTombstone, e := json.Marshal(v)
	if e != nil {
		return e
	}
	if _, e = tx.Exec("UPDATE receipts SET response=json_set(response,'$.record',json(?)) WHERE user_id=? AND json_extract(response,'$.record.id')=?", string(rawTombstone), uid, v.ID); e != nil {
		return e
	}
	if _, e = tx.Exec("UPDATE receipts SET response=json_remove(response,'$.conflict') WHERE user_id=? AND json_extract(response,'$.conflict.id')=?", uid, v.ID); e != nil {
		return e
	}
	if e = tx.Commit(); e != nil {
		return e
	}
	a.gcBlobs(uid)
	return nil
}

func (a *app) gcBlobs(uid string) {
	rows, e := a.db.Query("SELECT hash FROM blobs b WHERE user_id=? AND NOT EXISTS(SELECT 1 FROM attachments t WHERE t.user_id=b.user_id AND t.hash=b.hash)", uid)
	if e != nil {
		return
	}
	var hashes []string
	for rows.Next() {
		var h string
		rows.Scan(&h)
		hashes = append(hashes, h)
	}
	rows.Close()
	for _, h := range hashes {
		if _, e = a.db.Exec("DELETE FROM blobs WHERE user_id=? AND hash=?", uid, h); e == nil {
			os.Remove(filepath.Join(a.dir, "blobs", uid, h))
		}
	}
}

func (a *app) cleanup() {
	rows, e := a.db.Query("SELECT user_id,id FROM records WHERE deleted IS NOT NULL AND deleted<? AND kind!='folder' AND COALESCE(json_extract(payload,'$.purged'),0)=0", time.Now().UTC().Add(-30*24*time.Hour).Format(time.RFC3339Nano))
	if e != nil {
		return
	}
	type target struct{ u, id string }
	var targets []target
	for rows.Next() {
		var t target
		rows.Scan(&t.u, &t.id)
		targets = append(targets, t)
	}
	rows.Close()
	for _, t := range targets {
		if e = a.purgeRecord(t.u, t.id); e != nil {
			log.Printf("trash cleanup: %v", e)
		}
	}
	// Prune old idempotency receipts (14 days) so SQLite does not grow unbounded.
	_, _ = a.db.Exec("DELETE FROM receipts WHERE created!='' AND created<?", time.Now().UTC().Add(-14*24*time.Hour).Format(time.RFC3339Nano))
}
