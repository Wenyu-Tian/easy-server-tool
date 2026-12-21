package dbmgr

import (
	"net/http"

	"github.com/nebula-console/nebula/internal/plugins/builtin"
)

// Built-in plugin manifest + native handler registration.
func init() {
	builtin.Register(builtin.Definition{
		ID:          "database-manager",
		Name:        "数据库",
		Version:     "1.0.0",
		Description: "MySQL / MariaDB / PostgreSQL 可视化管理：实例检测、数据库与用户管理、表结构浏览、数据分页、SQL 查询控制台（只读保护）、备份与恢复。",
		Author:      "Nebula Console",
		Homepage:    "https://www.postgresql.org/",
		Icon:        "Database",
		Color:       "#22d3ee",
		Category:    "ops",
		Permissions: []string{"hosts:read", "api:proxy", "notifications"},
		Backend:     &builtin.Backend{Mode: "native"},
		Contributes: builtin.Contributes{
			Panels: []builtin.Panel{
				{ID: "database-manager", Title: "数据库", Icon: "Database", Type: "native", Entry: "DatabaseManagerPanel", Order: 70, Description: "PostgreSQL / MySQL · SQL 控制台 · 备份", Category: "data"},
			},
		},
	})
	builtin.RegisterNative("database-manager", func(deps builtin.Deps) http.Handler {
		return NewHandler(deps)
	})
}
