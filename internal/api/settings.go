package api

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
)

// maxSettingsBodyBytes 限制 /api/settings 请求体大小（16KB）。
const maxSettingsBodyBytes = 16 << 10

// handleGetSettings 返回持久化的全部设置（含 recordingEnabled 默认值）。
func (s *Server) handleGetSettings(w http.ResponseWriter, r *http.Request) {
	s.DB.Lock()
	defer s.DB.Unlock()
	settings := s.DB.GetSettings()
	if settings == nil {
		settings = map[string]any{}
	}
	writeJSON(w, 200, map[string]any{"settings": settings})
}

// handleUpdateSettings 合并持久化设置补丁。
// 接受任意 JSON 对象；顶层键覆盖合并，若 patch 与现有值均为对象（如 terminal）则做一层嵌套合并，
// 避免局部更新（例如仅传 {terminal:{fontSize:18}}）时丢失同级的其它字段。
func (s *Server) handleUpdateSettings(w http.ResponseWriter, r *http.Request) {
	if r.Body == nil {
		writeErr(w, 400, "请求体不能为空")
		return
	}
	defer r.Body.Close()
	data, err := io.ReadAll(io.LimitReader(r.Body, maxSettingsBodyBytes+1))
	if err != nil {
		writeErr(w, 400, "读取请求体失败")
		return
	}
	if len(data) > maxSettingsBodyBytes {
		writeErr(w, 413, "请求体过大，设置内容不能超过 16KB")
		return
	}
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 {
		writeErr(w, 400, "请求体不能为空")
		return
	}
	var patch map[string]any
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	if err := dec.Decode(&patch); err != nil || patch == nil {
		writeErr(w, 400, "请求体必须是合法的 JSON 对象")
		return
	}
	// 拒绝尾随的额外 JSON 内容
	if dec.More() {
		writeErr(w, 400, "请求体必须是单个 JSON 对象")
		return
	}

	s.DB.Lock()
	defer s.DB.Unlock()
	cur := s.DB.GetSettings()
	for k, v := range patch {
		if k == "" {
			writeErr(w, 400, "设置键名不能为空")
			return
		}
		if patchObj, ok := v.(map[string]any); ok {
			if curObj, ok2 := cur[k].(map[string]any); ok2 {
				merged := make(map[string]any, len(curObj)+len(patchObj))
				for ck, cv := range curObj {
					merged[ck] = cv
				}
				for pk, pv := range patchObj {
					merged[pk] = pv
				}
				cur[k] = merged
				continue
			}
		}
		cur[k] = v
	}
	updated := s.DB.UpdateSettings(cur)
	writeJSON(w, 200, map[string]any{"settings": updated})
}
