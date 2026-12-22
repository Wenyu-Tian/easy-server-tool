package nebulaedeploy

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/nebula-console/nebula/internal/nebulaedeploy/bundlefmt"
)

// yamlQuote renders a scalar as a YAML double-quoted string (JSON-compatible).
func yamlQuote(s string) string {
	return strconv.Quote(s)
}

// buildManifestYAML renders the declarative manifest.yaml for an app. It
// contains variable names and binding references only — never credentials or
// connection strings — and treats managed and external databases uniformly.
func (a *App) buildManifestYAML(ctx context.Context, app *AppModel, bundle *bundlefmt.Bundle) string {
	var b strings.Builder
	version := app.CurrentVersion
	if version <= 0 && bundle == nil {
		version = 0
	}
	b.WriteString("app:\n")
	b.WriteString("  appId: " + yamlQuote(app.ID) + "\n")
	b.WriteString("  projectId: " + yamlQuote(app.ProjectID) + "\n")
	b.WriteString("  name: " + yamlQuote(app.Name) + "\n")
	b.WriteString("  environment: " + yamlQuote(app.Environment) + "\n")
	b.WriteString("  status: " + yamlQuote(app.Status) + "\n")
	b.WriteString("version: " + strconv.Itoa(version) + "\n")
	stack := app.Stack
	if bundle != nil && bundle.Stack != "" {
		stack = bundle.Stack
	}
	b.WriteString("stack: " + yamlQuote(stack) + "\n")
	if bundle != nil {
		b.WriteString("runtime:\n")
		if len(bundle.Runtime.StartCommand) > 0 {
			parts := make([]string, 0, len(bundle.Runtime.StartCommand))
			for _, c := range bundle.Runtime.StartCommand {
				parts = append(parts, yamlQuote(c))
			}
			b.WriteString("  startCommand: [" + strings.Join(parts, ", ") + "]\n")
		}
		if bundle.Runtime.Port > 0 {
			b.WriteString("  port: " + strconv.Itoa(bundle.Runtime.Port) + "\n")
		}
		if bundle.Runtime.Static != nil && bundle.Runtime.Static.Root != "" {
			b.WriteString("  staticRoot: " + yamlQuote(bundle.Runtime.Static.Root) + "\n")
		}
		b.WriteString("  health:\n")
		b.WriteString("    path: " + yamlQuote(bundle.Runtime.Health.Path) + "\n")
	}
	// Databases: unified model for managed and external bindings.
	bindings, _ := a.listAppDatabases(ctx, app.ID)
	if len(bindings) > 0 {
		b.WriteString("databases:\n")
		for _, bd := range bindings {
			d, _ := a.getDatabase(ctx, bd.DBID)
			if d == nil {
				continue
			}
			b.WriteString("  - key: " + yamlQuote(bd.DBKey) + "\n")
			b.WriteString("    dbId: " + yamlQuote(d.ID) + "\n")
			b.WriteString("    name: " + yamlQuote(d.Name) + "\n")
			b.WriteString("    engine: " + yamlQuote(d.Engine) + "\n")
			b.WriteString("    mode: " + yamlQuote(d.Mode) + "\n")
			b.WriteString("    status: " + yamlQuote(d.Status) + "\n")
			if d.Mode == "managed" {
				b.WriteString("    host: " + yamlQuote("127.0.0.1") + "\n")
				b.WriteString("    port: " + strconv.Itoa(d.Port) + "\n")
				b.WriteString("    database: " + yamlQuote(d.DBName) + "\n")
				b.WriteString("    username: " + yamlQuote(d.Username) + "\n")
			} else {
				// External: secret-free endpoint projection only.
				if _, extURL, err := a.dbSecret(d); err == nil {
					if cn, perr := parseExternalURL(d.Engine, extURL); perr == nil {
						b.WriteString("    host: " + yamlQuote(cn.Host) + "\n")
						b.WriteString("    port: " + strconv.Itoa(cn.Port) + "\n")
						b.WriteString("    database: " + yamlQuote(cn.Database) + "\n")
					}
				}
			}
			if len(bd.Env) > 0 {
				b.WriteString("    env:\n")
				for _, k := range []string{"url", "host", "port", "database", "username", "password"} {
					if v := strings.TrimSpace(bd.Env[k]); v != "" {
						b.WriteString("      " + k + ": " + yamlQuote(v) + "\n")
					}
				}
				// Any non-standard keys declared by the bundle.
				for k, v := range bd.Env {
					switch k {
					case "url", "connectionString", "host", "port", "database", "username", "password":
						continue
					}
					if strings.TrimSpace(v) != "" {
						b.WriteString("      " + sanitizeYAMLKey(k) + ": " + yamlQuote(v) + "\n")
					}
				}
			}
			if d.Mode == "external" {
				b.WriteString("    volume: false\n")
			}
		}
	} else {
		b.WriteString("databases: []\n")
	}
	settings, _ := a.loadSettings(ctx)
	domains, _ := a.listDomains(ctx, app.ID, false)
	if len(domains) > 0 {
		b.WriteString("domains:\n")
		for _, dom := range domains {
			b.WriteString("  - domain: " + yamlQuote(dom.Domain) + "\n")
			b.WriteString("    status: " + yamlQuote(dom.Status) + "\n")
			if dom.CertExpiresAt != "" {
				b.WriteString("    certExpiresAt: " + yamlQuote(dom.CertExpiresAt) + "\n")
			}
		}
	} else {
		b.WriteString("domains: []\n")
	}
	b.WriteString("health:\n")
	b.WriteString("  path: " + yamlQuote(healthPathOfBundle(bundle)) + "\n")
	b.WriteString("  port: " + strconv.Itoa(app.Port) + "\n")
	b.WriteString("  tempUrl: " + yamlQuote(a.tempURL(app)) + "\n")
	b.WriteString("  url: " + yamlQuote(a.appURL(ctx, app)) + "\n")
	_ = settings
	return b.String()
}

func sanitizeYAMLKey(k string) string {
	var b strings.Builder
	for _, r := range k {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '-' {
			b.WriteRune(r)
		} else {
			b.WriteRune('_')
		}
	}
	if b.Len() == 0 {
		return "env"
	}
	return b.String()
}

func healthPathOfBundle(bundle *bundlefmt.Bundle) string {
	if bundle != nil && bundle.Runtime.Health.Path != "" {
		return bundle.Runtime.Health.Path
	}
	return "/"
}

// writeAppManifest writes manifest.yaml into the app directory and persists the
// same YAML in nd_apps.manifest_yaml.
func (a *App) writeAppManifest(ctx context.Context, app *AppModel, bundle *bundlefmt.Bundle) {
	if app == nil {
		return
	}
	yamlText := a.buildManifestYAML(ctx, app, bundle)
	app.ManifestYAML = yamlText
	_ = a.updateApp(ctx, app)
	dir := a.appDir(app.User, app.Slug)
	if err := os.MkdirAll(dir, 0o755); err == nil {
		_ = os.WriteFile(filepath.Join(dir, "manifest.yaml"), []byte(yamlText), 0o600)
	}
}

// writeAppManifestForCurrent writes the manifest from the current release's
// bundle plus current bindings.
func (a *App) writeAppManifestForCurrent(ctx context.Context, app *AppModel) {
	if app == nil {
		return
	}
	var bundle *bundlefmt.Bundle
	if rel, _ := a.getRelease(ctx, app.ID, app.CurrentVersion); rel != nil {
		bundle = &rel.Bundle
	}
	a.writeAppManifest(ctx, app, bundle)
}

var _ = fmt.Sprintf
