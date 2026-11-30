package main

import (
	"strings"
	"time"
)

type agentTodoItem struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	Note      string `json:"note"`
	Done      bool   `json:"done"`
	DoneAt    string `json:"doneAt,omitempty"`
	FolderID  string `json:"folderId"`
	Folder    string `json:"folder"`
	Pinned    bool   `json:"pinned"`
	UpdatedAt string `json:"updatedAt"`
	Version   int64  `json:"version"`
}

func (a *app) agentListTodos(p agentPrincipal, doneFilter, query, folderFilter string, limit int) ([]agentTodoItem, error) {
	if limit <= 0 || limit > 100 {
		limit = 50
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
			resolved, err := a.agentResolveFolder(p, "todo", "", folderFilter)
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
		"SELECT id,kind,version,updated,deleted,payload FROM records WHERE user_id=? AND kind='todo' AND deleted IS NULL AND COALESCE(json_extract(payload,'$.purged'),0)=0 ORDER BY updated DESC",
		p.User.ID,
	)
	if e != nil {
		return nil, e
	}
	defer rows.Close()

	q := strings.ToLower(strings.TrimSpace(query))
	out := []agentTodoItem{}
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
		done := boolValue(v.Value, "done")
		if doneFilter == "true" && !done {
			continue
		}
		if doneFilter == "false" && done {
			continue
		}
		title := stringValue(v.Value, "title")
		note := stringValue(v.Value, "note")
		if q != "" && !strings.Contains(strings.ToLower(title), q) && !strings.Contains(strings.ToLower(note), q) {
			continue
		}
		out = append(out, agentTodoItem{
			ID:        v.ID,
			Title:     title,
			Note:      note,
			Done:      done,
			DoneAt:    stringValue(v.Value, "doneAt"),
			FolderID:  fid,
			Folder:    folderDisplayName(byID, fid),
			Pinned:    boolValue(v.Value, "pinned"),
			UpdatedAt: v.UpdatedAt,
			Version:   v.Version,
		})
		if len(out) >= limit {
			break
		}
	}
	return out, rows.Err()
}

func (a *app) agentCreateTodo(p agentPrincipal, title, note, folderID, folderName string, pinned bool) (agentTodoItem, error) {
	title = strings.TrimSpace(title)
	if title == "" {
		return agentTodoItem{}, bad("待办标题不能为空")
	}
	if len([]rune(title)) > 500 {
		return agentTodoItem{}, bad("标题最多 500 字")
	}
	fid, e := a.agentResolveFolder(p, "todo", folderID, folderName)
	if e != nil {
		return agentTodoItem{}, e
	}
	stamp := now()
	v := record{
		ID:   randomID(),
		Kind: "todo",
		Value: map[string]any{
			"title":     title,
			"note":      note,
			"done":      false,
			"doneAt":    nil,
			"folderId":  fid,
			"pinned":    pinned,
			"sort":      time.Now().UnixMilli(),
			"createdAt": stamp,
		},
	}

	a.mu.Lock()
	defer a.mu.Unlock()
	tx, e := a.db.Begin()
	if e != nil {
		return agentTodoItem{}, e
	}
	defer tx.Rollback()
	if e = validRecord(tx, p.User.ID, v); e != nil {
		return agentTodoItem{}, e
	}
	v, e = writeRecord(tx, p.User.ID, v)
	if e != nil {
		return agentTodoItem{}, e
	}
	if e = tx.Commit(); e != nil {
		return agentTodoItem{}, e
	}
	byID, _, _ := a.agentFolderMap(p.User.ID)
	return agentTodoItem{
		ID:        v.ID,
		Title:     title,
		Note:      note,
		Done:      false,
		FolderID:  fid,
		Folder:    folderDisplayName(byID, fid),
		Pinned:    pinned,
		UpdatedAt: v.UpdatedAt,
		Version:   v.Version,
	}, nil
}

type todoPatch struct {
	Title    *string `json:"title"`
	Note     *string `json:"note"`
	Done     *bool   `json:"done"`
	FolderID *string `json:"folderId"`
	Folder   *string `json:"folder"`
	Pinned   *bool   `json:"pinned"`
}

func (a *app) agentUpdateTodo(p agentPrincipal, id string, patch todoPatch) (agentTodoItem, error) {
	var resolvedFolder *string
	if patch.FolderID != nil || patch.Folder != nil {
		fidIn, nameIn := "", ""
		if patch.FolderID != nil {
			fidIn = *patch.FolderID
		}
		if patch.Folder != nil {
			nameIn = *patch.Folder
		}
		fid, e := a.agentResolveFolder(p, "todo", fidIn, nameIn)
		if e != nil {
			return agentTodoItem{}, e
		}
		resolvedFolder = &fid
	}

	a.mu.Lock()
	defer a.mu.Unlock()
	tx, e := a.db.Begin()
	if e != nil {
		return agentTodoItem{}, e
	}
	defer tx.Rollback()
	v, e := getRecord(tx, p.User.ID, id)
	if e != nil || v.Kind != "todo" || v.DeletedAt != nil || boolValue(v.Value, "purged") {
		return agentTodoItem{}, apiError{404, "待办不存在"}
	}
	if !p.folderAllowed(stringValue(v.Value, "folderId")) {
		return agentTodoItem{}, apiError{403, "当前密钥无权修改该文件夹中的待办"}
	}
	if patch.Title != nil {
		t := strings.TrimSpace(*patch.Title)
		if len([]rune(t)) > 500 {
			return agentTodoItem{}, bad("标题最多 500 字")
		}
		v.Value["title"] = t
	}
	if patch.Note != nil {
		v.Value["note"] = *patch.Note
	}
	if patch.Done != nil {
		v.Value["done"] = *patch.Done
		if *patch.Done {
			v.Value["doneAt"] = now()
		} else {
			v.Value["doneAt"] = nil
		}
	}
	if resolvedFolder != nil {
		v.Value["folderId"] = *resolvedFolder
	}
	if patch.Pinned != nil {
		v.Value["pinned"] = *patch.Pinned
	}
	if e = validRecord(tx, p.User.ID, v); e != nil {
		return agentTodoItem{}, e
	}
	v, e = writeRecord(tx, p.User.ID, v)
	if e != nil {
		return agentTodoItem{}, e
	}
	if e = tx.Commit(); e != nil {
		return agentTodoItem{}, e
	}
	byID, _, _ := a.agentFolderMap(p.User.ID)
	fid := stringValue(v.Value, "folderId")
	return agentTodoItem{
		ID:        v.ID,
		Title:     stringValue(v.Value, "title"),
		Note:      stringValue(v.Value, "note"),
		Done:      boolValue(v.Value, "done"),
		DoneAt:    stringValue(v.Value, "doneAt"),
		FolderID:  fid,
		Folder:    folderDisplayName(byID, fid),
		Pinned:    boolValue(v.Value, "pinned"),
		UpdatedAt: v.UpdatedAt,
		Version:   v.Version,
	}, nil
}
