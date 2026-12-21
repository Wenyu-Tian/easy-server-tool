package api

// Shutdown releases resources held by extensions (forwards, terminal sessions, storage scheduler, plugin sidecars).
func (s *Server) Shutdown() {
	if s.fwd != nil {
		s.fwd.stopAll()
	}
	if s.wsHub != nil {
		s.wsHub.closeAll()
	}
	if s.plugins != nil {
		s.plugins.StopAll()
	}
}
