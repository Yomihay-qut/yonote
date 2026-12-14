package main

import (
	"database/sql"
	"mime"
	"os"
	"path/filepath"

	_ "modernc.org/sqlite"
)

func openApp(dir, web, origin string) (*app, error) {
	_ = mime.AddExtensionType(".webmanifest", "application/manifest+json")
	if e := os.MkdirAll(filepath.Join(dir, "blobs"), 0700); e != nil {
		return nil, e
	}
	db, e := sql.Open("sqlite", filepath.Join(dir, "yonote.db"))
	if e != nil {
		return nil, e
	}
	db.SetMaxOpenConns(1)
	a := &app{
		db:        db,
		dir:       dir,
		web:       web,
		origin:    origin,
		attempts:  map[string]attempt{},
		loginSem:  make(chan struct{}, 4),
		agentHits: map[string]attempt{},
	}
	_, e = db.Exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
 CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,username TEXT UNIQUE NOT NULL,pass TEXT NOT NULL,admin INTEGER NOT NULL DEFAULT 0,quota INTEGER NOT NULL DEFAULT 2147483648,disabled INTEGER NOT NULL DEFAULT 0);
 CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),name TEXT NOT NULL,token TEXT UNIQUE NOT NULL,last_seen TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS api_keys(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),name TEXT NOT NULL,prefix TEXT NOT NULL,key_hash TEXT UNIQUE NOT NULL,scopes TEXT NOT NULL,folder_ids TEXT NOT NULL,created_at TEXT NOT NULL,last_used_at TEXT);
 CREATE INDEX IF NOT EXISTS api_keys_user ON api_keys(user_id);
 CREATE TABLE IF NOT EXISTS records(id TEXT NOT NULL,user_id TEXT NOT NULL REFERENCES users(id),kind TEXT NOT NULL,version INTEGER NOT NULL,updated TEXT NOT NULL,deleted TEXT,payload TEXT NOT NULL,content_hash TEXT NOT NULL DEFAULT '',PRIMARY KEY(user_id,id));
 CREATE INDEX IF NOT EXISTS records_user_version ON records(user_id,version);
 CREATE TABLE IF NOT EXISTS sync_seq(id INTEGER PRIMARY KEY CHECK(id=1),seq INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS changes(seq INTEGER PRIMARY KEY AUTOINCREMENT,user_id TEXT NOT NULL,record TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS changes_user_seq ON changes(user_id,seq);
 CREATE TABLE IF NOT EXISTS receipts(user_id TEXT NOT NULL,op_id TEXT NOT NULL,response TEXT NOT NULL,created TEXT NOT NULL DEFAULT '',record_id TEXT NOT NULL DEFAULT '',version INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(user_id,op_id));
 CREATE TABLE IF NOT EXISTS history(id TEXT PRIMARY KEY,user_id TEXT NOT NULL,note_id TEXT NOT NULL,created TEXT NOT NULL,record TEXT NOT NULL,source TEXT NOT NULL DEFAULT 'user',version INTEGER NOT NULL DEFAULT 0);
 CREATE INDEX IF NOT EXISTS history_note ON history(user_id,note_id,created);
 CREATE TABLE IF NOT EXISTS blobs(user_id TEXT NOT NULL,hash TEXT NOT NULL,size INTEGER NOT NULL,mime TEXT NOT NULL,PRIMARY KEY(user_id,hash));
 CREATE TABLE IF NOT EXISTS attachments(id TEXT PRIMARY KEY,user_id TEXT NOT NULL,note_id TEXT NOT NULL,hash TEXT NOT NULL,filename TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS attachments_note ON attachments(user_id,note_id);
 CREATE TABLE IF NOT EXISTS shares(token TEXT PRIMARY KEY,user_id TEXT NOT NULL,note_id TEXT NOT NULL,created TEXT NOT NULL);
 CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(user_id UNINDEXED,record_id UNINDEXED,title,body,tokenize='trigram');`)
	if e != nil {
		db.Close()
		return nil, e
	}
	if e = migrateSyncSchema(db); e != nil {
		db.Close()
		return nil, e
	}
	return a, nil
}

func ensureColumn(db *sql.DB, table, column, ddl string) error {
	rows, e := db.Query("PRAGMA table_info(" + table + ")")
	if e != nil {
		return e
	}
	defer rows.Close()
	for rows.Next() {
		var cid int
		var name, typ string
		var notnull, pk int
		var dflt any
		if e = rows.Scan(&cid, &name, &typ, &notnull, &dflt, &pk); e != nil {
			return e
		}
		if name == column {
			return nil
		}
	}
	if e = rows.Err(); e != nil {
		return e
	}
	_, e = db.Exec("ALTER TABLE " + table + " ADD COLUMN " + column + " " + ddl)
	return e
}

func migrateSyncSchema(db *sql.DB) error {
	if e := ensureColumn(db, "records", "content_hash", "TEXT NOT NULL DEFAULT ''"); e != nil {
		return e
	}
	if e := ensureColumn(db, "receipts", "created", "TEXT NOT NULL DEFAULT ''"); e != nil {
		return e
	}
	if e := ensureColumn(db, "receipts", "record_id", "TEXT NOT NULL DEFAULT ''"); e != nil {
		return e
	}
	if e := ensureColumn(db, "receipts", "version", "INTEGER NOT NULL DEFAULT 0"); e != nil {
		return e
	}
	if _, e := db.Exec("CREATE INDEX IF NOT EXISTS receipts_record_version ON receipts(user_id,record_id,version)"); e != nil {
		return e
	}
	if _, e := db.Exec(`UPDATE receipts
		SET record_id = COALESCE(json_extract(response,'$.record.id'),''),
		    version = COALESCE(json_extract(response,'$.record.version'),0)
		WHERE record_id = '' AND response != ''`); e != nil {
		return e
	}
	if e := ensureColumn(db, "history", "source", "TEXT NOT NULL DEFAULT 'user'"); e != nil {
		return e
	}
	if e := ensureColumn(db, "history", "version", "INTEGER NOT NULL DEFAULT 0"); e != nil {
		return e
	}
	// Preserve monotonic cursor continuity across existing deployments by inheriting the highest historical seq/version.
	if _, e := db.Exec(`INSERT OR IGNORE INTO sync_seq(id,seq) VALUES(1, max(
		COALESCE((SELECT max(seq) FROM changes), 0),
		COALESCE((SELECT max(version) FROM records), 0)
	))`); e != nil {
		return e
	}
	// Reclaim legacy append-only pull log now that /api/changes serves directly from records(user_id, version).
	if _, e := db.Exec("DELETE FROM changes"); e != nil {
		return e
	}
	return nil
}
