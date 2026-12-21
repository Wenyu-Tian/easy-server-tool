// Package nginxwiz implements the built-in "nginx-wizard" plugin: a site
// creation wizard (static/php/node/java/go/python/proxy), batch site
// operations and site backup/restore, all executed over SSH with validation,
// backup, nginx -t verification and rollback.
package nginxwiz

import (
	"time"

	"github.com/nebula-console/nebula/internal/sshpkg"
)

/* ------------------------------ runner / errors ------------------------------ */

// Runner executes a shell command on the target host with optional stdin.
type Runner interface {
	Run(command string, stdin []byte, timeout time.Duration) (sshpkg.ExecResult, error)
}

// OpError is a structured API error with an HTTP status, Chinese message,
// optional details and extra JSON fields.
type OpError struct {
	Status  int
	Msg     string
	Details string
	Extra   map[string]any
}

func (e *OpError) Error() string { return e.Msg }

func errBad(msg string) *OpError        { return &OpError{Status: 400, Msg: msg} }
func errNotFound(msg string) *OpError   { return &OpError{Status: 404, Msg: msg} }
func errConflict(msg string) *OpError   { return &OpError{Status: 409, Msg: msg} }
func errBadGateway(msg string) *OpError { return &OpError{Status: 502, Msg: msg} }
