package api

import (
	"time"

	"github.com/nebula-console/nebula/internal/obs"
	"github.com/nebula-console/nebula/internal/sshpkg"
	"github.com/nebula-console/nebula/internal/store"
)

// Shutdown releases resources held by extensions in a deterministic order:
// terminal sessions, forwards, storage scheduler, SSH pools, backup scheduler,
// obs logging. The database is closed by main after Shutdown returns.
func (s *Server) Shutdown() {
	start := time.Now()
	obs.L().Info("shutdown started")
	if s.wsHub != nil {
		s.wsHub.closeAll()
	}
	if s.fwd != nil {
		s.fwd.stopAll()
	}
	// Plugin sidecars (when the plugin subsystem is merged from the main branch)
	// are stopped here via s.plugins.StopAll().
	if s.storeS != nil && s.storeS.eng != nil {
		s.storeS.eng.StopScheduler()
	}
	sshpkg.CloseAllPools()
	store.StopBackupScheduler()
	if s.DB != nil {
		_ = s.DB.Checkpoint()
	}
	obs.L().Info("shutdown complete", "durationMs", time.Since(start).Milliseconds())
	_ = obs.Close()
}
