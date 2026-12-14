package main

import (
	"database/sql"
	"encoding/json"
	"slices"
	"strings"

	"github.com/aymanbagabas/go-udiff/lcs"
)

func findNoteHistorySnapshot(tx *sql.Tx, uid, noteID string, version int64) (record, bool) {
	if version <= 0 {
		return record{}, false
	}
	var raw string
	err := tx.QueryRow(
		`SELECT record FROM history
		 WHERE user_id=? AND note_id=?
		   AND (version=? OR (version=0 AND COALESCE(json_extract(record,'$.version'),0)=?))
		 ORDER BY created DESC, rowid DESC LIMIT 1`,
		uid, noteID, version, version,
	).Scan(&raw)
	if err != nil {
		err = tx.QueryRow(
			`SELECT COALESCE(json_extract(response, '$.record'), '') FROM receipts
			 WHERE user_id=? AND record_id=? AND version=?
			 ORDER BY created DESC, rowid DESC LIMIT 1`,
			uid, noteID, version,
		).Scan(&raw)
		if err != nil || raw == "" {
			return record{}, false
		}
		var rec record
		if json.Unmarshal([]byte(raw), &rec) != nil || rec.ID != noteID || rec.Value == nil || boolValue(rec.Value, "purged") {
			return record{}, false
		}
		return rec, true
	}
	if err != nil {
		return record{}, false
	}
	var rec record
	if json.Unmarshal([]byte(raw), &rec) != nil || rec.Value == nil {
		return record{}, false
	}
	return rec, true
}

func extractDocBlocks(v record) ([]any, []string, bool) {
	doc, ok := v.Value["content"].(map[string]any)
	if !ok || doc["type"] != "doc" {
		return nil, nil, false
	}
	blocks, ok := doc["content"].([]any)
	if !ok {
		return nil, nil, false
	}
	// If plainText was modified out-of-band without matching doc content, decline auto-merge.
	if pt, hasPT := v.Value["plainText"].(string); hasPT {
		if strings.TrimSpace(pt) != strings.TrimSpace(docPlainText(doc)) {
			return nil, nil, false
		}
	}
	keys := make([]string, len(blocks))
	for i, blk := range blocks {
		b, err := json.Marshal(blk)
		if err != nil {
			return nil, nil, false
		}
		keys[i] = string(b)
	}
	return blocks, keys, true
}

func mergeScalar(base, serverVal, clientVal any) (any, bool) {
	if jsonEqual(serverVal, clientVal) {
		return clientVal, true
	}
	if jsonEqual(base, serverVal) {
		return clientVal, true
	}
	if jsonEqual(base, clientVal) {
		return serverVal, true
	}
	return nil, false
}

func editsOverlap(a, b lcs.Diff) bool {
	aEmpty := a.Start == a.End
	bEmpty := b.Start == b.End
	if aEmpty && bEmpty {
		return a.Start == b.Start
	}
	if aEmpty {
		return b.Start <= a.Start && a.Start <= b.End
	}
	if bEmpty {
		return a.Start <= b.Start && b.Start <= a.End
	}
	return a.Start < b.End && b.Start < a.End
}

// tryThreeWayMergeNote merges non-overlapping top-level ProseMirror blocks and scalar metadata
// while preserving all rich-text marks/attrs/attachments. Any overlapping edit conservatively
// returns (_, false) so the caller falls back to creating a conflict copy with zero data loss.
func tryThreeWayMergeNote(base, serverRec, clientRec record) (record, bool) {
	if base.Kind != "note" || serverRec.Kind != "note" || clientRec.Kind != "note" {
		return record{}, false
	}
	if base.DeletedAt != nil || serverRec.DeletedAt != nil || clientRec.DeletedAt != nil {
		return record{}, false
	}
	if boolValue(base.Value, "purged") || boolValue(serverRec.Value, "purged") || boolValue(clientRec.Value, "purged") {
		return record{}, false
	}

	baseBlocks, baseKeys, ok1 := extractDocBlocks(base)
	serverBlocks, serverKeys, ok2 := extractDocBlocks(serverRec)
	clientBlocks, clientKeys, ok3 := extractDocBlocks(clientRec)
	if !ok1 || !ok2 || !ok3 {
		return record{}, false
	}

	mergedValue := cloneValue(clientRec.Value)
	for _, field := range []string{"title", "folderId", "pinned", "starred", "paper"} {
		val, ok := mergeScalar(base.Value[field], serverRec.Value[field], clientRec.Value[field])
		if !ok {
			return record{}, false
		}
		if val == nil {
			delete(mergedValue, field)
		} else {
			mergedValue[field] = val
		}
	}

	sEdits := lcs.DiffLines(baseKeys, serverKeys)
	cEdits := lcs.DiffLines(baseKeys, clientKeys)

	var mergedBlocks []any
	pos := 0
	si, ci := 0, 0
	for si < len(sEdits) || ci < len(cEdits) {
		if si < len(sEdits) && ci < len(cEdits) && editsOverlap(sEdits[si], cEdits[ci]) {
			se, ce := sEdits[si], cEdits[ci]
			if se.Start == ce.Start && se.End == ce.End &&
				slices.Equal(serverKeys[se.ReplStart:se.ReplEnd], clientKeys[ce.ReplStart:ce.ReplEnd]) {
				mergedBlocks = append(mergedBlocks, baseBlocks[pos:se.Start]...)
				mergedBlocks = append(mergedBlocks, serverBlocks[se.ReplStart:se.ReplEnd]...)
				pos = se.End
				si++
				ci++
				continue
			}
			return record{}, false
		}

		useServer := ci >= len(cEdits) || (si < len(sEdits) &&
			(sEdits[si].Start < cEdits[ci].Start ||
				(sEdits[si].Start == cEdits[ci].Start && sEdits[si].End <= cEdits[ci].End)))
		if useServer {
			se := sEdits[si]
			if se.Start < pos {
				return record{}, false
			}
			mergedBlocks = append(mergedBlocks, baseBlocks[pos:se.Start]...)
			mergedBlocks = append(mergedBlocks, serverBlocks[se.ReplStart:se.ReplEnd]...)
			pos = se.End
			si++
		} else {
			ce := cEdits[ci]
			if ce.Start < pos {
				return record{}, false
			}
			mergedBlocks = append(mergedBlocks, baseBlocks[pos:ce.Start]...)
			mergedBlocks = append(mergedBlocks, clientBlocks[ce.ReplStart:ce.ReplEnd]...)
			pos = ce.End
			ci++
		}
	}
	mergedBlocks = append(mergedBlocks, baseBlocks[pos:]...)
	if len(mergedBlocks) == 0 {
		mergedBlocks = []any{map[string]any{"type": "paragraph"}}
	}

	mergedDoc := map[string]any{"type": "doc", "content": mergedBlocks}
	mergedValue["content"] = mergedDoc
	mergedValue["plainText"] = docPlainText(mergedDoc)

	out := clientRec
	out.Value = mergedValue
	return out, true
}

func hasIdenticalActiveConflictCopy(tx *sql.Tx, uid string, candidate record) bool {
	hash := recordContentHash(candidate)
	var exists int
	err := tx.QueryRow(
		`SELECT 1 FROM records
		 WHERE user_id=? AND kind=? AND deleted IS NULL
		   AND COALESCE(json_extract(payload,'$.purged'),0)=0
		   AND content_hash=? LIMIT 1`,
		uid, candidate.Kind, hash,
	).Scan(&exists)
	return err == nil
}
