package plugins

// InstallerTool mirrors the JSON shape of internal/installer.InstallerTool
// (plus pluginId). The manager exposes plugin tools in this wire form so the
// api layer can convert them to installer.InstallerTool without an import
// cycle (internal/installer must not import internal/plugins).
type InstallerTool struct {
	ID          string `json:"id"`
	PluginID    string `json:"pluginId"`
	Name        string `json:"name"`
	Tagline     string `json:"tagline"`
	Description string `json:"description"`
	Category    string `json:"category"`
	Icon        string `json:"icon"`
	Color       string `json:"color"`
	Bin         string `json:"bin"`
	VersionCmd  string `json:"versionCmd"`
	Method      string `json:"method"`
	Pkg         string `json:"pkg"`
	Featured    bool   `json:"featured,omitempty"`
	NeedsNode   bool   `json:"needsNode,omitempty"`
	NeedsSudo   bool   `json:"needsSudo,omitempty"`
	Eta         string `json:"eta"`
	Note        string `json:"note,omitempty"`
}

// InstallerTools returns the tools contributed by enabled plugins in the
// installer wire shape (with PluginID identifying the contributing plugin).
func (m *Manager) InstallerTools() []InstallerTool {
	cs := m.ToolContributions()
	out := make([]InstallerTool, 0, len(cs))
	for _, c := range cs {
		out = append(out, InstallerTool{
			ID:          c.ID,
			PluginID:    c.PluginID,
			Name:        c.Name,
			Tagline:     c.Tagline,
			Description: c.Description,
			Category:    c.Category,
			Icon:        c.Icon,
			Color:       c.Color,
			Bin:         c.Bin,
			VersionCmd:  c.VersionCmd,
			Method:      c.Method,
			Pkg:         c.Pkg,
			Featured:    c.Featured,
			NeedsNode:   c.NeedsNode,
			NeedsSudo:   c.NeedsSudo,
			Eta:         c.Eta,
			Note:        c.Note,
		})
	}
	return out
}
