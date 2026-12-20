package api

import "net/http"

type storageState struct{}

func newStorageState(s *Server) *storageState { return &storageState{} }

func (s *Server) handleStorageListConns(w http.ResponseWriter, r *http.Request)     { writeErr(w, 501, "not implemented") }
func (s *Server) handleStorageCreateConn(w http.ResponseWriter, r *http.Request)    { writeErr(w, 501, "not implemented") }
func (s *Server) handleStorageTestDraft(w http.ResponseWriter, r *http.Request)     { writeErr(w, 501, "not implemented") }
func (s *Server) handleStorageGetConn(w http.ResponseWriter, r *http.Request)       { writeErr(w, 501, "not implemented") }
func (s *Server) handleStorageUpdateConn(w http.ResponseWriter, r *http.Request)    { writeErr(w, 501, "not implemented") }
func (s *Server) handleStorageDeleteConn(w http.ResponseWriter, r *http.Request)    { writeErr(w, 501, "not implemented") }
func (s *Server) handleStorageTestConn(w http.ResponseWriter, r *http.Request)      { writeErr(w, 501, "not implemented") }
func (s *Server) handleStorageBrowse(w http.ResponseWriter, r *http.Request)        { writeErr(w, 501, "not implemented") }
func (s *Server) handleStorageBuckets(w http.ResponseWriter, r *http.Request)       { writeErr(w, 501, "not implemented") }
func (s *Server) handleStorageUpload(w http.ResponseWriter, r *http.Request)        { writeErr(w, 501, "not implemented") }
func (s *Server) handleStorageDownload(w http.ResponseWriter, r *http.Request)      { writeErr(w, 501, "not implemented") }
func (s *Server) handleStorageMkdir(w http.ResponseWriter, r *http.Request)         { writeErr(w, 501, "not implemented") }
func (s *Server) handleStorageRename(w http.ResponseWriter, r *http.Request)        { writeErr(w, 501, "not implemented") }
func (s *Server) handleStorageDelete(w http.ResponseWriter, r *http.Request)        { writeErr(w, 501, "not implemented") }
func (s *Server) handleStoragePresign(w http.ResponseWriter, r *http.Request)       { writeErr(w, 501, "not implemented") }
func (s *Server) handleStorageRemoteList(w http.ResponseWriter, r *http.Request)    { writeErr(w, 501, "not implemented") }
func (s *Server) handleStorageTransferList(w http.ResponseWriter, r *http.Request)  { writeErr(w, 501, "not implemented") }
func (s *Server) handleStorageTransferCreate(w http.ResponseWriter, r *http.Request) { writeErr(w, 501, "not implemented") }
func (s *Server) handleStorageTransferGet(w http.ResponseWriter, r *http.Request)   { writeErr(w, 501, "not implemented") }
func (s *Server) handleStorageTransferCancel(w http.ResponseWriter, r *http.Request) { writeErr(w, 501, "not implemented") }
func (s *Server) handleStorageListBackups(w http.ResponseWriter, r *http.Request)   { writeErr(w, 501, "not implemented") }
func (s *Server) handleStorageCreateBackup(w http.ResponseWriter, r *http.Request)  { writeErr(w, 501, "not implemented") }
func (s *Server) handleStorageGetBackup(w http.ResponseWriter, r *http.Request)     { writeErr(w, 501, "not implemented") }
func (s *Server) handleStorageUpdateBackup(w http.ResponseWriter, r *http.Request)  { writeErr(w, 501, "not implemented") }
func (s *Server) handleStorageDeleteBackup(w http.ResponseWriter, r *http.Request)  { writeErr(w, 501, "not implemented") }
func (s *Server) handleStorageRunBackup(w http.ResponseWriter, r *http.Request)     { writeErr(w, 501, "not implemented") }
