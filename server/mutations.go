package main

import (
	"database/sql"
	"encoding/json"
)

// applyMutation is called inside the push transaction. Replaying an operation
// must not repeat writes, generate new conflict copies, or omit transformed data.
func (a *app) applyMutation(tx *sql.Tx, uid string, m mutation) (receipt, error) {
	if len(m.OpID) < 8 || len(m.OpID) > 100 {
		return receipt{}, bad("改动 ID 无效")
	}
	var cached string
	err := tx.QueryRow("SELECT response FROM receipts WHERE user_id=? AND op_id=?", uid, m.OpID).Scan(&cached)
	if err == nil {
		var rr receipt
		if err := json.Unmarshal([]byte(cached), &rr); err != nil {
			return receipt{}, err
		}
		if rr.Record.ID != m.Record.ID {
			return receipt{}, bad("改动 ID 已用于其他记录")
		}
		// Older receipts don't say which fields were rewritten.
		rr.includeRecord = true
		return rr, nil
	}
	if err != sql.ErrNoRows {
		return receipt{}, err
	}

	rr, err := a.writeMutation(tx, uid, m)
	if err != nil {
		return receipt{}, err
	}
	raw, err := json.Marshal(rr)
	if err != nil {
		return receipt{}, err
	}
	_, err = tx.Exec("INSERT INTO receipts(user_id,op_id,response,created,record_id,version) VALUES(?,?,?,?,?,?)",
		uid, m.OpID, string(raw), now(), rr.Record.ID, rr.Record.Version)
	return rr, err
}

func (a *app) writeMutation(tx *sql.Tx, uid string, m mutation) (receipt, error) {
	v := m.Record
	origFolder := stringValue(v.Value, "folderId")
	if err := validRecord(tx, uid, v); err != nil {
		return receipt{}, err
	}
	rr := receipt{OpID: m.OpID, includeRecord: stringValue(v.Value, "folderId") != origFolder}
	old, oldHash, err := getRecordWithHash(tx, uid, v.ID)
	if err != nil && err != sql.ErrNoRows {
		return receipt{}, err
	}
	exists := err == nil
	if exists {
		if old.Kind != v.Kind {
			return receipt{}, bad("记录类型不可变更")
		}
		if v.Kind == "folder" && stringValue(old.Value, "module") != stringValue(v.Value, "module") {
			return receipt{}, bad("文件夹模块不可变更")
		}
		if boolValue(old.Value, "purged") {
			rr.Record = old
			// A tombstone stays permanent, but new offline work is recoverable.
			if v.DeletedAt == nil {
				rr.Conflict, err = writeRecordCopy(tx, uid, v, offlineRecovery)
			}
			return rr, err
		}
		if recordContentHash(v) == oldHash {
			rr.Record, rr.Unchanged = old, true
			return rr, nil
		}
		if v.Kind != "folder" && old.Version != m.Base {
			v, rr.ServerMerged, rr.Conflict, err = resolveDivergence(tx, uid, old, m)
			if err != nil {
				return receipt{}, err
			}
		}
	}

	if v.DeletedAt != nil {
		if v.Kind == "folder" {
			if err := moveFolderMembers(tx, uid, v.ID); err != nil {
				return receipt{}, err
			}
		}
		deleted := now()
		v.DeletedAt = &deleted
	}
	rr.Record, err = writeRecord(tx, uid, v)
	if err != nil {
		return receipt{}, err
	}
	if v.Kind == "note" && v.DeletedAt == nil && (!exists ||
		stringValue(old.Value, "title") != stringValue(v.Value, "title") ||
		!jsonEqual(old.Value["content"], v.Value["content"])) {
		err = a.recordNoteHistory(tx, uid, rr.Record, "user")
	}
	return rr, err
}

type copyReason int

const (
	concurrentEdit copyReason = iota
	offlineRecovery
)

func writeRecordCopy(tx *sql.Tx, uid string, original record, reason copyReason) (*record, error) {
	copy := original
	copy.ID, copy.Version, copy.DeletedAt = randomID(), 0, nil
	copy.Value = cloneValue(original.Value)
	title := stringValue(original.Value, "title")
	if reason == offlineRecovery {
		copy.Value["title"] = title + "（离线恢复副本）"
	} else {
		copy.Value["title"] = title + "（冲突副本）"
		if hasIdenticalActiveConflictCopy(tx, uid, copy) {
			return nil, nil
		}
	}
	saved, err := writeRecord(tx, uid, copy)
	return &saved, err
}

// Resolve retries of our own writes first, then merge disjoint edits. On a
// genuine overlap keep the displaced server document under a separate ID.
func resolveDivergence(tx *sql.Tx, uid string, old record, m mutation) (record, bool, *record, error) {
	v := m.Record
	base, ancestor := resolveCausalBase(tx, uid, v.ID, m.Base, m.PrevOpIDs)
	if old.Version == base || (old.DeletedAt != nil && v.DeletedAt != nil) {
		return v, false, nil, nil
	}
	if v.Kind == "note" && old.DeletedAt == nil && v.DeletedAt == nil {
		if ancestor == nil || ancestor.DeletedAt != nil {
			if snapshot, ok := findNoteHistorySnapshot(tx, uid, v.ID, base); ok {
				ancestor = &snapshot
			}
		}
		if ancestor != nil {
			if merged, ok := tryThreeWayMergeNote(*ancestor, old, v); ok {
				return merged, true, nil, nil
			}
		}
	}
	displaced, err := writeRecordCopy(tx, uid, old, concurrentEdit)
	return v, false, displaced, err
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
