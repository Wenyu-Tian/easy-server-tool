package api

import (
	"os"
	"strings"

	"github.com/nebula-console/nebula/internal/obs"
	"github.com/nebula-console/nebula/internal/store"
)

// startupDBHealthCheck runs PRAGMA integrity_check on the live DB. On failure
// it logs the problem and, when NEBULA_AUTO_RESTORE=1, restores the newest
// valid backup; otherwise it only advises the admin to use the restore API.
func (s *Server) startupDBHealthCheck() {
	if s == nil || s.DB == nil {
		return
	}
	if err := s.DB.IntegrityCheck(); err != nil {
		obs.L().Error("database integrity check failed", "error", err.Error(), "db", s.DB.Path)
		auto := strings.ToLower(strings.TrimSpace(os.Getenv("NEBULA_AUTO_RESTORE")))
		if auto == "1" || auto == "true" || auto == "yes" {
			name, lerr := s.DB.LatestValidBackup()
			if lerr != nil {
				obs.L().Error("auto restore skipped: no valid backup found", "error", lerr.Error())
				return
			}
			if _, _, rerr := s.DB.RestoreBackup(name); rerr != nil {
				obs.L().Error("auto restore failed", "backup", name, "error", rerr.Error())
				return
			}
			obs.L().Warn("database auto-restored from backup", "backup", name)
			if err := s.DB.IntegrityCheck(); err != nil {
				obs.L().Error("database still unhealthy after auto restore", "error", err.Error())
			} else {
				obs.L().Info("database integrity check passed after auto restore")
			}
			return
		}
		obs.L().Warn("建议通过 POST /api/system/restore 从最近备份恢复，或设置 NEBULA_AUTO_RESTORE=1 自动恢复")
		return
	}
	obs.L().Info("database integrity check ok", "db", s.DB.Path)
}

// StartupChecks runs the database integrity check (with optional auto-restore),
// installs process observability gauges and starts the automatic backup
// scheduler. Called once from main after api.New.
func (s *Server) StartupChecks() {
	s.startupDBHealthCheck()
	s.wireObs(s)
	if s.DB != nil {
		s.DB.StartBackupScheduler()
	}
}

// RefreshAfterRestore is a convenience hook used by tests to re-run post-restore cache resets.
func (s *Server) RefreshAfterRestore() { resetCachesAfterRestore() }

var _ = store.ErrInvalidBackup
