package main

import (
	"strings"
	"time"
)

type agentNoteSummary struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	Excerpt   string `json:"excerpt"`
	FolderID  string `json:"folderId"`
	Folder    string `json:"folder"`
	Pinned    bool   `json:"pinned"`
	Starred   bool   `json:"starred"`
	UpdatedAt string `json:"updatedAt"`
	Version   int64  `json:"version"`
}

type agentNoteDetail struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	Markdown  string `json:"markdown"`
	FolderID  string `json:"folderId"`
	Folder    string `json:"folder"`
	Pinned    bool   `json:"pinned"`
	Starred   bool   `json:"starred"`
	UpdatedAt string `json:"updatedAt"`
	Version   int64  `json:"version"`
}

func (a *app) agentListNotes(p agentPrincipal, query, folderFilter string, limit int) ([]agentNoteSummary, error) {
	if limit <= 0 || limit > 100 {
		limit = 30
	}
	byID, _, e := a.agentFolderMap(p.User.ID)
	if e != nil {
		return nil, e
	}
	targetFolder := ""
	hasFolderFilter := false
	if strings.TrimSpace(folderFilter) != "" {
		hasFolderFilter = true
		if _, ok := byID[folderFilter]; ok {
			targetFolder = folderFilter
		} else {
			resolved, err := a.agentResolveFolder(p, "note", "", folderFilter)
			if err != nil {
				return nil, err
			}
			targetFolder = resolved
		}
		if !p.folderAllowed(targetFolder) {
			return nil, apiError{403, "当前密钥无权访问该文件夹"}
		}
	}

	rows, e := a.db.Query(
		"SELECT id,kind,version,updated,deleted,payload FROM records WHERE user_id=? AND kind='note' AND deleted IS NULL AND COALESCE(json_extract(payload,'$.purged'),0)=0 ORDER BY updated DESC",
		p.User.ID,
	)
	if e != nil {
		return nil, e
	}
	defer rows.Close()

	q := strings.ToLower(strings.TrimSpace(query))
	out := []agentNoteSummary{}
	for rows.Next() {
		v, e := scanRecord(rows)
		if e != nil {
			return nil, e
		}
		fid := stringValue(v.Value, "folderId")
		if !p.folderAllowed(fid) {
			continue
		}
		if hasFolderFilter && fid != targetFolder {
			continue
		}
		title := stringValue(v.Value, "title")
		plain := stringValue(v.Value, "plainText")
		if plain == "" {
			plain = docPlainText(v.Value["content"])
		}
		if q != "" {
			if !strings.Contains(strings.ToLower(title), q) && !strings.Contains(strings.ToLower(plain), q) {
				continue
			}
		}
		excerpt := strings.TrimSpace(plain)
		if rs := []rune(excerpt); len(rs) > 160 {
			excerpt = string(rs[:160]) + "…"
		}
		out = append(out, agentNoteSummary{
			ID:        v.ID,
			Title:     title,
			Excerpt:   excerpt,
			FolderID:  fid,
			Folder:    folderDisplayName(byID, fid),
			Pinned:    boolValue(v.Value, "pinned"),
			Starred:   boolValue(v.Value, "starred"),
			UpdatedAt: v.UpdatedAt,
			Version:   v.Version,
		})
		if len(out) >= limit {
			break
		}
	}
	return out, rows.Err()
}

func (a *app) agentReadNote(p agentPrincipal, id string) (agentNoteDetail, error) {
	byID, _, e := a.agentFolderMap(p.User.ID)
	if e != nil {
		return agentNoteDetail{}, e
	}
	v, e := scanRecord(a.db.QueryRow(
		"SELECT id,kind,version,updated,deleted,payload FROM records WHERE user_id=? AND id=? AND kind='note' AND deleted IS NULL",
		p.User.ID, id,
	))
	if e != nil {
		return agentNoteDetail{}, apiError{404, "备忘不存在"}
	}
	fid := stringValue(v.Value, "folderId")
	if !p.folderAllowed(fid) {
		return agentNoteDetail{}, apiError{403, "当前密钥无权访问该文件夹中的备忘"}
	}
	return noteDetail(id, fid, folderDisplayName(byID, fid), v), nil
}
func noteDetail(id, fid, folder string, v record) agentNoteDetail {
	return agentNoteDetail{
		ID:        id,
		Title:     stringValue(v.Value, "title"),
		Markdown:  noteMarkdown(v),
		FolderID:  fid,
		Folder:    folder,
		Pinned:    boolValue(v.Value, "pinned"),
		Starred:   boolValue(v.Value, "starred"),
		UpdatedAt: v.UpdatedAt,
		Version:   v.Version,
	}
}

func (a *app) agentCreateNote(p agentPrincipal, title, md, folderID, folderName string, pinned, starred bool) (agentNoteDetail, error) {
	title = strings.TrimSpace(title)
	if len([]rune(title)) > 500 {
		return agentNoteDetail{}, bad("标题最多 500 字")
	}
	fid, e := a.agentResolveFolder(p, "note", folderID, folderName)
	if e != nil {
		return agentNoteDetail{}, e
	}
	doc := markdownToDoc(md)
	plain := docPlainText(doc)
	stamp := now()
	v := record{
		ID:   randomID(),
		Kind: "note",
		Value: map[string]any{
			"title":     title,
			"content":   doc,
			"plainText": plain,
			"folderId":  fid,
			"pinned":    pinned,
			"starred":   starred,
			"sort":      time.Now().UnixMilli(),
			"createdAt": stamp,
		},
	}

	a.mu.Lock()
	defer a.mu.Unlock()
	tx, e := a.db.Begin()
	if e != nil {
		return agentNoteDetail{}, e
	}
	defer tx.Rollback()
	if e = validRecord(tx, p.User.ID, v); e != nil {
		return agentNoteDetail{}, e
	}
	v, e = writeRecord(tx, p.User.ID, v)
	if e != nil {
		return agentNoteDetail{}, e
	}
	if e = a.recordNoteHistory(tx, p.User.ID, v, agentHistorySource(p)); e != nil {
		return agentNoteDetail{}, e
	}
	if e = tx.Commit(); e != nil {
		return agentNoteDetail{}, e
	}
	byID, _, _ := a.agentFolderMap(p.User.ID)
	return agentNoteDetail{
		ID:        v.ID,
		Title:     title,
		Markdown:  docToMarkdown(doc),
		FolderID:  fid,
		Folder:    folderDisplayName(byID, fid),
		Pinned:    pinned,
		Starred:   starred,
		UpdatedAt: v.UpdatedAt,
		Version:   v.Version,
	}, nil
}

type notePatch struct {
	Title    *string `json:"title"`
	Markdown *string `json:"markdown"`
	FolderID *string `json:"folderId"`
	Folder   *string `json:"folder"`
	Pinned   *bool   `json:"pinned"`
	Starred  *bool   `json:"starred"`
}

func (a *app) agentUpdateNote(p agentPrincipal, id string, patch notePatch) (agentNoteDetail, error) {
	var resolvedFolder *string
	if patch.FolderID != nil || patch.Folder != nil {
		fidIn, nameIn := "", ""
		if patch.FolderID != nil {
			fidIn = *patch.FolderID
		}
		if patch.Folder != nil {
			nameIn = *patch.Folder
		}
		fid, e := a.agentResolveFolder(p, "note", fidIn, nameIn)
		if e != nil {
			return agentNoteDetail{}, e
		}
		resolvedFolder = &fid
	}

	a.mu.Lock()
	defer a.mu.Unlock()
	tx, e := a.db.Begin()
	if e != nil {
		return agentNoteDetail{}, e
	}
	defer tx.Rollback()
	v, e := getRecord(tx, p.User.ID, id)
	if e != nil || v.Kind != "note" || v.DeletedAt != nil || boolValue(v.Value, "purged") {
		return agentNoteDetail{}, apiError{404, "备忘不存在"}
	}
	if !p.folderAllowed(stringValue(v.Value, "folderId")) {
		return agentNoteDetail{}, apiError{403, "当前密钥无权修改该文件夹中的备忘"}
	}
	if patch.Title != nil {
		t := strings.TrimSpace(*patch.Title)
		if len([]rune(t)) > 500 {
			return agentNoteDetail{}, bad("标题最多 500 字")
		}
		v.Value["title"] = t
	}
	if patch.Markdown != nil {
		doc := markdownToDoc(*patch.Markdown)
		v.Value["content"] = doc
		v.Value["plainText"] = docPlainText(doc)
	}
	if resolvedFolder != nil {
		v.Value["folderId"] = *resolvedFolder
	}
	if patch.Pinned != nil {
		v.Value["pinned"] = *patch.Pinned
	}
	if patch.Starred != nil {
		v.Value["starred"] = *patch.Starred
	}
	if e = validRecord(tx, p.User.ID, v); e != nil {
		return agentNoteDetail{}, e
	}
	v, e = writeRecord(tx, p.User.ID, v)
	if e != nil {
		return agentNoteDetail{}, e
	}
	if e = a.recordNoteHistory(tx, p.User.ID, v, agentHistorySource(p)); e != nil {
		return agentNoteDetail{}, e
	}
	if e = tx.Commit(); e != nil {
		return agentNoteDetail{}, e
	}
	byID, _, _ := a.agentFolderMap(p.User.ID)
	fid := stringValue(v.Value, "folderId")
	return agentNoteDetail{
		ID:        v.ID,
		Title:     stringValue(v.Value, "title"),
		Markdown:  docToMarkdown(v.Value["content"]),
		FolderID:  fid,
		Folder:    folderDisplayName(byID, fid),
		Pinned:    boolValue(v.Value, "pinned"),
		Starred:   boolValue(v.Value, "starred"),
		UpdatedAt: v.UpdatedAt,
		Version:   v.Version,
	}, nil
}

func (a *app) agentAppendNote(p agentPrincipal, id, md string, addTimestamp bool) (agentNoteDetail, error) {
	md = strings.TrimSpace(md)
	if md == "" {
		return agentNoteDetail{}, bad("追加内容不能为空")
	}
	if addTimestamp {
		md = "**" + time.Now().In(shanghaiTZ).Format("15:04") + "**\n" + md
	}

	a.mu.Lock()
	defer a.mu.Unlock()
	tx, e := a.db.Begin()
	if e != nil {
		return agentNoteDetail{}, e
	}
	defer tx.Rollback()
	v, e := getRecord(tx, p.User.ID, id)
	if e != nil || v.Kind != "note" || v.DeletedAt != nil || boolValue(v.Value, "purged") {
		return agentNoteDetail{}, apiError{404, "备忘不存在"}
	}
	if !p.folderAllowed(stringValue(v.Value, "folderId")) {
		return agentNoteDetail{}, apiError{403, "当前密钥无权修改该文件夹中的备忘"}
	}
	merged := appendMarkdownToDoc(v.Value["content"], md)
	v.Value["content"] = merged
	v.Value["plainText"] = docPlainText(merged)
	v, e = writeRecord(tx, p.User.ID, v)
	if e != nil {
		return agentNoteDetail{}, e
	}
	if e = a.recordNoteHistory(tx, p.User.ID, v, agentHistorySource(p)); e != nil {
		return agentNoteDetail{}, e
	}
	if e = tx.Commit(); e != nil {
		return agentNoteDetail{}, e
	}
	byID, _, _ := a.agentFolderMap(p.User.ID)
	fid := stringValue(v.Value, "folderId")
	return agentNoteDetail{
		ID:        v.ID,
		Title:     stringValue(v.Value, "title"),
		Markdown:  docToMarkdown(v.Value["content"]),
		FolderID:  fid,
		Folder:    folderDisplayName(byID, fid),
		Pinned:    boolValue(v.Value, "pinned"),
		Starred:   boolValue(v.Value, "starred"),
		UpdatedAt: v.UpdatedAt,
		Version:   v.Version,
	}, nil
}

func (a *app) agentAppendDiary(p agentPrincipal, md, dateStr, folderName string, addTimestamp bool) (agentNoteDetail, error) {
	md = strings.TrimSpace(md)
	if md == "" {
		return agentNoteDetail{}, bad("日记内容不能为空")
	}
	if strings.TrimSpace(dateStr) == "" {
		dateStr = time.Now().In(shanghaiTZ).Format("2006-01-02")
	}
	if len([]rune(dateStr)) > 40 {
		return agentNoteDetail{}, bad("日期标题过长")
	}
	// Resolve target folder: explicit folderName > existing "日记" folder (if allowed) > default/first allowed folder.
	fid := ""
	if strings.TrimSpace(folderName) != "" {
		var err error
		fid, err = a.agentResolveFolder(p, "note", "", folderName)
		if err != nil {
			return agentNoteDetail{}, err
		}
	} else {
		_, list, _ := a.agentFolderMap(p.User.ID)
		foundDiary := false
		for _, f := range list {
			if f.Module == "note" && (f.Name == "日记" || strings.EqualFold(f.Name, "diary")) && p.folderAllowed(f.ID) {
				fid = f.ID
				foundDiary = true
				break
			}
		}
		if !foundDiary {
			var err error
			fid, err = a.agentResolveFolder(p, "note", "", "")
			if err != nil {
				return agentNoteDetail{}, err
			}
		}
	}

	// Look for an existing note with title == dateStr in allowed folders (preferring fid).
	var existingID string
	rows, e := a.db.Query(
		"SELECT id,kind,version,updated,deleted,payload FROM records WHERE user_id=? AND kind='note' AND deleted IS NULL AND json_extract(payload,'$.title')=? ORDER BY updated DESC",
		p.User.ID, dateStr,
	)
	if e != nil {
		return agentNoteDetail{}, e
	}
	for rows.Next() {
		v, err := scanRecord(rows)
		if err != nil {
			continue
		}
		rfid := stringValue(v.Value, "folderId")
		if !p.folderAllowed(rfid) {
			continue
		}
		if existingID == "" || rfid == fid {
			existingID = v.ID
			if rfid == fid {
				break
			}
		}
	}
	rows.Close()

	if existingID != "" {
		return a.agentAppendNote(p, existingID, md, addTimestamp)
	}
	body := md
	if addTimestamp {
		body = "**" + time.Now().In(shanghaiTZ).Format("15:04") + "**\n" + md
	}
	return a.agentCreateNote(p, dateStr, body, fid, "", false, false)
}

var shanghaiTZ = time.FixedZone("CST", 8*3600)
