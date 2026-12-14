package main

import "testing"

type compactResult struct {
	Receipts        []compactReceipt
	HasOtherChanges bool
	NextCursor      *int64
}

func (c *testClient) compactPush(cursor int64, changes ...mutation) compactResult {
	c.t.Helper()
	var result compactResult
	mustJSON(c.t, c.request("POST", "/api/sync", map[string]any{
		"compact": true, "cursor": cursor, "mutations": changes,
	}), 200, &result)
	if len(result.Receipts) != len(changes) {
		c.t.Fatal("missing receipt")
	}
	return result
}

func TestCompactReplayPreservesMergedBody(t *testing.T) {
	c := newTestClient(t)
	doc := func(first, last string) record {
		return richNote("replay-note", "test", []any{paraBlock(first), paraBlock("middle"), paraBlock(last)})
	}
	base := c.push(doc("one", "three"), 0).Record.Version
	desktop := doc("desktop", "three")
	desktop.Value["bgColor"] = "sage"
	desktop.Value["sort"] = 8
	c.push(desktop, base)
	op := mutation{OpID: randomID(), Base: base, Record: doc("one", "phone")}
	lost := c.compactPush(base, op).Receipts[0]
	if !lost.ServerMerged || lost.Record == nil || lost.Conflict != nil || lost.Record.Value["plainText"] != "desktop\nmiddle\nphone" {
		t.Fatal("expected an automatic merge")
	}
	retry := c.compactPush(base, op).Receipts[0]
	if !retry.ServerMerged || retry.Record == nil || !jsonEqual(retry.Record, lost.Record) || retry.Version != lost.Version {
		t.Fatal("retry must return exactly the merged document and version")
	}
	if retry.Record.Value["bgColor"] != "sage" || retry.Record.Value["sort"] != float64(8) {
		t.Fatal("note color or sort position was lost during merge")
	}
	// The next phone edit uses the document received in the retry.
	edited := *retry.Record
	blocks := edited.Value["content"].(map[string]any)["content"].([]any)
	blocks[2] = paraBlock("phone again")
	edited.Value["plainText"] = docPlainText(edited.Value["content"].(map[string]any))
	next := c.push(edited, retry.Version)
	if next.Conflict != nil || next.Record.Value["plainText"] != "desktop\nmiddle\nphone again" {
		t.Fatal("lost a device's edit after retry")
	}
}

func TestReplayAndInvalidChangeRollBackTheWholeBatch(t *testing.T) {
	c := newTestClient(t)
	op := mutation{OpID: randomID(), Record: note("original-id", "one", "text")}
	c.compactPush(0, op)
	other := mutation{OpID: randomID(), Record: note("other-record", "two", "body")}
	op.Record.ID = "different-id"
	mustJSON(t, c.request("POST", "/api/sync", map[string]any{
		"mutations": []mutation{other, op}, "compact": true,
	}), 400, nil)
	if rows := c.records(); len(rows) != 1 || rows[0].ID != "original-id" {
		t.Fatal("failed batch partially committed")
	}
	c.compactPush(0, other)
	if len(c.records()) != 2 {
		t.Fatal("a receipt survived rollback")
	}
}

func TestReplayDoesNotHideLaterEditsToSameID(t *testing.T) {
	c := newTestClient(t)
	op := mutation{OpID: randomID(), Record: note("replay-later", "first", "body")}
	first := c.compactPush(0, op).Receipts[0]
	c.push(note(op.Record.ID, "later", "body"), first.Version)
	retry := c.compactPush(0, op, mutation{OpID: randomID(), Record: note("other-note", "title", "text")})
	if !retry.HasOtherChanges || retry.NextCursor != nil {
		t.Fatal("a newer version of the replayed note would be skipped by the batch cursor")
	}
}
