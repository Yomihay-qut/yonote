package main

import (
	"strings"
	"testing"
)

func TestExcessQuoteMarkersRemainReadable(t *testing.T) {
	doc := markdownToDoc(strings.Repeat(">", maxQuoteDepth+3) + "tail")
	if got := docPlainText(doc); got != ">>>tail" {
		t.Fatalf("quote content changed: %q", got)
	}
}

func TestInvalidSearchTextReturnsBadRequest(t *testing.T) {
	c := newTestClient(t)
	for _, query := range []string{"a%00b", "%ff"} {
		mustJSON(t, c.request("GET", "/api/search?q="+query, nil), 400, nil)
	}
}
