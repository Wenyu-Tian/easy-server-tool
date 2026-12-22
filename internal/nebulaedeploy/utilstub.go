package nebulaedeploy

import (
	"os"
	"strconv"
	"time"
)

func mkdirAll(p string) error               { return os.MkdirAll(p, 0o700) }
func writeFile(p string, data []byte) error { return os.WriteFile(p, data, 0o600) }
func removeFile(p string) error             { return os.Remove(p) }
func nowTimeUTC() time.Time                 { return time.Now().UTC() }
func parseIntSafe(s string) (int, error)    { return strconv.Atoi(s) }

func appLogPath(a *App, app *AppModel, version int) string {
	return a.appDir(app.User, app.Slug) + "/logs/runtime-v" + strconv.Itoa(version) + ".log"
}
