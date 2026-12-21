package api

// Blank import links the built-in nginx-ssl plugin package so its init()
// registers the plugin manifest and native API handler with
// internal/plugins/builtin.
import _ "github.com/nebula-console/nebula/internal/ngssl"
