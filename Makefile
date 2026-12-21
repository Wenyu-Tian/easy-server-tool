# NEBULA Console (Go) — common build/verify/delivery targets
SHELL := /bin/bash
VERSION ?= $(shell node -e 'try{console.log(require("./package.json").version)}catch(e){console.log("0.0.1")}' 2>/dev/null || echo 0.0.1)
GO      ?= go
BIN     ?= dist/bin/nebula-linux-amd64
LDFLAGS ?= -s -w -X main.version=$(VERSION)

.PHONY: help web web-only build desktop package server run test vet fmt \
        verify verify-ui verify-quick verify-list docker docker-run \
        ci-check clean

## help: 显示可用目标
help:
	@echo "NEBULA Console — 常用目标："
	@echo "  make web           构建前端 (npm run build:web) 并同步桌面端嵌入目录"
	@echo "  make build         检查前端嵌入产物后构建 dist/bin/nebula-linux-amd64（带版本号）"
	@echo "  make server        仅构建核心 Go 服务器（dist/bin/nebula-linux-amd64，CGO 关闭）"
	@echo "  make run           本地运行（PORT=$(PORT)，默认 3000；需先 make web/build）"
	@echo "  make test          go test ./..."
	@echo "  make vet           go vet ./..."
	@echo "  make fmt           gofmt -w cmd internal"
	@echo "  make verify        总集成验证（自动发现 scripts/verify-*.mjs）"
	@echo "  make verify-quick  快速验证（跳过 UI 与桌面打包）"
	@echo "  make verify-ui     全流程浏览器验收 ui-verify.mjs"
	@echo "  make desktop       三平台交叉编译 + Linux 安装包（scripts/build-desktop.sh --skip-web）"
	@echo "  make package       构建前端并打包全部桌面产物（scripts/build-desktop.sh）"
	@echo "  make docker        构建容器镜像 nebula-console:$(VERSION)"
	@echo "  make docker-run    后台运行容器（端口 $(PORT)，数据目录 $(PWD)/data-docker 或命名卷）"
	@echo "  make ci-check      本地复现 CI 门禁（gofmt/vet/build/test -race/tsc/web build）"
	@echo "  make clean         清理构建产物（dist/、临时文件；不删除 data/）"

## web: Build the Vite web UI and sync it into cmd/nebula/webui_dist + cmd/nebula-desktop/webui_dist
web:
	npm run build:web
	node scripts/sync-desktop-web.mjs

## web-only: Build the Vite web UI only (vite build, no sync)
web-only:
	npm run build:web:only

## build: Build Go binary with embedded frontend (requires `make web` first)
build:
	@if [ ! -f cmd/nebula/webui_dist/index.html ]; then \
		echo "✗ 缺少 cmd/nebula/webui_dist/index.html —— 请先执行 'make web'（或 npm run build:web）构建前端"; \
		exit 1; \
	fi
	mkdir -p dist/bin
	CGO_ENABLED=0 $(GO) build -trimpath -ldflags "$(LDFLAGS)" -o $(BIN) ./cmd/nebula
	@echo "✓ $(BIN) $$(du -h $(BIN) | cut -f1)"

## server: Core Go server only (CGO disabled, static) — kept for backwards compatibility
server:
	mkdir -p dist/bin
	CGO_ENABLED=0 $(GO) build -trimpath -ldflags "$(LDFLAGS)" -o dist/bin/nebula-linux-amd64 ./cmd/nebula

## run: Run the server locally (build first if missing)
run: build
	./$(BIN) -host 127.0.0.1 -port $(or $(PORT),3000) -data-dir $(or $(DATA_DIR),./data)

## test: Go unit tests
test:
	$(GO) test ./...

## vet: Go static analysis
vet:
	$(GO) vet ./...

## fmt: Format Go sources
fmt:
	gofmt -w cmd internal
	@unformatted="$$(gofmt -l cmd internal)"; \
	if [ -n "$$unformatted" ]; then echo "仍有未格式化文件: $$unformatted"; exit 1; fi
	@echo "gofmt: OK"

## verify: Run all auto-discovered verification scripts (scripts/verify-*.mjs)
verify:
	node scripts/verify-all.mjs

## verify-quick: Run verification skipping UI and desktop packaging suites
verify-quick:
	node scripts/verify-all.mjs --quick

## verify-list: List auto-discovered verification modules
verify-list:
	node scripts/verify-all.mjs --list

## verify-ui: Full browser UI verification (ui-verify.mjs)
verify-ui:
	node scripts/ui-verify.mjs

## verify-desktop: Run the desktop verification script (cross-compile + headless run + package checks)
verify-desktop:
	node scripts/verify-desktop.mjs

## desktop: Build pure-Go binaries for linux/windows/darwin into dist/bin + Linux packages
desktop:
	scripts/build-desktop.sh --skip-web --version $(VERSION)

## package: Build web UI + all binaries + Linux deb/tar.gz + Windows/macOS archives into dist/desktop
package:
	scripts/build-desktop.sh --version $(VERSION)

## docker: Build the container image
docker:
	DOCKER_BUILDKIT=1 docker build --build-arg VERSION=$(VERSION) -t nebula-console:$(VERSION) -t nebula-console:latest .

## docker-run: Run the container on host port $(PORT) (default 3000)
docker-run:
	docker run -d --name nebula-console --restart unless-stopped \
		-p $(or $(PORT),3000):3000 \
		-e CONSOLE_ENCRYPTION_KEY="$${CONSOLE_ENCRYPTION_KEY:-}" \
		-v nebula-data:/data \
		nebula-console:$(VERSION)

## ci-check: Reproduce the CI go + web gates locally
ci-check:
	@unformatted="$$(gofmt -l cmd internal)"; \
	if [ -n "$$unformatted" ]; then echo "未格式化: $$unformatted"; exit 1; fi
	$(GO) vet ./...
	$(GO) build ./...
	$(GO) test ./... -race -count=1 -timeout 15m
	npx tsc --noEmit
	npm run build:web
	node scripts/sync-desktop-web.mjs
	@echo "ci-check: PASS"

## clean: Remove build artifacts and temp files (never touches data/ or node_modules/)
clean:
	rm -rf dist/bin dist/desktop dist/web dist/out tmp
	@echo "已清理 dist/ 构建产物（data/ 与 node_modules/ 未改动）"
