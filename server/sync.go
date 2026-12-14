package main

import (
	"database/sql"
	"encoding/json"
	"net/http"
)

type mutation struct {
	OpID      string   `json:"opId"`
	Base      int64    `json:"base"`
	PrevOpIDs []string `json:"prevOpIds,omitempty"`
	Record    record   `json:"record"`
}

type receipt struct {
	OpID         string  `json:"opId"`
	Record       record  `json:"record"`
	Conflict     *record `json:"conflict,omitempty"`
	Unchanged    bool    `json:"unchanged,omitempty"`
	ServerMerged bool    `json:"serverMerged,omitempty"`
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

// resolveCausalBase advances the client's stale base across its own prior operations
// whose receipts were lost in transit, stopping if any prior operation was server-merged
// so another device's interleaved edits are never silently overwritten.
func resolveCausalBase(tx *sql.Tx, uid, recordID string, base int64, prevOpIDs []string) (int64, *record) {
	if len(prevOpIDs) > 16 {
		prevOpIDs = prevOpIDs[len(prevOpIDs)-16:]
	}
	effectiveBase := base
	var ancestor *record
	for _, opID := range prevOpIDs {
		if len(opID) < 8 || len(opID) > 100 {
			continue
		}
		var raw string
		if tx.QueryRow("SELECT response FROM receipts WHERE user_id=? AND op_id=?", uid, opID).Scan(&raw) != nil {
			continue
		}
		var prev receipt
		if json.Unmarshal([]byte(raw), &prev) != nil {
			continue
		}
		if prev.Record.ID != recordID || prev.Record.Version <= effectiveBase || boolValue(prev.Record.Value, "purged") || prev.ServerMerged {
			continue
		}
		effectiveBase = prev.Record.Version
		rec := prev.Record
		ancestor = &rec
	}
	return effectiveBase, ancestor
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
	out := []receipt{}
	compactOut := []compactReceipt{}
	sent := map[string]int64{}
	var maxPushedVersion int64
	trackReceipt := func(rr receipt, serverAltered bool) {
		out = append(out, rr)
		sent[rr.Record.ID] = rr.Record.Version
		if rr.Record.Version > maxPushedVersion {
			maxPushedVersion = rr.Record.Version
		}
		if rr.Conflict != nil {
			sent[rr.Conflict.ID] = rr.Conflict.Version
			if rr.Conflict.Version > maxPushedVersion {
				maxPushedVersion = rr.Conflict.Version
			}
		}
		if in.Compact {
			purged := boolValue(rr.Record.Value, "purged")
			cr := compactReceipt{
				ServerMerged: rr.ServerMerged,
				OpID:         rr.OpID,
				ID:           rr.Record.ID,
				Version:      rr.Record.Version,
				UpdatedAt:    rr.Record.UpdatedAt,
				Unchanged:    rr.Unchanged,
				Purged:       purged,
				Conflict:     rr.Conflict,
			}
			if purged || serverAltered {
				rec := rr.Record
				cr.Record = &rec
			}
			compactOut = append(compactOut, cr)
		}
	}
	for _, m := range in.Mutations {
		if len(m.OpID) < 8 || len(m.OpID) > 100 {
			return bad("改动 ID 无效")
		}
		var cached string
		err := tx.QueryRow("SELECT response FROM receipts WHERE user_id=? AND op_id=?", u.ID, m.OpID).Scan(&cached)
		if err == nil {
			var v receipt
			if err := json.Unmarshal([]byte(cached), &v); err != nil {
				return err
			}
			if v.Record.ID != m.Record.ID {
				return bad("改动 ID 已用于其他记录")
			}
			// Older receipts don't say which fields were rewritten. Return the
			// stored body on retries, including merges and folder normalization.
			trackReceipt(v, true)
			continue
		}
		if err != sql.ErrNoRows {
			return err
		}
		origFolder := stringValue(m.Record.Value, "folderId")
		if e = validRecord(tx, u.ID, m.Record); e != nil {
			return e
		}
		serverAltered := stringValue(m.Record.Value, "folderId") != origFolder
		old, oldHash, oe := getRecordWithHash(tx, u.ID, m.Record.ID)
		if oe != nil && oe != sql.ErrNoRows {
			return oe
		}
		if oe == nil && old.Kind != m.Record.Kind {
			return bad("记录类型不可变更")
		}
		v := m.Record
		if oe == nil && v.Kind == "folder" && stringValue(old.Value, "module") != stringValue(v.Value, "module") {
			return bad("文件夹模块不可变更")
		}
		var conflict *record
		unchanged := false
		mergedOK := false
		if oe == nil && boolValue(old.Value, "purged") {
			// Permanent deletion is final for the old ID. A genuinely new offline
			// edit is recoverable under a fresh ID; replaying the old deletion is a no-op.
			if v.DeletedAt == nil {
				copy := v
				copy.ID = randomID()
				copy.Version = 0
				copy.Value = cloneValue(v.Value)
				copy.Value["title"] = stringValue(v.Value, "title") + "（离线恢复副本）"
				copy, e = writeRecord(tx, u.ID, copy)
				if e != nil {
					return e
				}
				conflict = &copy
			}
			v = old
			serverAltered = true
		} else if oe == nil && recordContentHash(v) == oldHash {
			// Content-hash short-circuit: identical payload needs no new version, no conflict copy, and no echo to other devices.
			v = old
			unchanged = true
		} else {
			effectiveBase := m.Base
			var causalAncestor *record
			if oe == nil && old.Version != effectiveBase && len(m.PrevOpIDs) > 0 {
				effectiveBase, causalAncestor = resolveCausalBase(tx, u.ID, v.ID, effectiveBase, m.PrevOpIDs)
			}
			if oe == nil && old.Version != effectiveBase && v.Kind != "folder" {
				if v.Kind == "note" && old.DeletedAt == nil && v.DeletedAt == nil {
					var ancestor record
					var found bool
					if causalAncestor != nil && causalAncestor.Version == effectiveBase && causalAncestor.DeletedAt == nil {
						ancestor = *causalAncestor
						found = true
					} else {
						ancestor, found = findNoteHistorySnapshot(tx, u.ID, v.ID, effectiveBase)
					}
					if found {
						if merged, ok := tryThreeWayMergeNote(ancestor, old, v); ok {
							v = merged
							mergedOK = true
							serverAltered = true
						}
					}
				}
				// Latest committed save wins when auto-merge is not safe; keep displaced server content as a conflict copy.
				if !mergedOK && (old.DeletedAt == nil || v.DeletedAt == nil) {
					copy := old
					copy.ID = randomID()
					copy.DeletedAt = nil
					copy.Value = cloneValue(old.Value)
					copy.Value["title"] = stringValue(old.Value, "title") + "（冲突副本）"
					if !hasIdenticalActiveConflictCopy(tx, u.ID, copy) {
						copy, e = writeRecord(tx, u.ID, copy)
						if e != nil {
							return e
						}
						conflict = &copy
					}
				}
			}
			if v.Kind == "folder" && v.DeletedAt != nil {
				if e = moveFolderMembers(tx, u.ID, v.ID); e != nil {
					return e
				}
			}
			if v.DeletedAt != nil {
				s := now()
				v.DeletedAt = &s
			}
			v, e = writeRecord(tx, u.ID, v)
			if e != nil {
				return e
			}
			if v.Kind == "note" && v.DeletedAt == nil && (oe == sql.ErrNoRows || stringValue(old.Value, "title") != stringValue(v.Value, "title") || !jsonEqual(old.Value["content"], v.Value["content"])) {
				if e = a.recordNoteHistory(tx, u.ID, v, "user"); e != nil {
					return e
				}
			}
		}
		rr := receipt{OpID: m.OpID, Record: v, Conflict: conflict, Unchanged: unchanged, ServerMerged: mergedOK}
		raw, _ := json.Marshal(rr)
		if _, e = tx.Exec("INSERT INTO receipts(user_id,op_id,response,created,record_id,version) VALUES(?,?,?,?,?,?)", u.ID, m.OpID, string(raw), now(), v.ID, v.Version); e != nil {
			return e
		}
		trackReceipt(rr, serverAltered)
	}
	var nextCursor *int64
	var hasOtherChanges *bool
	if in.Cursor != nil {
		hasOther, err := hasUnsentChanges(tx, u.ID, *in.Cursor, sent)
		if err != nil {
			return err
		}
		hasOtherChanges = &hasOther
		if !hasOther {
			nc := *in.Cursor
			if maxPushedVersion > nc {
				nc = maxPushedVersion
			}
			nextCursor = &nc
		}
	}
	if e = tx.Commit(); e != nil {
		return e
	}
	resp := map[string]any{}
	if in.Compact {
		resp["receipts"] = compactOut
	} else {
		resp["receipts"] = out
	}
	if nextCursor != nil {
		resp["nextCursor"] = *nextCursor
	}
	if hasOtherChanges != nil {
		resp["hasOtherChanges"] = *hasOtherChanges
	}
	output(w, 200, resp)
	return nil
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
