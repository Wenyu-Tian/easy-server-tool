// Package cli implements the local `nebula` CLI subcommands for NEBULA Deploy:
// pack (local build + verification + bundle), deploy, status, logs, rollback,
// recover, list_apps, bind_domain, db_*, install-ai, doctor, login, link.
package cli

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// LocalConfig is ~/.nebula/deploy.json.
type LocalConfig struct {
	Version      int    `json:"version"`
	ServerURL    string `json:"serverUrl"`
	Token        string `json:"token"`
	DefaultAppID string `json:"defaultAppId,omitempty"`
}

func homeDir() string {
	if h := strings.TrimSpace(os.Getenv("HOME")); h != "" {
		return h
	}
	h, _ := os.UserHomeDir()
	return h
}

func configPath() string {
	if p := strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_CONFIG")); p != "" {
		return p
	}
	return filepath.Join(homeDir(), ".nebula", "deploy.json")
}

func loadConfig() (*LocalConfig, error) {
	raw, err := os.ReadFile(configPath())
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	var c LocalConfig
	if err := json.Unmarshal(raw, &c); err != nil {
		return nil, fmt.Errorf("配置文件 %s 不是合法 JSON", configPath())
	}
	if c.ServerURL == "" || c.Token == "" {
		return nil, nil
	}
	return &c, nil
}

func saveConfig(c *LocalConfig) error {
	if c.Version == 0 {
		c.Version = 1
	}
	p := configPath()
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return err
	}
	raw, _ := json.MarshalIndent(c, "", "  ")
	return os.WriteFile(p, raw, 0o600)
}

// resolveServer returns server URL/token from flags, env or config.
func resolveServer(flagServer, flagToken string) (string, string, error) {
	server := strings.TrimSpace(flagServer)
	token := strings.TrimSpace(flagToken)
	if server == "" {
		server = strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_SERVER"))
	}
	if token == "" {
		token = strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_TOKEN"))
	}
	if server == "" || token == "" {
		if c, err := loadConfig(); err == nil && c != nil {
			if server == "" {
				server = c.ServerURL
			}
			if token == "" {
				token = c.Token
			}
		}
	}
	if server == "" || token == "" {
		return "", "", errors.New("未配置服务器或令牌：请先运行 nebula login --server URL --token ndt_...，或设置 NEBULA_DEPLOY_SERVER / NEBULA_DEPLOY_TOKEN")
	}
	server = strings.TrimRight(server, "/")
	return server, token, nil
}
