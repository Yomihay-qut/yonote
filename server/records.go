package main

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"strings"
)

type record struct {
	ID        string         `json:"id"`
	Kind      string         `json:"kind"`
	Version   int64          `json:"version"`
	UpdatedAt string         `json:"updatedAt"`
	DeletedAt *string        `json:"deletedAt"`
	Value     map[string]any `json:"value"`
}

func stringValue(v map[string]any, k string) string { s, _ := v[k].(string); return s }
func boolValue(v map[string]any, k string) bool     { s, _ := v[k].(bool); return s }

func scanRecord(row interface{ Scan(...any) error }) (record, error) {
	var v record
	var payload string
	var deleted sql.NullString
	e := row.Scan(&v.ID, &v.Kind, &v.Version, &v.UpdatedAt, &deleted, &payload)
	if deleted.Valid {
		v.DeletedAt = &deleted.String
	}
	if e == nil {
		e = json.Unmarshal([]byte(payload), &v.Value)
	}
	return v, e
}

func recordContentHash(v record) string {
	b, _ := json.Marshal(struct {
		Kind    string         `json:"kind"`
		Deleted bool           `json:"deleted"`
		Value   map[string]any `json:"value"`
	}{
		Kind:    v.Kind,
		Deleted: v.DeletedAt != nil,
		Value:   v.Value,
	})
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func nextSeq(tx *sql.Tx) (int64, error) {
	if _, e := tx.Exec("UPDATE sync_seq SET seq=seq+1 WHERE id=1"); e != nil {
		return 0, e
	}
	var seq int64
	e := tx.QueryRow("SELECT seq FROM sync_seq WHERE id=1").Scan(&seq)
	return seq, e
}

func getRecord(tx *sql.Tx, uid, id string) (record, error) {
	return scanRecord(tx.QueryRow("SELECT id,kind,version,updated,deleted,payload FROM records WHERE user_id=? AND id=?", uid, id))
}

func getRecordWithHash(tx *sql.Tx, uid, id string) (record, string, error) {
	var v record
	var payload, hash string
	var deleted sql.NullString
	e := tx.QueryRow("SELECT id,kind,version,updated,deleted,payload,content_hash FROM records WHERE user_id=? AND id=?", uid, id).Scan(&v.ID, &v.Kind, &v.Version, &v.UpdatedAt, &deleted, &payload, &hash)
	if deleted.Valid {
		v.DeletedAt = &deleted.String
	}
	if e == nil {
		e = json.Unmarshal([]byte(payload), &v.Value)
		if e == nil && hash == "" {
			hash = recordContentHash(v)
		}
	}
	return v, hash, e
}

func writeRecord(tx *sql.Tx, uid string, v record) (record, error) {
	seq, e := nextSeq(tx)
	if e != nil {
		return v, e
	}
	v.Version = seq
	v.UpdatedAt = now()
	hash := recordContentHash(v)
	payload, e := json.Marshal(v.Value)
	if e != nil {
		return v, e
	}
	_, e = tx.Exec(`INSERT INTO records(id,user_id,kind,version,updated,deleted,payload,content_hash) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(user_id,id) DO UPDATE SET kind=excluded.kind,version=excluded.version,updated=excluded.updated,deleted=excluded.deleted,payload=excluded.payload,content_hash=excluded.content_hash`, v.ID, uid, v.Kind, v.Version, v.UpdatedAt, v.DeletedAt, string(payload), hash)
	if e != nil {
		return v, e
	}
	if _, e = tx.Exec("DELETE FROM search WHERE user_id=? AND record_id=?", uid, v.ID); e != nil {
		return v, e
	}
	if v.DeletedAt == nil && v.Kind != "folder" {
		_, e = tx.Exec("INSERT INTO search(user_id,record_id,title,body) VALUES(?,?,?,?)", uid, v.ID, stringValue(v.Value, "title"), stringValue(v.Value, "plainText")+" "+stringValue(v.Value, "note"))
	}
	return v, e
}

func validRecord(tx *sql.Tx, uid string, v record) error {
	if len(v.ID) < 8 || len(v.ID) > 80 {
		return bad("记录 ID 无效")
	}
	if v.Kind != "note" && v.Kind != "todo" && v.Kind != "folder" {
		return bad("记录类型无效")
	}
	if v.Value == nil {
		return bad("内容为空")
	}
	if boolValue(v.Value, "purged") {
		return bad("彻底删除状态由服务器维护")
	}
	if len([]rune(stringValue(v.Value, "title"))) > 500 {
		return bad("标题最多 500 字")
	}
	if v.Kind == "folder" {
		if strings.TrimSpace(stringValue(v.Value, "name")) == "" {
			return bad("请填写文件夹名称")
		}
		m := stringValue(v.Value, "module")
		if m != "note" && m != "todo" {
			return bad("文件夹模块无效")
		}
	} else if folder := stringValue(v.Value, "folderId"); folder != "" {
		f, e := getRecord(tx, uid, folder)
		if e != nil || f.Kind != "folder" || stringValue(f.Value, "module") != v.Kind {
			return bad("文件夹不存在或属于其他模块，请先同步文件夹")
		}
		// A phone may upload an edit after another device deleted its folder.
		// Keep that edit in the default folder instead of blocking its durable queue.
		if f.DeletedAt != nil {
			v.Value["folderId"] = ""
		}
	}
	return nil
}

func cloneValue(v map[string]any) map[string]any {
	b, _ := json.Marshal(v)
	var out map[string]any
	json.Unmarshal(b, &out)
	return out
}

func moveFolderMembers(tx *sql.Tx, uid, folderID string) error {
	rows, e := tx.Query("SELECT id,kind,version,updated,deleted,payload FROM records WHERE user_id=? AND kind!='folder' AND json_extract(payload,'$.folderId')=?", uid, folderID)
	if e != nil {
		return e
	}
	var members []record
	for rows.Next() {
		v, e := scanRecord(rows)
		if e != nil {
			rows.Close()
			return e
		}
		members = append(members, v)
	}
	e = rows.Err()
	rows.Close()
	if e != nil {
		return e
	}
	for _, v := range members {
		v.Value["folderId"] = ""
		if _, e = writeRecord(tx, uid, v); e != nil {
			return e
		}
	}
	return nil
}

func jsonEqual(a, b any) bool {
	aa, _ := json.Marshal(a)
	bb, _ := json.Marshal(b)
	return string(aa) == string(bb)
}
