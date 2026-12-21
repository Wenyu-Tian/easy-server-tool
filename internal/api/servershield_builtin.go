package api

// Blank import links the built-in Server Shield plugin package so its init()
// registers the plugin manifest, native API handler and lifecycle hooks with
// internal/plugins/builtin.
import _ "github.com/nebula-console/nebula/internal/servershield"
