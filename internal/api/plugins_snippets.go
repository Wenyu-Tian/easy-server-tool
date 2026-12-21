package api

import (
	"encoding/json"
	"net/http"
	"strings"

	"github.com/nebula-console/nebula/internal/models"
)

const pluginSnippetPrefix = "plugin:"

// isPluginSnippetID reports whether id belongs to a read-only plugin-contributed snippet.
func isPluginSnippetID(id string) bool {
	return strings.HasPrefix(id, pluginSnippetPrefix)
}

// pluginSnippetsView converts enabled plugins' snippet contributions into the
// Snippet wire shape, marked with fromPlugin/readOnly so the UI can render
// them as read-only entries and reject edits.
func (s *Server) pluginSnippetsView() []map[string]any {
	if s.plugins == nil {
		return []map[string]any{}
	}
	cs := s.plugins.SnippetContributions()
	out := make([]map[string]any, 0, len(cs))
	for _, c := range cs {
		tags := c.Tags
		if tags == nil {
			tags = []string{}
		}
		out = append(out, map[string]any{
			"id":          c.ID,
			"name":        c.Name,
			"command":     c.Command,
			"description": c.Description,
			"category":    c.Category,
			"tags":        tags,
			"appendEnter": false,
			"actionMode":  "insert",
			"createdAt":   "",
			"updatedAt":   "",
			"fromPlugin":  c.FromPlugin,
			"pluginName":  c.PluginName,
			"readOnly":    true,
		})
	}
	return out
}

// respondPluginSnippetReadOnly writes a Chinese 400 error when a mutating
// snippet endpoint targets a plugin-contributed (read-only) snippet.
func (s *Server) rejectPluginSnippetMutation(w http.ResponseWriter, id string) bool {
	if !isPluginSnippetID(id) {
		return false
	}
	writeErr(w, 400, "插件贡献的快捷命令为只读，请在插件管理中禁用或卸载对应插件")
	return true
}

// pluginSnippetByID returns the contribution for a plugin snippet id, if any.
func (s *Server) pluginSnippetByID(id string) (map[string]any, bool) {
	if s.plugins == nil || !isPluginSnippetID(id) {
		return nil, false
	}
	for _, m := range s.pluginSnippetsView() {
		if m["id"] == id {
			return m, true
		}
	}
	return nil, false
}

var _ = json.Marshal
var _ = models.Snippet{}
