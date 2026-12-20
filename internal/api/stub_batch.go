package api

import "net/http"

type opsState struct{}

func newOpsState(s *Server) *opsState { return &opsState{} }

func (s *Server) handleBatchRun(w http.ResponseWriter, r *http.Request)       { writeErr(w, 501, "not implemented") }
func (s *Server) handleBatchList(w http.ResponseWriter, r *http.Request)      { writeErr(w, 501, "not implemented") }
func (s *Server) handleBatchGet(w http.ResponseWriter, r *http.Request)       { writeErr(w, 501, "not implemented") }
func (s *Server) handleBatchCancel(w http.ResponseWriter, r *http.Request)    { writeErr(w, 501, "not implemented") }
