package main

import (
	"fmt"
	"strings"

	"github.com/aymanbagabas/go-udiff/lcs"
)

type noteDiffResult struct {
	Unified      string `json:"unified"`
	AddedLines   int    `json:"addedLines"`
	RemovedLines int    `json:"removedLines"`
	HunkCount    int    `json:"hunkCount"`
	Identical    bool   `json:"identical"`
}

func splitDiffLines(s string) []string {
	if s == "" {
		return nil
	}
	s = strings.ReplaceAll(s, "\r\n", "\n")
	return strings.Split(strings.ReplaceAll(s, "\r", "\n"), "\n")
}

// Keep original positions so lines present on only one side can bypass the
// library's bounded edit-distance search without changing the set of matches.
func sharedLines(lines, other []string) ([]string, []int) {
	present := make(map[string]struct{}, len(other))
	for _, line := range other {
		present[line] = struct{}{}
	}
	var kept []string
	var positions []int
	for i, line := range lines {
		if _, ok := present[line]; ok {
			kept = append(kept, line)
			positions = append(positions, i)
		}
	}
	return kept, positions
}

func lineEdits(a, b []string) []lcs.Diff {
	start := 0
	for start < len(a) && start < len(b) && a[start] == b[start] {
		start++
	}
	endA, endB := len(a), len(b)
	for endA > start && endB > start && a[endA-1] == b[endB-1] {
		endA--
		endB--
	}
	if start == endA && start == endB {
		return nil
	}
	if start == endA || start == endB {
		return []lcs.Diff{{Start: start, End: endA, ReplStart: start, ReplEnd: endB}}
	}
	edits := lcs.DiffLines(a[start:endA], b[start:endB])
	var refined []lcs.Diff
	for _, edit := range edits {
		edit.Start += start
		edit.End += start
		edit.ReplStart += start
		edit.ReplEnd += start
		// On large rewrites the search may give up and group unchanged lines into
		// one replacement. Remove guaranteed edits before matching this span again.
		if min(edit.End-edit.Start, edit.ReplEnd-edit.ReplStart) > 100 {
			left, right := a[edit.Start:edit.End], b[edit.ReplStart:edit.ReplEnd]
			x, ix := sharedLines(left, right)
			y, iy := sharedLines(right, left)
			if len(x) > 0 && len(y) > 0 && (len(x) < len(left) || len(y) < len(right)) {
				i, j := 0, 0
				old, newPos := edit.Start, edit.ReplStart
				keepUntil := func(end int) {
					for i < end {
						nextOld, nextNew := edit.Start+ix[i], edit.ReplStart+iy[j]
						if old < nextOld || newPos < nextNew {
							refined = append(refined, lcs.Diff{Start: old, End: nextOld, ReplStart: newPos, ReplEnd: nextNew})
						}
						old, newPos = nextOld+1, nextNew+1
						i++
						j++
					}
				}
				for _, sub := range lcs.DiffLines(x, y) {
					keepUntil(sub.Start)
					i, j = sub.End, sub.ReplEnd
				}
				keepUntil(len(x))
				if old < edit.End || newPos < edit.ReplEnd {
					refined = append(refined, lcs.Diff{Start: old, End: edit.End, ReplStart: newPos, ReplEnd: edit.ReplEnd})
				}
				continue
			}
		}
		refined = append(refined, edit)
	}
	return refined
}

func diffLineStats(oldText, newText string) (added, removed int) {
	if oldText != newText {
		for _, edit := range lineEdits(splitDiffLines(oldText), splitDiffLines(newText)) {
			added += edit.ReplEnd - edit.ReplStart
			removed += edit.End - edit.Start
		}
	}
	return
}

func computeUnifiedDiff(oldText, newText string, contextLines int) noteDiffResult {
	if contextLines < 0 {
		contextLines = 3
	}
	contextLines = min(contextLines, 20)
	a, b := splitDiffLines(oldText), splitDiffLines(newText)
	edits := lineEdits(a, b)
	if len(edits) == 0 {
		return noteDiffResult{Identical: true}
	}
	var out strings.Builder
	var result noteDiffResult
	writeLines := func(prefix byte, lines []string) {
		for _, line := range lines {
			out.WriteByte(prefix)
			out.WriteString(line)
			out.WriteByte('\n')
		}
	}
	for first := 0; first < len(edits); {
		last := first
		for last+1 < len(edits) && edits[last+1].Start-edits[last].End <= 2*contextLines {
			last++
		}
		head, tail := edits[first], edits[last]
		before, after := min(contextLines, head.Start), min(contextLines, len(a)-tail.End)
		oldStart, newStart := head.Start-before, head.ReplStart-before
		oldEnd, newEnd := tail.End+after, tail.ReplEnd+after
		if first > 0 {
			out.WriteByte('\n')
		}
		// A zero-length unified range is positioned after the preceding line.
		oldNo, newNo := oldStart, newStart
		if oldEnd > oldStart {
			oldNo++
		}
		if newEnd > newStart {
			newNo++
		}
		fmt.Fprintf(&out, "@@ -%d,%d +%d,%d @@\n", oldNo, oldEnd-oldStart, newNo, newEnd-newStart)
		pos := oldStart
		for _, edit := range edits[first : last+1] {
			writeLines(' ', a[pos:edit.Start])
			writeLines('-', a[edit.Start:edit.End])
			writeLines('+', b[edit.ReplStart:edit.ReplEnd])
			result.AddedLines += edit.ReplEnd - edit.ReplStart
			result.RemovedLines += edit.End - edit.Start
			pos = edit.End
		}
		writeLines(' ', a[pos:oldEnd])
		result.HunkCount++
		first = last + 1
	}
	result.Unified = strings.TrimSuffix(out.String(), "\n")
	return result
}
