package bundlefmt

import (
	"crypto/sha256"
	"encoding/hex"
	"path"
	"sort"
	"strings"
)

// SHA256Hex returns the hex sha256 digest of data.
func SHA256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func isDependencyPath(p string) bool {
	lp := strings.ToLower(p)
	return strings.Contains(lp, "node_modules/") || strings.HasPrefix(lp, "artifacts/node_modules/") ||
		strings.HasSuffix(lp, ".deps.json") || strings.HasSuffix(lp, ".dll") ||
		strings.HasSuffix(lp, "package-lock.json") || strings.HasSuffix(lp, "yarn.lock") || strings.HasSuffix(lp, "pnpm-lock.yaml") ||
		strings.HasSuffix(lp, "go.sum")
}

// ComputeHashes computes the three change-detection digests from the artifact
// list and runtime/config declarations. Both the CLI and the server call this
// so the digests are reproducible.
func ComputeHashes(b *Bundle) Hashes {
	var codeParts, depParts []string
	for _, a := range b.Artifacts {
		entry := path.Clean(a.Path) + ":" + a.SHA256 + ":" + a.Mode
		if isDependencyPath(a.Path) {
			depParts = append(depParts, entry)
		} else {
			codeParts = append(codeParts, entry)
		}
	}
	sort.Strings(codeParts)
	sort.Strings(depParts)
	code := SHA256Hex([]byte(strings.Join(codeParts, "\n")))
	deps := SHA256Hex([]byte(strings.Join(depParts, "\n")))

	cfg := struct {
		Stack      string         `json:"stack"`
		Runtime    RuntimeSpec    `json:"runtime"`
		Databases  []DatabaseSpec `json:"databases"`
		Migrations []string       `json:"migrations"`
		Env        string         `json:"env"`
	}{
		Stack: b.Stack,
		Runtime: func() RuntimeSpec {
			r := b.Runtime
			r.Resources = Resources{}
			return r
		}(),
		Databases:  b.Databases,
		Migrations: []string{},
		Env:        b.App.Environment,
	}
	for _, m := range b.Migrations {
		cfg.Migrations = append(cfg.Migrations, m.Name+":"+m.SHA256+":"+m.DBKey)
	}
	configHash := SHA256Hex([]byte(CanonicalJSON(cfg)))
	return Hashes{Code: code, Deps: deps, Config: configHash}
}

// ComputeBundleID returns the bundleId for a bundle (ignoring the BundleID field).
func ComputeBundleID(b *Bundle) string {
	cp := *b
	cp.BundleID = ""
	return SHA256Hex([]byte(CanonicalJSON(cp)))
}
