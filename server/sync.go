package main

import (
	"database/sql"
	"net/http"
)

type mutation struct {
	OpID      string   `json:"opId"`
	Base      int64    `json:"base"`
	PrevOpIDs []string `json:"prevOpIds,omitempty"`
	Record    record   `json:"record"`
}

type receipt struct {
	OpID          string  `json:"opId"`
	Record        record  `json:"record"`
	Conflict      *record `json:"conflict,omitempty"`
	Unchanged     bool    `json:"unchanged,omitempty"`
	ServerMerged  bool    `json:"serverMerged,omitempty"`
	includeRecord bool    // transport hint, never persisted in the receipt
}

type compactReceipt struct {
	ServerMerged bool    `json:"serverMerged,omitempty"`
	OpID         string  `json:"opId"`
	ID           string  `json:"id"`
	Version      int64   `json:"version"`
	UpdatedAt    string  `json:"updatedAt"`
	Unchanged    bool    `json:"unchanged,omitempty"`
	Purged       bool    `json:"purged,omitempty"`
	Record       *record `json:"record,omitempty"`
	Conflict     *record `json:"conflict,omitempty"`
}

// A replay can acknowledge an older version of a note that another device has
// since edited. Only skip the pull if every change is covered by a receipt.
func hasUnsentChanges(tx *sql.Tx, uid string, cursor int64, sent map[string]int64) (bool, error) {
	rows, err := tx.Query("SELECT id,version FROM records WHERE user_id=? AND version>? LIMIT ?", uid, cursor, len(sent)+1)
	if err != nil {
		return false, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var version int64
		if err := rows.Scan(&id, &version); err != nil {
			return false, err
		}
		if sent[id] != version {
			return true, nil
		}
	}
	return false, rows.Err()
}

// Mutations, receipts, conflict copies, history, search index and change cursors commit atomically.
func (a *app) push(w http.ResponseWriter, r *http.Request, u user) error {
	var in struct {
		Mutations []mutation `json:"mutations"`
		Cursor    *int64     `json:"cursor,omitempty"`
		Compact   bool       `json:"compact,omitempty"`
	}
	if e := decode(w, r, &in); e != nil {
		return e
	}
	if len(in.Mutations) > 100 {
		return bad("每批最多 100 条改动")
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	tx, e := a.db.Begin()
	if e != nil {
		return e
	}
	defer tx.Rollback()
	out := make([]receipt, 0, len(in.Mutations))
	sent := make(map[string]int64)
	for _, m := range in.Mutations {
		rr, err := a.applyMutation(tx, u.ID, m)
		if err != nil {
			return err
		}
		out = append(out, rr)
		sent[rr.Record.ID] = rr.Record.Version
		if rr.Conflict != nil {
			sent[rr.Conflict.ID] = rr.Conflict.Version
		}
	}
	resp := map[string]any{}
	if in.Cursor != nil {
		other, err := hasUnsentChanges(tx, u.ID, *in.Cursor, sent)
		if err != nil {
			return err
		}
		resp["hasOtherChanges"] = other
		if !other {
			cursor := *in.Cursor
			for _, version := range sent {
				cursor = max(cursor, version)
			}
			resp["nextCursor"] = cursor
		}
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	if in.Compact {
		compact := make([]compactReceipt, len(out))
		for i, rr := range out {
			compact[i] = rr.compact()
		}
		resp["receipts"] = compact
	} else {
		resp["receipts"] = out
	}
	output(w, 200, resp)
	return nil
}

func (rr receipt) compact() compactReceipt {
	cr := compactReceipt{
		OpID: rr.OpID, ID: rr.Record.ID, Version: rr.Record.Version,
		UpdatedAt: rr.Record.UpdatedAt, ServerMerged: rr.ServerMerged,
		Unchanged: rr.Unchanged, Purged: boolValue(rr.Record.Value, "purged"),
		Conflict: rr.Conflict,
	}
	if rr.includeRecord || rr.ServerMerged || cr.Purged {
		cr.Record = &rr.Record
	}
	return cr
}

func (a *app) pull(w http.ResponseWriter, r *http.Request, u user) error {
	cursor := intQuery(r, "cursor")
	rows, e := a.db.Query("SELECT id,kind,version,updated,deleted,payload FROM records WHERE user_id=? AND version>? ORDER BY version ASC LIMIT 500", u.ID, cursor)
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
		cursor = v.Version
		out = append(out, v)
	}
	if e = rows.Err(); e != nil {
		return e
	}
	output(w, 200, map[string]any{"records": out, "cursor": cursor, "more": len(out) == 500})
	return nil
}
