package api

import "net/http"

func (s *Server) handleInstallTools(w http.ResponseWriter, r *http.Request) { writeErr(w, 501, "not implemented") }
func (s *Server) handleInstallCheck(w http.ResponseWriter, r *http.Request) { writeErr(w, 501, "not implemented") }
func (s *Server) handleInstallRun(w http.ResponseWriter, r *http.Request)   { writeErr(w, 501, "not implemented") }
