package cli

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"time"

	"github.com/nebula-console/nebula/internal/nebulaedeploy/bundlefmt"
)

func projectDir(flagDir string) string {
	if flagDir != "" {
		return flagDir
	}
	if d := os.Getenv("NEBULA_DEPLOY_PROJECT_DIR"); d != "" {
		return d
	}
	cwd, _ := os.Getwd()
	return cwd
}

func projectFilePath(dir string) string {
	return filepath.Join(dir, ".nebula", "project.json")
}

func loadProject(dir string) (*bundlefmt.ProjectFile, error) {
	raw, err := os.ReadFile(projectFilePath(dir))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	var p bundlefmt.ProjectFile
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, err
	}
	return &p, nil
}

func saveProject(dir string, p *bundlefmt.ProjectFile) error {
	path := projectFilePath(dir)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	now := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	if p.Version == 0 {
		p.Version = 1
	}
	if p.CreatedAt == "" {
		p.CreatedAt = now
	}
	p.UpdatedAt = now
	raw, _ := json.MarshalIndent(p, "", "  ")
	return os.WriteFile(path, raw, 0o644)
}
