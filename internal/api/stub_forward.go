package api

import "net/http"

type forwardManager struct{}

func newForwardManager(s *Server) *forwardManager { return &forwardManager{} }
func (m *forwardManager) stopAllForHost(hostID string) {}

func (s *Server) handleForwardListRules(w http.ResponseWriter, r *http.Request)   { writeErr(w, 501, "not implemented") }
func (s *Server) handleForwardCreateRule(w http.ResponseWriter, r *http.Request)  { writeErr(w, 501, "not implemented") }
func (s *Server) handleForwardGetRule(w http.ResponseWriter, r *http.Request)     { writeErr(w, 501, "not implemented") }
func (s *Server) handleForwardUpdateRule(w http.ResponseWriter, r *http.Request)  { writeErr(w, 501, "not implemented") }
func (s *Server) handleForwardDeleteRule(w http.ResponseWriter, r *http.Request)  { writeErr(w, 501, "not implemented") }
func (s *Server) handleForwardStart(w http.ResponseWriter, r *http.Request)       { writeErr(w, 501, "not implemented") }
func (s *Server) handleForwardStop(w http.ResponseWriter, r *http.Request)        { writeErr(w, 501, "not implemented") }
func (s *Server) handleForwardRestart(w http.ResponseWriter, r *http.Request)     { writeErr(w, 501, "not implemented") }
func (s *Server) handleForwardStatus(w http.ResponseWriter, r *http.Request)      { writeErr(w, 501, "not implemented") }

func (m *forwardManager) stopAll() {}
