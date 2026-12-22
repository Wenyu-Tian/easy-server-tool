// Package cli implements the local `nebula` CLI subcommands for NEBULA Deploy:
// pack (local build + verification + bundle), deploy, status, logs, rollback,
// recover, list_apps, bind_domain, db_*, install-ai, doctor, login, link and the
// v1 extensions (versions, preheat, token, webhook, project, batch, domain, mcp,
// admin, deploy-admin-init).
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
	// AdminToken is an optional host Console API token (nb_..., created in
	// NEBULA Console → 账户/API 令牌). It is only needed for Consosle-level CLI
	// commands (token/webhook/project/batch/db external register). It is never
	// required for Agent API commands.
	AdminToken string `json:"adminToken,omitempty"`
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

// loadAnyConfig loads the config file even when token/server are incomplete
// (used to read adminToken / defaultAppId).
func loadAnyConfig() *LocalConfig {
	raw, err := os.ReadFile(configPath())
	if err != nil {
		return nil
	}
	var c LocalConfig
	if json.Unmarshal(raw, &c) != nil {
		return nil
	}
	return &c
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
		return "", "", errNotConfigured("")
	}
	server = strings.TrimRight(server, "/")
	return server, token, nil
}

// resolveAdminToken returns the optional host Console API token (nb_...).
// It never fails: empty means "try without auth header" (works when the
// console auth is disabled or when only agent commands are used).
func resolveAdminToken(flagToken string) string {
	for _, v := range []string{flagToken, os.Getenv("NEBULA_DEPLOY_ADMIN_TOKEN"), os.Getenv("NEBULA_CONSOLE_ADMIN_TOKEN"), os.Getenv("NEBULA_CONSOLE_TOKEN")} {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	if c := loadAnyConfig(); c != nil && c.AdminToken != "" {
		return c.AdminToken
	}
	return ""
}
