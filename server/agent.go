package main

import (
	"sort"
	"strings"
)

type agentFolder struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Module string `json:"module"`
	Color  string `json:"color,omitempty"`
}

func (a *app) agentFolderMap(uid string) (map[string]agentFolder, []agentFolder, error) {
	rows, e := a.db.Query("SELECT id,kind,version,updated,deleted,payload FROM records WHERE user_id=? AND kind='folder' AND deleted IS NULL", uid)
	if e != nil {
		return nil, nil, e
	}
	defer rows.Close()
	byID := map[string]agentFolder{}
	list := []agentFolder{}
	for rows.Next() {
		v, e := scanRecord(rows)
		if e != nil {
			return nil, nil, e
		}
		f := agentFolder{
			ID:     v.ID,
			Name:   stringValue(v.Value, "name"),
			Module: stringValue(v.Value, "module"),
			Color:  stringValue(v.Value, "color"),
		}
		byID[f.ID] = f
		list = append(list, f)
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].Module != list[j].Module {
			return list[i].Module < list[j].Module
		}
		return list[i].Name < list[j].Name
	})
	return byID, list, rows.Err()
}

func (a *app) agentResolveFolder(p agentPrincipal, module, folderID, folderName string) (string, error) {
	byID, list, e := a.agentFolderMap(p.User.ID)
	if e != nil {
		return "", e
	}
	if folderID != "" {
		f, ok := byID[folderID]
		if !ok || f.Module != module {
			return "", bad("指定的文件夹不存在")
		}
		if !p.folderAllowed(folderID) {
			return "", apiError{403, "当前密钥无权访问该文件夹"}
		}
		return folderID, nil
	}
	name := strings.TrimSpace(folderName)
	if name == "" || name == "默认" {
		if name == "默认" {
			if !p.folderAllowed("") {
				return "", apiError{403, "当前密钥无权访问默认文件夹"}
			}
			return "", nil
		}
		if len(p.FolderIDs) > 0 {
			for _, allowed := range p.FolderIDs {
				if allowed == "" {
					return "", nil
				}
				if f, ok := byID[allowed]; ok && f.Module == module {
					return allowed, nil
				}
			}
			return "", apiError{403, "当前密钥未授权该模块的任何文件夹"}
		}
		return "", nil
	}
	for _, f := range list {
		if f.Module == module && strings.EqualFold(strings.TrimSpace(f.Name), name) {
			if !p.folderAllowed(f.ID) {
				return "", apiError{403, "当前密钥无权访问该文件夹"}
			}
			return f.ID, nil
		}
	}
	return "", bad("找不到名为「" + name + "」的文件夹")
}

func folderDisplayName(byID map[string]agentFolder, id string) string {
	if id == "" {
		return "默认"
	}
	if f, ok := byID[id]; ok && f.Name != "" {
		return f.Name
	}
	return "默认"
}

func (a *app) agentListFolders(p agentPrincipal) ([]agentFolder, error) {
	_, list, e := a.agentFolderMap(p.User.ID)
	if e != nil {
		return nil, e
	}
	out := []agentFolder{}
	if p.folderAllowed("") {
		out = append(out, agentFolder{ID: "", Name: "默认", Module: "note"})
		out = append(out, agentFolder{ID: "", Name: "默认", Module: "todo"})
	}
	for _, f := range list {
		if p.folderAllowed(f.ID) {
			out = append(out, f)
		}
	}
	return out, nil
}

func (a *app) agentSoftDelete(p agentPrincipal, kind, id string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	tx, e := a.db.Begin()
	if e != nil {
		return e
	}
	defer tx.Rollback()
	v, e := getRecord(tx, p.User.ID, id)
	if e != nil || v.Kind != kind || v.DeletedAt != nil || boolValue(v.Value, "purged") {
		return apiError{404, "记录不存在"}
	}
	if !p.folderAllowed(stringValue(v.Value, "folderId")) {
		return apiError{403, "当前密钥无权操作该文件夹中的记录"}
	}
	s := now()
	v.DeletedAt = &s
	if _, e = writeRecord(tx, p.User.ID, v); e != nil {
		return e
	}
	return tx.Commit()
}
