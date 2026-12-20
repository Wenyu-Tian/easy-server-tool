package api

import "net/http"

func (s *Server) handleFilesList(w http.ResponseWriter, r *http.Request)     { writeErr(w, 501, "not implemented") }
func (s *Server) handleFilesDownload(w http.ResponseWriter, r *http.Request) { writeErr(w, 501, "not implemented") }
func (s *Server) handleFilesUpload(w http.ResponseWriter, r *http.Request)   { writeErr(w, 501, "not implemented") }
func (s *Server) handleFilesMkdir(w http.ResponseWriter, r *http.Request)    { writeErr(w, 501, "not implemented") }
func (s *Server) handleFilesRename(w http.ResponseWriter, r *http.Request)   { writeErr(w, 501, "not implemented") }
func (s *Server) handleFilesDelete(w http.ResponseWriter, r *http.Request)   { writeErr(w, 501, "not implemented") }
func (s *Server) handleFilesZip(w http.ResponseWriter, r *http.Request)      { writeErr(w, 501, "not implemented") }
