package main

import (
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"unicode/utf8"
)

type mcpRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      any             `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type mcpError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type mcpResponse struct {
	JSONRPC string    `json:"jsonrpc"`
	ID      any       `json:"id,omitempty"`
	Result  any       `json:"result,omitempty"`
	Error   *mcpError `json:"error,omitempty"`
}

type mcpToolDef struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	InputSchema map[string]any `json:"inputSchema"`
	scope       string
}

var yonoteMCPTools = []mcpToolDef{
	{
		Name:        "list_folders",
		Description: "列出当前密钥有权限访问的备忘与待办文件夹列表。",
		scope:       "read",
		InputSchema: map[string]any{
			"type":       "object",
			"properties": map[string]any{},
		},
	},
	{
		Name:        "list_notes",
		Description: "按最近更新时间列出备忘摘要，可按关键词或文件夹筛选。",
		scope:       "read",
		InputSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"query":  map[string]any{"type": "string", "description": "搜索关键词（可选）"},
				"folder": map[string]any{"type": "string", "description": "文件夹名称或 ID（可选）"},
				"limit":  map[string]any{"type": "integer", "description": "返回条数，默认 30，最大 100"},
			},
		},
	},
	{
		Name:        "search_notes",
		Description: "按关键词全文检索备忘，返回匹配的备忘 ID、标题、总字数、文件夹与命中关键词附近的上下文摘要。",
		scope:       "read",
		InputSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"query":  map[string]any{"type": "string", "description": "检索关键词"},
				"folder": map[string]any{"type": "string", "description": "限定文件夹名称或 ID（可选）"},
				"limit":  map[string]any{"type": "integer", "description": "返回条数，默认 20"},
			},
			"required": []string{"query"},
		},
	},
	{
		Name:        "read_note",
		Description: "按备忘 ID 读取 Markdown 正文与元信息（可选指定 version 或 historyId 读取特定历史版本）。长笔记查看最新末尾内容请优先传 tail（例如 tail=2000）；在长笔记内定位特定段落请优先传 query（直接返回命中上下文与 offset，无需拉全文）；需要从头分段读取时使用 offset/limit（默认 4500 字符，hasMore=true 时传入 nextOffset 续读）。",
		scope:       "read",
		InputSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"id":        map[string]any{"type": "string", "description": "备忘 ID"},
				"version":   map[string]any{"type": []string{"integer", "string"}, "description": "可选：指定历史版本号（不传则读取最新正文）"},
				"historyId": map[string]any{"type": "string", "description": "可选：指定历史 commit ID（来自 list_note_history）"},
				"tail":      map[string]any{"type": "integer", "description": "可选：从文末倒序读取最后 N 个字符（范围 200–20000），查看日记/长笔记最新内容时优先使用，避免从头拉全文"},
				"query":     map[string]any{"type": "string", "description": "可选：在当前备忘正文中检索关键词，仅返回命中位置的行号、offset 与前后上下文片段，无需拉取全文"},
				"offset":    map[string]any{"type": "integer", "description": "起始字符偏移（默认 0，长笔记续读时传入上一次返回的 nextOffset）"},
				"limit":     map[string]any{"type": "integer", "description": "单次最多返回的字符数（默认 4500，范围 500–20000；约 10–14KB，防止客户端截断）"},
			},
			"required": []string{"id"},
		},
	},
	{
		Name:        "list_note_history",
		Description: "列出指定备忘的历史版本（commit）记录，包含版本号、提交来源（user 或 agent）、时间、标题与增删行数统计，无需全量读取正文。",
		scope:       "read",
		InputSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"id":    map[string]any{"type": "string", "description": "备忘 ID"},
				"limit": map[string]any{"type": "integer", "description": "返回条数，默认 20，最大 100"},
			},
			"required": []string{"id"},
		},
	},
	{
		Name:        "diff_note",
		Description: "获取指定备忘两个版本之间的 Unified Diff（变更补丁）。不传 from/to 时默认对比「上一次提交 → 当前最新版本」，适合用户修改后 AI 快速查看改动而无需全量重读。支持 offset/limit 分段防止截断。",
		scope:       "read",
		InputSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"id":      map[string]any{"type": "string", "description": "备忘 ID"},
				"from":    map[string]any{"type": []string{"integer", "string"}, "description": "可选：起始版本号、historyId 或 \"previous\"（默认上一版本）"},
				"to":      map[string]any{"type": []string{"integer", "string"}, "description": "可选：目标版本号、historyId 或 \"current\"（默认当前最新版本）"},
				"context": map[string]any{"type": "integer", "description": "可选：每个变更块前后保留的上下文行数（默认 3，范围 0–20）"},
				"offset":  map[string]any{"type": "integer", "description": "可选：diff 文本起始字符偏移（默认 0）"},
				"limit":   map[string]any{"type": "integer", "description": "可选：单次最多返回的 diff 字符数（默认 4500，范围 500–20000）"},
			},
			"required": []string{"id"},
		},
	},
	{
		Name:        "create_note",
		Description: "创建一条新备忘（支持标准 Markdown：标题、列表、任务清单、代码块、引用、加粗等）。",
		scope:       "write",
		InputSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"title":    map[string]any{"type": "string", "description": "备忘标题"},
				"markdown": map[string]any{"type": "string", "description": "Markdown 格式正文"},
				"folder":   map[string]any{"type": "string", "description": "目标文件夹名称（可选，默认放入默认文件夹）"},
				"pinned":   map[string]any{"type": "boolean", "description": "是否置顶（可选）"},
				"starred":  map[string]any{"type": "boolean", "description": "是否收藏（可选）"},
			},
			"required": []string{"title", "markdown"},
		},
	},
	{
		Name:        "edit_note",
		Description: "【修改已有备忘局部内容或排版的首选工具】按精确匹配的 oldText -> newText 在原备忘中局部替换（支持单次多处 edits），仅重解析受影响的文档块，完整保留未改动正文及图片/附件，并自动留存历史版本。无需读取或重写整篇长笔记。",
		scope:       "write",
		InputSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"id": map[string]any{"type": "string", "description": "备忘 ID"},
				"edits": map[string]any{
					"type":        "array",
					"description": "要按顺序应用的局部替换列表（每条 oldText 必须在当前正文中精确唯一匹配；若匹配多处请补充前后上下文）",
					"items": map[string]any{
						"type": "object",
						"properties": map[string]any{
							"oldText": map[string]any{"type": "string", "description": "原文中要被替换的精确 Markdown 片段（必须唯一匹配）"},
							"newText": map[string]any{"type": "string", "description": "替换后的新 Markdown 片段（传空字符串表示删除该片段）"},
						},
						"required": []string{"oldText", "newText"},
					},
				},
				"expectedVersion": map[string]any{"type": "integer", "description": "可选：乐观锁期望版本号（来自 read_note），若期间被其他设备修改则拒绝覆盖"},
			},
			"required": []string{"id", "edits"},
		},
	},
	{
		Name:        "update_note",
		Description: "修改已有备忘的标题、文件夹、置顶/收藏状态，或整篇覆写 Markdown 正文（自动留存历史版本）。注意：若只需修改/排版局部段落，请务必优先使用 edit_note，不要用本工具整篇重写长笔记。",
		scope:       "write",
		InputSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"id":              map[string]any{"type": "string", "description": "备忘 ID"},
				"title":           map[string]any{"type": "string", "description": "新标题（可选）"},
				"markdown":        map[string]any{"type": "string", "description": "整篇新 Markdown 正文（可选；局部改动请改用 edit_note）"},
				"folder":          map[string]any{"type": "string", "description": "目标文件夹名称（可选）"},
				"pinned":          map[string]any{"type": "boolean", "description": "是否置顶（可选）"},
				"starred":         map[string]any{"type": "boolean", "description": "是否收藏（可选）"},
				"expectedVersion": map[string]any{"type": "integer", "description": "可选：乐观锁期望版本号，若期间被其他设备修改则拒绝覆盖"},
			},
			"required": []string{"id"},
		},
	},
	{
		Name:        "append_to_note",
		Description: "向已有备忘末尾安全追加 Markdown 内容，不覆盖原文与已有图片/附件。",
		scope:       "write",
		InputSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"id":        map[string]any{"type": "string", "description": "备忘 ID"},
				"markdown":  map[string]any{"type": "string", "description": "要追加的 Markdown 内容"},
				"timestamp": map[string]any{"type": "boolean", "description": "是否在段落前自动添加当前时间（HH:MM），默认 false"},
			},
			"required": []string{"id", "markdown"},
		},
	},
	{
		Name:        "append_daily_diary",
		Description: "追加一条今日日记。自动查找当天日期（YYYY-MM-DD）的日记并在末尾附带时间追加；若不存在则自动创建（优先放入「日记」文件夹）。",
		scope:       "write",
		InputSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"markdown":  map[string]any{"type": "string", "description": "日记内容（支持 Markdown）"},
				"date":      map[string]any{"type": "string", "description": "可选日期标题，如 2026-11-20，默认今天"},
				"folder":    map[string]any{"type": "string", "description": "可选指定文件夹名"},
				"timestamp": map[string]any{"type": "boolean", "description": "是否自动带当前时间（HH:MM），默认 true"},
			},
			"required": []string{"markdown"},
		},
	},
	{
		Name:        "trash_note",
		Description: "将备忘移入「最近删除」（软删除，保留 30 天可恢复，不会物理粉碎）。",
		scope:       "write",
		InputSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"id": map[string]any{"type": "string", "description": "备忘 ID"},
			},
			"required": []string{"id"},
		},
	},
	{
		Name:        "list_todos",
		Description: "列出待办事项，可按完成状态、关键词或文件夹筛选。",
		scope:       "read",
		InputSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"done":   map[string]any{"type": "string", "enum": []string{"all", "true", "false"}, "description": "筛选完成状态，默认 false（未完成）"},
				"query":  map[string]any{"type": "string", "description": "搜索关键词（可选）"},
				"folder": map[string]any{"type": "string", "description": "文件夹名称或 ID（可选）"},
				"limit":  map[string]any{"type": "integer", "description": "返回条数，默认 50"},
			},
		},
	},
	{
		Name:        "create_todo",
		Description: "创建一条新的待办事项。",
		scope:       "todo",
		InputSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"title":  map[string]any{"type": "string", "description": "待办标题"},
				"note":   map[string]any{"type": "string", "description": "备注说明（可选）"},
				"folder": map[string]any{"type": "string", "description": "目标文件夹名称（可选）"},
				"pinned": map[string]any{"type": "boolean", "description": "是否置顶（可选）"},
			},
			"required": []string{"title"},
		},
	},
	{
		Name:        "update_todo",
		Description: "修改已有待办的标题、备注、完成状态、文件夹或置顶状态。",
		scope:       "todo",
		InputSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"id":     map[string]any{"type": "string", "description": "待办 ID"},
				"title":  map[string]any{"type": "string", "description": "新标题（可选）"},
				"note":   map[string]any{"type": "string", "description": "新备注（可选）"},
				"done":   map[string]any{"type": "boolean", "description": "是否完成（可选）"},
				"folder": map[string]any{"type": "string", "description": "目标文件夹名称（可选）"},
				"pinned": map[string]any{"type": "boolean", "description": "是否置顶（可选）"},
			},
			"required": []string{"id"},
		},
	},
	{
		Name:        "complete_todo",
		Description: "将指定待办标记为已完成（或传 done=false 取消完成）。",
		scope:       "todo",
		InputSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"id":   map[string]any{"type": "string", "description": "待办 ID"},
				"done": map[string]any{"type": "boolean", "description": "默认 true"},
			},
			"required": []string{"id"},
		},
	},
	{
		Name:        "trash_todo",
		Description: "将待办移入「最近删除」（软删除，保留 30 天可恢复）。",
		scope:       "todo",
		InputSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"id": map[string]any{"type": "string", "description": "待办 ID"},
			},
			"required": []string{"id"},
		},
	},
}

func (a *app) handleMCP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method == "DELETE" {
		w.WriteHeader(204)
		return
	}
	if r.Method != "POST" {
		w.WriteHeader(405)
		return
	}
	p, e := a.authenticateAgent(r)
	if e != nil {
		fail(w, e)
		return
	}
	if !a.checkAgentRate(p.KeyID) {
		w.Header().Set("Retry-After", "60")
		fail(w, apiError{429, "请求过于频繁，请稍后再试"})
		return
	}
	a.markAgentUsed(p)

	var req mcpRequest
	if err := decodeLimit(w, r, &req, 512<<10); err != nil {
		output(w, 400, mcpResponse{JSONRPC: "2.0", Error: &mcpError{Code: -32700, Message: err.Error()}})
		return
	}
	if req.JSONRPC != "" && req.JSONRPC != "2.0" {
		output(w, 400, mcpResponse{JSONRPC: "2.0", ID: req.ID, Error: &mcpError{Code: -32600, Message: "invalid jsonrpc version"}})
		return
	}

	// JSON-RPC notifications (no id) return 202 Accepted.
	if req.ID == nil && (req.Method == "notifications/initialized" || req.Method == "notifications/cancelled") {
		w.WriteHeader(202)
		return
	}

	switch req.Method {
	case "initialize":
		proto := "2025-03-26"
		var initParams struct {
			ProtocolVersion string `json:"protocolVersion"`
		}
		if len(req.Params) > 0 && json.Unmarshal(req.Params, &initParams) == nil && initParams.ProtocolVersion != "" {
			if initParams.ProtocolVersion == "2024-11-05" || initParams.ProtocolVersion == "2025-03-26" || initParams.ProtocolVersion == "2025-06-18" {
				proto = initParams.ProtocolVersion
			}
		}
		output(w, 200, mcpResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result: map[string]any{
				"protocolVersion": proto,
				"capabilities": map[string]any{
					"tools": map[string]any{},
				},
				"serverInfo": map[string]any{
					"name":    "yonote",
					"version": appVersion,
				},
			},
		})
	case "ping":
		output(w, 200, mcpResponse{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{}})
	case "tools/list":
		allowed := make([]mcpToolDef, 0, len(yonoteMCPTools))
		for _, tool := range yonoteMCPTools {
			if p.hasScope(tool.scope) {
				allowed = append(allowed, tool)
			}
		}
		output(w, 200, mcpResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result:  map[string]any{"tools": allowed},
		})
	case "tools/call":
		var call struct {
			Name      string         `json:"name"`
			Arguments map[string]any `json:"arguments"`
		}
		if err := json.Unmarshal(req.Params, &call); err != nil {
			output(w, 200, mcpResponse{JSONRPC: "2.0", ID: req.ID, Error: &mcpError{Code: -32602, Message: "参数格式错误"}})
			return
		}
		if call.Arguments == nil {
			call.Arguments = map[string]any{}
		}
		res, err := a.execMCPTool(p, call.Name, call.Arguments)
		if err != nil {
			output(w, 200, mcpResponse{
				JSONRPC: "2.0",
				ID:      req.ID,
				Result: map[string]any{
					"content": []map[string]any{{"type": "text", "text": err.Error()}},
					"isError": true,
				},
			})
			return
		}
		raw, _ := json.MarshalIndent(res, "", "  ")
		output(w, 200, mcpResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result: map[string]any{
				"content": []map[string]any{{"type": "text", "text": string(raw)}},
			},
		})
	default:
		output(w, 200, mcpResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Error:   &mcpError{Code: -32601, Message: "不支持的方法：" + req.Method},
		})
	}
}

func sliceRunesWithLineBreak(text string, offset, limit int) (chunk string, total, returned int, hasMore bool, nextOffset int) {
	runes := []rune(text)
	total = len(runes)
	if offset < 0 {
		offset = 0
	}
	if offset > total {
		offset = total
	}
	if limit <= 0 {
		limit = 4500
	}
	if limit < 500 {
		limit = 500
	}
	if limit > 20000 {
		limit = 20000
	}
	end := offset + limit
	if end > total {
		end = total
	}
	// Prefer breaking on a nearby newline so Markdown/diff blocks stay clean across chunks.
	if end < total {
		searchStart := end - 200
		if searchStart < offset+250 {
			searchStart = offset + 250
		}
		for i := end; i > searchStart; i-- {
			if runes[i-1] == '\n' {
				end = i
				break
			}
		}
	}
	chunk = string(runes[offset:end])
	hasMore = end < total
	returned = end - offset
	nextOffset = end
	return chunk, total, returned, hasMore, nextOffset
}

func sliceNoteForMCP(note agentNoteDetail, offset, limit int) map[string]any {
	chunk, total, returned, hasMore, nextOffset := sliceRunesWithLineBreak(note.Markdown, offset, limit)
	out := map[string]any{
		"id":            note.ID,
		"title":         note.Title,
		"markdown":      chunk,
		"folderId":      note.FolderID,
		"folder":        note.Folder,
		"pinned":        note.Pinned,
		"starred":       note.Starred,
		"updatedAt":     note.UpdatedAt,
		"version":       note.Version,
		"totalChars":    total,
		"offset":        offset,
		"returnedChars": returned,
		"hasMore":       hasMore,
	}
	if hasMore {
		out["nextOffset"] = nextOffset
	}
	return out
}

func sliceNoteTailForMCP(note agentNoteDetail, tail int) map[string]any {
	if tail < 200 {
		tail = 200
	}
	if tail > 20000 {
		tail = 20000
	}
	runes := []rune(note.Markdown)
	total := len(runes)
	start := total - tail
	if start < 0 {
		start = 0
	}
	if start > 0 {
		searchEnd := start + 200
		if searchEnd > total-100 {
			searchEnd = total - 100
		}
		for i := start; i < searchEnd; i++ {
			if runes[i] == '\n' {
				start = i + 1
				break
			}
		}
	}
	chunk := string(runes[start:])
	return map[string]any{
		"id":            note.ID,
		"title":         note.Title,
		"markdown":      chunk,
		"folderId":      note.FolderID,
		"folder":        note.Folder,
		"pinned":        note.Pinned,
		"starred":       note.Starred,
		"updatedAt":     note.UpdatedAt,
		"version":       note.Version,
		"totalChars":    total,
		"offset":        start,
		"returnedChars": total - start,
		"hasBefore":     start > 0,
		"hasMore":       false,
	}
}

func searchNoteInMCP(note agentNoteDetail, query string, maxMatches int) map[string]any {
	if maxMatches <= 0 || maxMatches > 10 {
		maxMatches = 5
	}
	qTrim := strings.TrimSpace(query)
	qLower := strings.ToLower(qTrim)
	md := note.Markdown
	mdLower := strings.ToLower(md)
	rs := []rune(md)
	total := len(rs)
	qRunes := utf8.RuneCountInString(qLower)

	type noteMatch struct {
		Index   int    `json:"index"`
		Offset  int    `json:"offset"`
		Line    int    `json:"line"`
		Snippet string `json:"snippet"`
	}
	matches := []noteMatch{}
	totalMatches := 0
	if qLower != "" {
		searchFrom := 0
		for searchFrom <= len(mdLower) {
			rel := strings.Index(mdLower[searchFrom:], qLower)
			if rel < 0 {
				break
			}
			absByte := searchFrom + rel
			totalMatches++
			if len(matches) < maxMatches {
				runeOffset := utf8.RuneCountInString(mdLower[:absByte])
				if runeOffset > total {
					runeOffset = total
				}
				line := strings.Count(mdLower[:absByte], "\n") + 1
				start := runeOffset - 160
				if start < 0 {
					start = 0
				}
				if start > 0 {
					limitFwd := start + 80
					if limitFwd > runeOffset {
						limitFwd = runeOffset
					}
					for i := start; i < limitFwd; i++ {
						if rs[i] == '\n' {
							start = i + 1
							break
						}
					}
				}
				end := runeOffset + qRunes + 220
				if end > total {
					end = total
				}
				if end < total {
					limitBack := end - 80
					if limitBack < runeOffset+qRunes {
						limitBack = runeOffset + qRunes
					}
					for i := end; i > limitBack; i-- {
						if rs[i-1] == '\n' {
							end = i - 1
							break
						}
					}
				}
				matches = append(matches, noteMatch{
					Index:   totalMatches,
					Offset:  runeOffset,
					Line:    line,
					Snippet: string(rs[start:end]),
				})
			}
			searchFrom = absByte + len(qLower)
		}
	}
	return map[string]any{
		"id":           note.ID,
		"title":        note.Title,
		"folderId":     note.FolderID,
		"folder":       note.Folder,
		"pinned":       note.Pinned,
		"starred":      note.Starred,
		"updatedAt":    note.UpdatedAt,
		"version":      note.Version,
		"totalChars":   total,
		"query":        qTrim,
		"totalMatches": totalMatches,
		"matches":      matches,
	}
}

func mcpWriteReceipt(out agentNoteWriteOutcome, includeDiff bool) map[string]any {
	d := out.Detail
	totalChars := utf8.RuneCountInString(d.Markdown)
	res := map[string]any{
		"id":         d.ID,
		"title":      d.Title,
		"folderId":   d.FolderID,
		"folder":     d.Folder,
		"pinned":     d.Pinned,
		"starred":    d.Starred,
		"updatedAt":  d.UpdatedAt,
		"version":    d.Version,
		"totalChars": totalChars,
	}
	if out.AppliedEdits > 0 {
		res["appliedEdits"] = out.AppliedEdits
	}
	if includeDiff {
		diffRes := computeUnifiedDiff(out.OldMarkdown, d.Markdown, 2)
		res["addedLines"] = diffRes.AddedLines
		res["removedLines"] = diffRes.RemovedLines
		res["unchanged"] = diffRes.Identical
		if diffRes.Unified != "" {
			chunk, _, _, hasMore, _ := sliceRunesWithLineBreak(diffRes.Unified, 0, 3000)
			res["diff"] = chunk
			if hasMore {
				res["diffTruncated"] = true
			}
		}
	}
	return res
}

func sliceDiffForMCP(d agentNoteDiffResult, offset, limit int) map[string]any {
	if offset < 0 {
		offset = 0
	}
	chunk, total, returned, hasMore, nextOffset := sliceRunesWithLineBreak(d.Diff, offset, limit)
	out := map[string]any{
		"noteId":        d.NoteID,
		"fromVersion":   d.FromVersion,
		"toVersion":     d.ToVersion,
		"fromHistoryId": d.FromHistoryID,
		"toHistoryId":   d.ToHistoryID,
		"fromSource":    d.FromSource,
		"toSource":      d.ToSource,
		"fromTime":      d.FromTime,
		"toTime":        d.ToTime,
		"titleChanged":  d.TitleChanged,
		"oldTitle":      d.OldTitle,
		"newTitle":      d.NewTitle,
		"identical":     d.Identical,
		"addedLines":    d.AddedLines,
		"removedLines":  d.RemovedLines,
		"hunkCount":     d.HunkCount,
		"diff":          chunk,
		"totalChars":    total,
		"offset":        offset,
		"returnedChars": returned,
		"hasMore":       hasMore,
	}
	if hasMore {
		out["nextOffset"] = nextOffset
	}
	return out
}

func (a *app) execMCPTool(p agentPrincipal, name string, args map[string]any) (any, error) {
	str := func(k string) string { s, _ := args[k].(string); return s }
	strOrInt := func(k string) string {
		switch v := args[k].(type) {
		case string:
			return v
		case float64:
			return strconv.FormatInt(int64(v), 10)
		default:
			return ""
		}
	}
	strPtr := func(k string) *string {
		if v, ok := args[k].(string); ok {
			return &v
		}
		return nil
	}
	boolVal := func(k string, def bool) bool {
		if v, ok := args[k].(bool); ok {
			return v
		}
		return def
	}
	boolPtr := func(k string) *bool {
		if v, ok := args[k].(bool); ok {
			return &v
		}
		return nil
	}
	intVal := func(k string, def int) int {
		if f, ok := args[k].(float64); ok {
			return int(f)
		}
		return def
	}
	int64Ptr := func(k string) *int64 {
		switch v := args[k].(type) {
		case float64:
			n := int64(v)
			return &n
		case string:
			if n, err := strconv.ParseInt(strings.TrimSpace(v), 10, 64); err == nil {
				return &n
			}
		}
		return nil
	}
	parseEdits := func() ([]noteTextEdit, error) {
		rawList, ok := args["edits"].([]any)
		if !ok || len(rawList) == 0 {
			return nil, bad("edits 必须为非空数组，每项包含 oldText 和 newText")
		}
		edits := make([]noteTextEdit, 0, len(rawList))
		for _, item := range rawList {
			m, ok := item.(map[string]any)
			if !ok {
				return nil, bad("edits 数组元素格式错误")
			}
			oldText, hasOld := m["oldText"].(string)
			if !hasOld {
				oldText, hasOld = m["old_text"].(string)
			}
			newText, hasNew := m["newText"].(string)
			if !hasNew {
				newText, hasNew = m["new_text"].(string)
			}
			if !hasOld || !hasNew {
				return nil, bad("每处 edit 必须同时提供字符串字段 oldText 和 newText")
			}
			edits = append(edits, noteTextEdit{OldText: oldText, NewText: newText})
		}
		return edits, nil
	}

	require := func(scope string) error {
		if !p.hasScope(scope) {
			return apiError{403, "当前密钥缺少 " + scope + " 权限"}
		}
		return nil
	}

	switch name {
	case "list_folders":
		if e := require("read"); e != nil {
			return nil, e
		}
		return a.agentListFolders(p)
	case "list_notes":
		if e := require("read"); e != nil {
			return nil, e
		}
		return a.agentListNotes(p, str("query"), str("folder"), intVal("limit", 30))
	case "search_notes":
		if e := require("read"); e != nil {
			return nil, e
		}
		return a.agentListNotes(p, str("query"), str("folder"), intVal("limit", 20))
	case "read_note":
		if e := require("read"); e != nil {
			return nil, e
		}
		note, err := a.agentReadNoteAt(p, str("id"), strOrInt("version"), str("historyId"))
		if err != nil {
			return nil, err
		}
		if q := strings.TrimSpace(str("query")); q != "" {
			return searchNoteInMCP(note, q, intVal("limit", 5)), nil
		}
		if tail := intVal("tail", 0); tail > 0 {
			return sliceNoteTailForMCP(note, tail), nil
		}
		return sliceNoteForMCP(note, intVal("offset", 0), intVal("limit", 4500)), nil
	case "list_note_history":
		if e := require("read"); e != nil {
			return nil, e
		}
		return a.agentListNoteHistory(p, str("id"), intVal("limit", 20))
	case "diff_note":
		if e := require("read"); e != nil {
			return nil, e
		}
		d, err := a.agentDiffNote(p, str("id"), strOrInt("from"), strOrInt("to"), intVal("context", -1))
		if err != nil {
			return nil, err
		}
		return sliceDiffForMCP(d, intVal("offset", 0), intVal("limit", 4500)), nil
	case "create_note":
		if e := require("write"); e != nil {
			return nil, e
		}
		created, err := a.agentCreateNote(p, str("title"), str("markdown"), str("folderId"), str("folder"), boolVal("pinned", false), boolVal("starred", false))
		if err != nil {
			return nil, err
		}
		return mcpWriteReceipt(agentNoteWriteOutcome{Detail: created}, false), nil
	case "edit_note":
		if e := require("write"); e != nil {
			return nil, e
		}
		edits, err := parseEdits()
		if err != nil {
			return nil, err
		}
		out, err := a.agentEditNote(p, str("id"), edits, int64Ptr("expectedVersion"))
		if err != nil {
			return nil, err
		}
		return mcpWriteReceipt(out, true), nil
	case "update_note":
		if e := require("write"); e != nil {
			return nil, e
		}
		out, err := a.agentUpdateNoteWithOutcome(p, str("id"), notePatch{
			Title:           strPtr("title"),
			Markdown:        strPtr("markdown"),
			FolderID:        strPtr("folderId"),
			Folder:          strPtr("folder"),
			Pinned:          boolPtr("pinned"),
			Starred:         boolPtr("starred"),
			ExpectedVersion: int64Ptr("expectedVersion"),
		})
		if err != nil {
			return nil, err
		}
		return mcpWriteReceipt(out, true), nil
	case "append_to_note":
		if e := require("write"); e != nil {
			return nil, e
		}
		out, err := a.agentAppendNoteWithOutcome(p, str("id"), str("markdown"), boolVal("timestamp", false))
		if err != nil {
			return nil, err
		}
		return mcpWriteReceipt(out, true), nil
	case "append_daily_diary":
		if e := require("write"); e != nil {
			return nil, e
		}
		out, err := a.agentAppendDiaryWithOutcome(p, str("markdown"), str("date"), str("folder"), boolVal("timestamp", true))
		if err != nil {
			return nil, err
		}
		return mcpWriteReceipt(out, true), nil
	case "trash_note":
		if e := require("write"); e != nil {
			return nil, e
		}
		if e := a.agentSoftDelete(p, "note", str("id")); e != nil {
			return nil, e
		}
		return map[string]any{"ok": true, "trashed": true}, nil
	case "list_todos":
		if e := require("read"); e != nil {
			return nil, e
		}
		doneFilter := str("done")
		if doneFilter == "" {
			doneFilter = "false"
		}
		if doneFilter == "all" {
			doneFilter = ""
		}
		return a.agentListTodos(p, doneFilter, str("query"), str("folder"), intVal("limit", 50))
	case "create_todo":
		if e := require("todo"); e != nil {
			return nil, e
		}
		return a.agentCreateTodo(p, str("title"), str("note"), str("folderId"), str("folder"), boolVal("pinned", false))
	case "update_todo":
		if e := require("todo"); e != nil {
			return nil, e
		}
		return a.agentUpdateTodo(p, str("id"), todoPatch{
			Title:    strPtr("title"),
			Note:     strPtr("note"),
			Done:     boolPtr("done"),
			FolderID: strPtr("folderId"),
			Folder:   strPtr("folder"),
			Pinned:   boolPtr("pinned"),
		})
	case "complete_todo":
		if e := require("todo"); e != nil {
			return nil, e
		}
		d := boolVal("done", true)
		return a.agentUpdateTodo(p, str("id"), todoPatch{Done: &d})
	case "trash_todo":
		if e := require("todo"); e != nil {
			return nil, e
		}
		if e := a.agentSoftDelete(p, "todo", str("id")); e != nil {
			return nil, e
		}
		return map[string]any{"ok": true, "trashed": true}, nil
	default:
		return nil, apiError{404, "未知工具：" + name}
	}
}
