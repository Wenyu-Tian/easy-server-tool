package servershield

import "net/http"

// registerWordFilter registers the 违规词检测 endpoints.
func (a *App) registerWordFilter(mux *http.ServeMux) {
	mux.HandleFunc("GET /wordfilter/words", a.handleWordList)
	mux.HandleFunc("POST /wordfilter/words", a.handleWordAdd)
	mux.HandleFunc("DELETE /wordfilter/words", a.handleWordDelete)
	mux.HandleFunc("POST /wordfilter/import", a.handleWordImport)
	mux.HandleFunc("POST /wordfilter/exclude", a.handleWordExcludeAdd)
	mux.HandleFunc("DELETE /wordfilter/exclude", a.handleWordExcludeDelete)
	mux.HandleFunc("POST /wordfilter/scan", a.handleWordScan)
	mux.HandleFunc("GET /wordfilter/latest", a.handleWordLatest)
	mux.HandleFunc("GET /wordfilter/report", a.handleWordReport)
}
