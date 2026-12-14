package main

import (
	"fmt"
	"regexp"
	"strings"
)

var (
	reHeading    = regexp.MustCompile(`^(#{1,6})\s+(.*)$`)
	reTaskItem   = regexp.MustCompile(`^[-*+]\s+\[([ xX])\]\s*(.*)$`)
	reBulletItem = regexp.MustCompile(`^[-*+]\s+(.*)$`)
	reOrderItem  = regexp.MustCompile(`^\d+\.\s+(.*)$`)
	reHR         = regexp.MustCompile(`^\s*([-*_])(\s*-|\s*\*|\s*_){2,}\s*$`)
)

// markdownToDoc converts standard Markdown into a valid TipTap/ProseMirror JSON document.
func markdownToDoc(md string) map[string]any {
	md = strings.ReplaceAll(md, "\r\n", "\n")
	md = strings.ReplaceAll(md, "\r", "\n")
	return parseMarkdownLines(strings.Split(md, "\n"), 0)
}

// Preserve excess quote markers as text instead of building a document too
// deep for the JSON encoders used by the server and clients.
const maxQuoteDepth = 64

func parseMarkdownLines(lines []string, depth int) map[string]any {
	nodes := []any{}
	i := 0
	for i < len(lines) {
		line := lines[i]
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			i++
			continue
		}
		// Fenced code block
		if strings.HasPrefix(trimmed, "```") {
			lang := strings.TrimSpace(strings.TrimPrefix(trimmed, "```"))
			i++
			var codeLines []string
			for i < len(lines) && !strings.HasPrefix(strings.TrimSpace(lines[i]), "```") {
				codeLines = append(codeLines, lines[i])
				i++
			}
			if i < len(lines) {
				i++
			}
			attrs := map[string]any{}
			if lang != "" {
				attrs["language"] = lang
			}
			node := map[string]any{"type": "codeBlock", "attrs": attrs}
			code := strings.Join(codeLines, "\n")
			if code != "" {
				node["content"] = []any{map[string]any{"type": "text", "text": code}}
			}
			nodes = append(nodes, node)
			continue
		}
		// Horizontal rule
		if reHR.MatchString(line) {
			nodes = append(nodes, map[string]any{"type": "horizontalRule"})
			i++
			continue
		}
		// Heading
		if m := reHeading.FindStringSubmatch(line); m != nil {
			nodes = append(nodes, map[string]any{
				"type":    "heading",
				"attrs":   map[string]any{"level": len(m[1])},
				"content": parseInline(m[2]),
			})
			i++
			continue
		}
		// Blockquote
		if depth < maxQuoteDepth && strings.HasPrefix(trimmed, ">") {
			var quoteLines []string
			for i < len(lines) && strings.HasPrefix(strings.TrimSpace(lines[i]), ">") {
				q := strings.TrimSpace(lines[i])
				q = strings.TrimPrefix(q, ">")
				q = strings.TrimPrefix(q, " ")
				quoteLines = append(quoteLines, q)
				i++
			}
			inner := parseMarkdownLines(quoteLines, depth+1)
			nodes = append(nodes, map[string]any{
				"type":    "blockquote",
				"content": inner["content"],
			})
			continue
		}
		// Task list
		if reTaskItem.MatchString(trimmed) {
			var items []any
			for i < len(lines) {
				m := reTaskItem.FindStringSubmatch(strings.TrimSpace(lines[i]))
				if m == nil {
					break
				}
				checked := m[1] == "x" || m[1] == "X"
				items = append(items, map[string]any{
					"type":  "taskItem",
					"attrs": map[string]any{"checked": checked},
					"content": []any{
						paragraphNode(m[2]),
					},
				})
				i++
			}
			nodes = append(nodes, map[string]any{"type": "taskList", "content": items})
			continue
		}
		// Bullet list
		if reBulletItem.MatchString(trimmed) {
			var items []any
			for i < len(lines) {
				t := strings.TrimSpace(lines[i])
				if reTaskItem.MatchString(t) {
					break
				}
				m := reBulletItem.FindStringSubmatch(t)
				if m == nil {
					break
				}
				items = append(items, map[string]any{
					"type":    "listItem",
					"content": []any{paragraphNode(m[1])},
				})
				i++
			}
			nodes = append(nodes, map[string]any{"type": "bulletList", "content": items})
			continue
		}
		// Ordered list
		if reOrderItem.MatchString(trimmed) {
			var items []any
			for i < len(lines) {
				m := reOrderItem.FindStringSubmatch(strings.TrimSpace(lines[i]))
				if m == nil {
					break
				}
				items = append(items, map[string]any{
					"type":    "listItem",
					"content": []any{paragraphNode(m[1])},
				})
				i++
			}
			nodes = append(nodes, map[string]any{"type": "orderedList", "content": items})
			continue
		}
		// GFM table
		if i+1 < len(lines) && strings.Contains(trimmed, "|") && isTableDelimiterLine(lines[i+1]) {
			headerCells := splitTableCells(trimmed)
			if len(headerCells) > 0 {
				var rows []any
				rows = append(rows, buildTableRowNode("tableHeader", headerCells, len(headerCells)))
				i += 2
				for i < len(lines) {
					rowTrim := strings.TrimSpace(lines[i])
					if rowTrim == "" || !strings.Contains(rowTrim, "|") {
						break
					}
					cells := splitTableCells(rowTrim)
					rows = append(rows, buildTableRowNode("tableCell", cells, len(headerCells)))
					i++
				}
				nodes = append(nodes, map[string]any{"type": "table", "content": rows})
				continue
			}
		}
		// Regular paragraph (each non-empty line becomes a paragraph to match mobile note ergonomics)
		nodes = append(nodes, paragraphNode(line))
		i++
	}
	if len(nodes) == 0 {
		nodes = []any{map[string]any{"type": "paragraph"}}
	}
	return map[string]any{"type": "doc", "content": nodes}
}

func paragraphNode(text string) map[string]any {
	inline := parseInline(text)
	if len(inline) == 0 {
		return map[string]any{"type": "paragraph"}
	}
	return map[string]any{"type": "paragraph", "content": inline}
}

var reTableDelimCell = regexp.MustCompile(`^:?-{3,}:?$`)

func splitTableCells(line string) []string {
	s := strings.TrimSpace(line)
	s = strings.TrimPrefix(s, "|")
	if strings.HasSuffix(s, "|") && !strings.HasSuffix(s, `\|`) {
		s = strings.TrimSuffix(s, "|")
	}
	var cells []string
	var buf strings.Builder
	inCode := false
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if ch == '\\' && i+1 < len(s) && s[i+1] == '|' {
			buf.WriteByte('|')
			i++
			continue
		}
		if ch == '`' {
			inCode = !inCode
			buf.WriteByte(ch)
			continue
		}
		if ch == '|' && !inCode {
			cells = append(cells, strings.TrimSpace(buf.String()))
			buf.Reset()
			continue
		}
		buf.WriteByte(ch)
	}
	cells = append(cells, strings.TrimSpace(buf.String()))
	return cells
}

func isTableDelimiterLine(line string) bool {
	s := strings.TrimSpace(line)
	if !strings.Contains(s, "-") || !strings.Contains(s, "|") {
		return false
	}
	cells := splitTableCells(s)
	if len(cells) == 0 {
		return false
	}
	for _, c := range cells {
		if !reTableDelimCell.MatchString(strings.TrimSpace(c)) {
			return false
		}
	}
	return true
}

func buildTableRowNode(cellType string, cells []string, cols int) map[string]any {
	out := make([]any, cols)
	for i := 0; i < cols; i++ {
		txt := ""
		if i < len(cells) {
			txt = cells[i]
		}
		out[i] = map[string]any{
			"type":    cellType,
			"attrs":   map[string]any{"colspan": 1, "rowspan": 1},
			"content": []any{paragraphNode(txt)},
		}
	}
	return map[string]any{"type": "tableRow", "content": out}
}

// parseInline converts basic inline Markdown (**bold**, *italic*, ~~strike~~, `code`) to TipTap text nodes.
func parseInline(s string) []any {
	if s == "" {
		return nil
	}
	var out []any
	addText := func(txt string, marks ...map[string]any) {
		if txt == "" {
			return
		}
		n := map[string]any{"type": "text", "text": txt}
		if len(marks) > 0 {
			ms := make([]any, len(marks))
			for i, m := range marks {
				ms[i] = m
			}
			n["marks"] = ms
		}
		out = append(out, n)
	}
	var buf strings.Builder
	flush := func() {
		if buf.Len() > 0 {
			addText(buf.String())
			buf.Reset()
		}
	}
	for i := 0; i < len(s); {
		// Inline code `...`
		if s[i] == '`' {
			if end := strings.IndexByte(s[i+1:], '`'); end > 0 {
				flush()
				addText(s[i+1:i+1+end], map[string]any{"type": "code"})
				i += end + 2
				continue
			}
		}
		// Bold **...**
		if i+1 < len(s) && s[i] == '*' && s[i+1] == '*' {
			if end := strings.Index(s[i+2:], "**"); end > 0 {
				flush()
				addText(s[i+2:i+2+end], map[string]any{"type": "bold"})
				i += end + 4
				continue
			}
		}
		// Strike ~~...~~
		if i+1 < len(s) && s[i] == '~' && s[i+1] == '~' {
			if end := strings.Index(s[i+2:], "~~"); end > 0 {
				flush()
				addText(s[i+2:i+2+end], map[string]any{"type": "strike"})
				i += end + 4
				continue
			}
		}
		// Italic *...*
		if s[i] == '*' && (i+1 >= len(s) || s[i+1] != '*') {
			if end := strings.IndexByte(s[i+1:], '*'); end > 0 {
				flush()
				addText(s[i+1:i+1+end], map[string]any{"type": "italic"})
				i += end + 2
				continue
			}
		}
		buf.WriteByte(s[i])
		i++
	}
	flush()
	return out
}

// appendMarkdownToDoc appends parsed Markdown blocks onto an existing TipTap document without disturbing existing nodes.
func appendMarkdownToDoc(existing any, md string) map[string]any {
	extra := markdownToDoc(md)
	extraNodes, _ := extra["content"].([]any)
	doc, ok := existing.(map[string]any)
	if !ok || doc["type"] != "doc" {
		return extra
	}
	baseNodes, _ := doc["content"].([]any)
	// Strip single trailing empty paragraph if the note is currently blank.
	if len(baseNodes) == 1 {
		if p, ok := baseNodes[0].(map[string]any); ok && p["type"] == "paragraph" && len(asSlice(p["content"])) == 0 {
			baseNodes = nil
		}
	}
	merged := make([]any, 0, len(baseNodes)+len(extraNodes))
	merged = append(merged, baseNodes...)
	merged = append(merged, extraNodes...)
	if len(merged) == 0 {
		merged = []any{map[string]any{"type": "paragraph"}}
	}
	return map[string]any{"type": "doc", "content": merged}
}

type noteTextEdit struct {
	OldText string `json:"oldText"`
	NewText string `json:"newText"`
}

type renderedDocBlock struct {
	nodeIdx int
	start   int
	end     int
}

func normalizeLineEndings(s string) string {
	s = strings.ReplaceAll(s, "\r\n", "\n")
	return strings.ReplaceAll(s, "\r", "\n")
}

// applyMarkdownEditsToDoc applies ordered exact search-and-replace edits to a TipTap document.
// Only top-level blocks overlapped by each matched span are reparsed from Markdown; untouched
// blocks retain their original ProseMirror JSON (preserving images, attachments, and rich marks).
func applyMarkdownEditsToDoc(existing any, edits []noteTextEdit) (map[string]any, error) {
	if len(edits) == 0 {
		return nil, bad("edits 不能为空")
	}
	if len(edits) > 50 {
		return nil, bad("单次最多支持 50 处局部替换")
	}
	doc, ok := existing.(map[string]any)
	if !ok || doc["type"] != "doc" {
		doc = markdownToDoc(docToMarkdown(existing))
	} else {
		nodes := asSlice(doc["content"])
		cloned := make([]any, len(nodes))
		copy(cloned, nodes)
		doc = map[string]any{"type": "doc", "content": cloned}
	}
	for i, ed := range edits {
		next, err := applySingleMarkdownEditToDoc(doc, ed, i+1)
		if err != nil {
			return nil, err
		}
		doc = next
	}
	return doc, nil
}

func applySingleMarkdownEditToDoc(doc map[string]any, ed noteTextEdit, seq int) (map[string]any, error) {
	oldText := normalizeLineEndings(ed.OldText)
	newText := normalizeLineEndings(ed.NewText)
	if oldText == "" {
		return nil, bad(fmt.Sprintf("第 %d 处修改的 oldText 不能为空", seq))
	}
	nodes := asSlice(doc["content"])
	parts := make([]string, 0, len(nodes))
	blocks := make([]renderedDocBlock, 0, len(nodes))
	pos := 0
	for idx, child := range nodes {
		s := strings.TrimRight(renderBlock(child, ""), "\n")
		if s == "" {
			continue
		}
		if len(parts) > 0 {
			pos += 2 // "\n\n" separator matching docToMarkdown
		}
		blocks = append(blocks, renderedDocBlock{nodeIdx: idx, start: pos, end: pos + len(s)})
		parts = append(parts, s)
		pos += len(s)
	}
	fullMD := strings.Join(parts, "\n\n")
	count := strings.Count(fullMD, oldText)
	if count == 0 {
		return nil, bad(fmt.Sprintf("第 %d 处修改未在正文中找到匹配的 oldText，请先用 read_note(tail/query) 核对原文", seq))
	}
	if count > 1 {
		return nil, bad(fmt.Sprintf("第 %d 处修改的 oldText 在正文中匹配到 %d 处，请补充前后上下文使其唯一匹配", seq, count))
	}
	if oldText == newText {
		return doc, nil
	}
	matchStart := strings.Index(fullMD, oldText)
	matchEnd := matchStart + len(oldText)

	firstR := -1
	lastR := -1
	for i, b := range blocks {
		if firstR == -1 && b.end >= matchStart {
			firstR = i
		}
		if b.start <= matchEnd {
			lastR = i
		}
	}
	if firstR < 0 || lastR < firstR {
		return nil, bad(fmt.Sprintf("第 %d 处修改无法定位对应文档块", seq))
	}

	sliceStart := blocks[firstR].start
	sliceEnd := blocks[lastR].end
	regionMD := fullMD[sliceStart:sliceEnd]
	updatedRegionMD := regionMD[:matchStart-sliceStart] + newText + regionMD[matchEnd-sliceStart:]

	var replacementNodes []any
	if strings.TrimSpace(updatedRegionMD) != "" {
		parsed := markdownToDoc(updatedRegionMD)
		replacementNodes = asSlice(parsed["content"])
	}

	firstNodeIdx := blocks[firstR].nodeIdx
	lastNodeIdx := blocks[lastR].nodeIdx
	merged := make([]any, 0, len(nodes)-(lastNodeIdx-firstNodeIdx+1)+len(replacementNodes))
	merged = append(merged, nodes[:firstNodeIdx]...)
	merged = append(merged, replacementNodes...)
	merged = append(merged, nodes[lastNodeIdx+1:]...)
	if len(merged) == 0 {
		merged = []any{map[string]any{"type": "paragraph"}}
	}
	return map[string]any{"type": "doc", "content": merged}, nil
}

// docToMarkdown renders a TipTap JSON document into clean Markdown for AI agents.
func docToMarkdown(v any) string {
	node, ok := v.(map[string]any)
	if !ok {
		return ""
	}
	if node["type"] == "doc" {
		parts := []string{}
		for _, child := range asSlice(node["content"]) {
			s := strings.TrimRight(renderBlock(child, ""), "\n")
			if s != "" {
				parts = append(parts, s)
			}
		}
		return strings.Join(parts, "\n\n")
	}
	return strings.TrimRight(renderBlock(node, ""), "\n")
}

func renderBlock(v any, indent string) string {
	node, ok := v.(map[string]any)
	if !ok {
		return ""
	}
	typ, _ := node["type"].(string)
	attrs, _ := node["attrs"].(map[string]any)
	children := asSlice(node["content"])
	switch typ {
	case "paragraph":
		return indent + renderInline(children)
	case "heading":
		lvl := 1
		if f, ok := attrs["level"].(float64); ok && f >= 1 && f <= 6 {
			lvl = int(f)
		} else if n, ok := attrs["level"].(int); ok && n >= 1 && n <= 6 {
			lvl = n
		}
		return indent + strings.Repeat("#", lvl) + " " + renderInline(children)
	case "bulletList":
		var lines []string
		for _, item := range children {
			lines = append(lines, renderListItem(item, indent, "- "))
		}
		return strings.Join(lines, "\n")
	case "orderedList":
		var lines []string
		for i, item := range children {
			lines = append(lines, renderListItem(item, indent, fmt.Sprintf("%d. ", i+1)))
		}
		return strings.Join(lines, "\n")
	case "taskList":
		var lines []string
		for _, item := range children {
			m, _ := item.(map[string]any)
			ia, _ := m["attrs"].(map[string]any)
			box := "- [ ] "
			if b, _ := ia["checked"].(bool); b {
				box = "- [x] "
			}
			lines = append(lines, renderListItem(item, indent, box))
		}
		return strings.Join(lines, "\n")
	case "blockquote":
		var lines []string
		for _, child := range children {
			block := renderBlock(child, "")
			for _, l := range strings.Split(block, "\n") {
				lines = append(lines, indent+"> "+l)
			}
		}
		return strings.Join(lines, "\n")
	case "codeBlock":
		lang, _ := attrs["language"].(string)
		return indent + "```" + lang + "\n" + renderInline(children) + "\n" + indent + "```"
	case "horizontalRule":
		return indent + "---"
	case "table":
		var rows [][]string
		maxCols := 0
		for _, rowNode := range children {
			rm, ok := rowNode.(map[string]any)
			if !ok {
				continue
			}
			var cells []string
			for _, cellNode := range asSlice(rm["content"]) {
				cm, ok := cellNode.(map[string]any)
				if !ok {
					continue
				}
				var parts []string
				for _, inner := range asSlice(cm["content"]) {
					if s := strings.TrimSpace(renderBlock(inner, "")); s != "" {
						parts = append(parts, strings.ReplaceAll(s, "\n", " "))
					}
				}
				txt := strings.ReplaceAll(strings.Join(parts, " "), "|", `\|`)
				cells = append(cells, txt)
			}
			if len(cells) > maxCols {
				maxCols = len(cells)
			}
			if len(cells) > 0 {
				rows = append(rows, cells)
			}
		}
		if len(rows) == 0 || maxCols == 0 {
			return ""
		}
		formatRow := func(cells []string) string {
			padded := make([]string, maxCols)
			for i := 0; i < maxCols; i++ {
				if i < len(cells) {
					padded[i] = cells[i]
				}
			}
			return indent + "| " + strings.Join(padded, " | ") + " |"
		}
		delim := make([]string, maxCols)
		for i := range delim {
			delim[i] = "---"
		}
		lines := make([]string, 0, len(rows)+1)
		lines = append(lines, formatRow(rows[0]))
		lines = append(lines, indent+"| "+strings.Join(delim, " | ")+" |")
		for _, r := range rows[1:] {
			lines = append(lines, formatRow(r))
		}
		return strings.Join(lines, "\n")
	case "image":
		id, _ := attrs["attachmentId"].(string)
		alt, _ := attrs["alt"].(string)
		if alt == "" {
			alt = "图片"
		}
		if id != "" {
			return fmt.Sprintf("%s![%s](attachment:%s)", indent, alt, id)
		}
		src, _ := attrs["src"].(string)
		return fmt.Sprintf("%s![%s](%s)", indent, alt, src)
	case "attachment":
		id, _ := attrs["attachmentId"].(string)
		name, _ := attrs["name"].(string)
		if name == "" {
			name = "附件"
		}
		return fmt.Sprintf("%s[%s](attachment:%s)", indent, name, id)
	default:
		if len(children) > 0 {
			var parts []string
			for _, c := range children {
				if s := renderBlock(c, indent); s != "" {
					parts = append(parts, s)
				}
			}
			return strings.Join(parts, "\n")
		}
		return ""
	}
}

func renderListItem(item any, indent, prefix string) string {
	m, ok := item.(map[string]any)
	if !ok {
		return ""
	}
	children := asSlice(m["content"])
	if len(children) == 0 {
		return indent + prefix
	}
	first := renderBlock(children[0], "")
	out := []string{indent + prefix + first}
	for _, c := range children[1:] {
		out = append(out, renderBlock(c, indent+"  "))
	}
	return strings.Join(out, "\n")
}

func renderInline(children []any) string {
	var b strings.Builder
	for _, c := range children {
		n, ok := c.(map[string]any)
		if !ok {
			continue
		}
		typ, _ := n["type"].(string)
		switch typ {
		case "text":
			txt, _ := n["text"].(string)
			for _, m := range asSlice(n["marks"]) {
				mm, _ := m.(map[string]any)
				switch mm["type"] {
				case "code":
					txt = "`" + txt + "`"
				case "bold":
					txt = "**" + txt + "**"
				case "italic":
					txt = "*" + txt + "*"
				case "strike":
					txt = "~~" + txt + "~~"
				}
			}
			b.WriteString(txt)
		case "hardBreak":
			b.WriteString("\n")
		case "image":
			attrs, _ := n["attrs"].(map[string]any)
			id, _ := attrs["attachmentId"].(string)
			if id != "" {
				b.WriteString(fmt.Sprintf("![图片](attachment:%s)", id))
			}
		}
	}
	return b.String()
}

// docPlainText extracts searchable plain text from a TipTap JSON document.
func docPlainText(v any) string {
	node, ok := v.(map[string]any)
	if !ok {
		return ""
	}
	if txt, ok := node["text"].(string); ok {
		return txt
	}
	children := asSlice(node["content"])
	if len(children) == 0 {
		return ""
	}
	sep := ""
	typ, _ := node["type"].(string)
	if typ == "doc" || typ == "bulletList" || typ == "orderedList" || typ == "taskList" || typ == "blockquote" || typ == "table" {
		sep = "\n"
	} else if typ == "tableRow" {
		sep = " | "
	}
	parts := make([]string, 0, len(children))
	for _, c := range children {
		if s := docPlainText(c); s != "" {
			parts = append(parts, s)
		}
	}
	return strings.Join(parts, sep)
}

func asSlice(v any) []any {
	s, _ := v.([]any)
	return s
}
