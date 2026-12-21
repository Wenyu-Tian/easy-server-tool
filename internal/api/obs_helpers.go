package api

import (
	"encoding/json"
	"strconv"
	"strings"

	"github.com/nebula-console/nebula/internal/installer"
)

func jsonUnmarshal(data []byte, dst any) error {
	if err := json.Unmarshal(data, dst); err != nil {
		return err
	}
	return nil
}

func itoa64(n int64) string { return strconv.FormatInt(n, 10) }

func clearTmuxStatusCache() {
	tmuxStatusCacheMu.Lock()
	tmuxStatusCache = map[string]tmuxCacheEntry{}
	tmuxStatusCacheMu.Unlock()
}

func atoiSafe(s string) (int, error) { return strconv.Atoi(strings.TrimSpace(s)) }

func clearInstallVersionCacheHook() { installer.ClearVersionsCache() }
