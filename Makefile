# NEBULA Console (Go) — common build targets
SHELL := /bin/bash
VERSION ?= $(shell node -e 'try{console.log(require("./package.json").version)}catch(e){console.log("0.0.1")}' 2>/dev/null || echo 0.0.1)

.PHONY: web desktop package server verify-desktop verify-web clean

## Build the Vite web UI and sync it into cmd/nebula/webui_dist + cmd/nebula-desktop/webui_dist
web:
	npm run build:web
	node scripts/sync-desktop-web.mjs

## Build pure-Go binaries for linux/windows/darwin into dist/bin
desktop:
	scripts/build-desktop.sh --skip-web --version $(VERSION)

## Build web UI + all binaries + Linux deb/tar.gz + Windows/macOS archives into dist/desktop
package:
	scripts/build-desktop.sh --version $(VERSION)

## Core Go server only (CGO disabled, static)
server:
	CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o dist/bin/nebula-linux-amd64 ./cmd/nebula

## Run the desktop verification script (cross-compile + headless run + package checks)
verify-desktop:
	node scripts/verify-desktop.mjs

clean:
	rm -rf dist/bin dist/desktop
