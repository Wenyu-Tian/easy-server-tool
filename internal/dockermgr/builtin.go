package dockermgr

import (
	"net/http"

	"github.com/nebula-console/nebula/internal/plugins/builtin"
)

// Built-in plugin manifest + native handler registration.
func init() {
	builtin.Register(builtin.Definition{
		ID:          "docker-manager",
		Name:        "Docker",
		Version:     "1.0.0",
		Description: "Docker 可视化管理：容器 / 镜像 / 网络 / 卷的查看与常用运维操作（启停重启、运行容器、查看日志与实时资源、拉取与删除镜像、管理网络与卷），全部经 SSH 调用目标主机 docker CLI。",
		Author:      "Nebula Console",
		Homepage:    "https://www.docker.com/",
		Icon:        "Container",
		Color:       "#2496ed",
		Category:    "ops",
		Permissions: []string{"hosts:read", "api:proxy", "notifications"},
		Backend:     &builtin.Backend{Mode: "native"},
		Contributes: builtin.Contributes{
			Panels: []builtin.Panel{
				{ID: "docker-manager", Title: "Docker", Icon: "Container", Type: "native", Entry: "DockerManagerPanel", Order: 67, Description: "容器 / 镜像 / 网络 / 卷 可视化管理", Category: "web"},
			},
			// 注意：不贡献 tools —— 软件中心已内置 docker 工具（installer 工具 id "docker"），
			// 插件工具 id 冲突会被 manager 拒绝（reservedTools）。
		},
	})
	builtin.RegisterNative("docker-manager", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		NewHandler(builtin.GetDeps()).ServeHTTP(w, r)
	}))
}
