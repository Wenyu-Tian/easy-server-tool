package api

// Blank import links the built-in NEBULA Deploy plugin package so its init()
// registers the plugin manifest, native API handler, lifecycle hooks and the
// agent (deploy-token) public API prefix with internal/plugins/builtin.
import _ "github.com/nebula-console/nebula/internal/nebulaedeploy"
