package cli

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Client talks to the NEBULA Deploy agent API and the host Console API.
type Client struct {
	BaseURL string
	Token   string
	HTTP    *http.Client

	// AdminToken (optional host API token nb_...) enables Console-level calls.
	AdminToken string
	// ChunkThresholdBytes: packages larger than this use chunked/upload API.
	ChunkThresholdBytes int64
	// ChunkSize for chunked uploads (default 4MB).
	ChunkSize int64
	// Progress receives progress lines during upload (nil = silent).
	Progress func(string)
	// LastUpload records details of the most recent deploy upload (chunked vs
	// multipart, uploadId, chunks, resumed, dedupe) for --json output.
	LastUpload map[string]any
}

// errPreferMultipart signals the CLI to use the classic single multipart
// upload (older servers, or chunked upload rejected).
type errPreferMultipart struct{ reason string }

func (e *errPreferMultipart) Error() string { return e.reason }

func newClient(server, token string) *Client {
	threshold := int64(8 << 20)
	if mb := envIntCLI("NEBULA_DEPLOY_CHUNK_THRESHOLD_MB", 0); mb > 0 {
		threshold = int64(mb) << 20
	}
	chunk := int64(4 << 20)
	if kb := envIntCLI("NEBULA_DEPLOY_CHUNK_SIZE_KB", 0); kb >= 64 {
		chunk = int64(kb) << 10
	}
	return &Client{
		BaseURL: strings.TrimRight(server, "/"), Token: token,
		HTTP:                &http.Client{Timeout: 300 * time.Second},
		AdminToken:          resolveAdminToken(""),
		ChunkThresholdBytes: threshold,
		ChunkSize:           chunk,
	}
}

func envIntCLI(name string, def int) int {
	v := strings.TrimSpace(os.Getenv(name))
	if v == "" {
		return def
	}
	n := 0
	for _, r := range v {
		if r < '0' || r > '9' {
			return def
		}
		n = n*10 + int(r-'0')
	}
	return n
}

func agentBase(server string) string {
	return strings.TrimRight(server, "/") + "/api/plugins/nebula-deploy/api/agent"
}

func consoleBase(server string) string {
	return strings.TrimRight(server, "/") + "/api/plugins/nebula-deploy/api/console"
}

// APIError is a structured server error.
type APIError struct {
	Status  int
	Code    string         `json:"code"`
	Message string         `json:"error"`
	Details map[string]any `json:"details"`
}

func (e *APIError) Error() string {
	if e.Code != "" {
		return fmt.Sprintf("%s（%s）", e.Message, e.Code)
	}
	return e.Message
}

func parseAPIError(status int, text string) error {
	var ae APIError
	if json.Unmarshal([]byte(text), &ae) == nil && (ae.Message != "" || ae.Code != "") {
		ae.Status = status
		if ae.Details == nil {
			ae.Details = map[string]any{}
		}
		// Some host endpoints return {"error": "...", "message": "..."} or
		// {"ok": false, "error": "..."} without a code.
		if ae.Message == "" {
			var alt struct {
				Message string `json:"message"`
			}
			if json.Unmarshal([]byte(text), &alt) == nil && alt.Message != "" {
				ae.Message = alt.Message
			}
		}
		return &ae
	}
	var alt struct {
		Error   string `json:"error"`
		Message string `json:"message"`
		Code    string `json:"code"`
	}
	if json.Unmarshal([]byte(text), &alt) == nil {
		if alt.Error != "" || alt.Message != "" {
			msg := alt.Error
			if msg == "" {
				msg = alt.Message
			}
			return &APIError{Status: status, Code: alt.Code, Message: msg}
		}
	}
	return &APIError{Status: status, Message: fmt.Sprintf("HTTP %d", status)}
}

func (c *Client) doJSON(method, path string, body any, out any) error {
	return c.doJSONHeaders(method, path, body, out, nil)
}

func (c *Client) doJSONHeaders(method, path string, body any, out any, headers map[string]string) error {
	var rdr io.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		rdr = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, agentBase(c.BaseURL)+path, rdr)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.Token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return &APIError{Code: "ND_E_INTERNAL", Message: fmt.Sprintf("无法连接服务器 %s：%v（请检查地址、网络与 NEBULA Console 是否运行）", c.BaseURL, err)}
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
	if resp.StatusCode >= 400 {
		return parseAPIError(resp.StatusCode, string(raw))
	}
	if out != nil {
		if err := json.Unmarshal(raw, out); err != nil {
			return errors.New("服务器返回的 JSON 无法解析")
		}
	}
	return nil
}

// consoleReq performs a Console API call with the host API token (if set).
// Console API calls are made with Authorization: Bearer <host token> so they
// work without a browser session cookie.
func (c *Client) consoleReq(method, path string, body any, out any) error {
	var rdr io.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		rdr = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, consoleBase(c.BaseURL)+path, rdr)
	if err != nil {
		return err
	}
	if c.AdminToken != "" {
		req.Header.Set("Authorization", "Bearer "+c.AdminToken)
	}
	req.Header.Set("X-Requested-With", "XMLHttpRequest")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	// Console calls are host-auth protected; never leak the deploy token here.
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return &APIError{Code: "ND_E_INTERNAL", Message: fmt.Sprintf("无法连接服务器 %s：%v", c.BaseURL, err)}
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
	if resp.StatusCode >= 400 {
		err := parseAPIError(resp.StatusCode, string(raw))
		if ae, ok := err.(*APIError); ok && (ae.Status == 401 || ae.Status == 403) && ae.Code == "" {
			ae.Code = "ND_E_UNAUTHORIZED"
			ae.Details = map[string]any{"hint": "该命令需要控制台登录态或主机 API 令牌：请设置 NEBULA_DEPLOY_ADMIN_TOKEN（在 NEBULA Console → API 令牌 创建），或在 Console 面板中完成该操作"}
		}
		return err
	}
	if out != nil {
		if err := json.Unmarshal(raw, out); err != nil {
			return errors.New("服务器返回的 JSON 无法解析")
		}
	}
	return nil
}

// deploy uploads bundle.json + .ndpack. Large packages use the chunked upload
// API (init → put chunks with resume/retry → complete → deploy by artifactId)
// when the server supports it; older servers or failures transparently fall
// back to the classic single multipart request.
func (c *Client) deploy(appID, bundleRaw, packPath string, force, snapshot bool) (map[string]any, error) {
	log := func(msg string) {
		if c.Progress != nil {
			c.Progress(msg)
		}
	}
	st, err := os.Stat(packPath)
	if err != nil {
		return nil, err
	}
	size := st.Size()
	if size > c.ChunkThresholdBytes && !hasEnvFlag("NEBULA_DEPLOY_NO_CHUNK_UPLOAD") {
		log(fmt.Sprintf("产物较大（%.1f MB），使用分段上传（支持断点续传）…", float64(size)/(1<<20)))
		res, cerr := c.deployChunked(appID, bundleRaw, packPath, force, snapshot, log)
		if cerr == nil {
			return res, nil
		}
		var prefer *errPreferMultipart
		if errors.As(cerr, &prefer) {
			c.LastUpload = map[string]any{"mode": "multipart-fallback", "reason": prefer.reason, "sizeBytes": size}
			log("服务器不支持分段上传（" + prefer.reason + "），回退为单请求上传…")
			return c.deployMultipart(appID, bundleRaw, packPath, force, snapshot)
		}
		return nil, cerr
	}
	c.LastUpload = map[string]any{"mode": "multipart", "sizeBytes": size}
	return c.deployMultipart(appID, bundleRaw, packPath, force, snapshot)
}

func hasEnvFlag(name string) bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv(name)))
	return v == "1" || v == "true" || v == "yes"
}

// deployMultipart is the classic single multipart/form-data upload.
func (c *Client) deployMultipart(appID, bundleRaw, packPath string, force, snapshot bool) (map[string]any, error) {
	f, err := os.Open(packPath)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	hdr := make(textproto.MIMEHeader)
	hdr.Set("Content-Disposition", `form-data; name="bundle"; filename="bundle.json"`)
	hdr.Set("Content-Type", "application/json")
	fw, err := mw.CreatePart(hdr)
	if err != nil {
		return nil, err
	}
	_, _ = fw.Write([]byte(bundleRaw))
	pw, err := mw.CreateFormFile("package", filepath.Base(packPath))
	if err != nil {
		return nil, err
	}
	if _, err := io.Copy(pw, f); err != nil {
		return nil, err
	}
	_ = mw.Close()
	q := url.Values{}
	if force {
		q.Set("force", "1")
	}
	if snapshot {
		q.Set("snapshot", "1")
	}
	u := agentBase(c.BaseURL) + "/apps/" + url.PathEscape(appID) + "/deploy"
	if len(q) > 0 {
		u += "?" + q.Encode()
	}
	req, err := http.NewRequest("POST", u, &buf)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+c.Token)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return nil, &APIError{Code: "ND_E_INTERNAL", Message: fmt.Sprintf("上传失败：%v", err)}
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
	if resp.StatusCode >= 400 {
		return nil, parseAPIError(resp.StatusCode, string(raw))
	}
	var out map[string]any
	_ = json.Unmarshal(raw, &out)
	return out, nil
}

func fileSHA256Hex(path string) (string, int64, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", 0, err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, f)
	if err != nil {
		return "", 0, err
	}
	return hex.EncodeToString(h.Sum(nil)), n, nil
}

// deployChunked uploads the package in chunks (resumable, retryable) then
// deploys using the completed artifactId. Returns *errPreferMultipart when the
// server is an older build without upload endpoints.
func (c *Client) deployChunked(appID, bundleRaw, packPath string, force, snapshot bool, log func(string)) (map[string]any, error) {
	sha, size, err := fileSHA256Hex(packPath)
	if err != nil {
		return nil, err
	}
	// 1) init (also dedupe/resume)
	initBody := map[string]any{
		"appId": appID, "fileName": filepath.Base(packPath), "size": size, "sha256": sha,
		"chunkSize": c.ChunkSize, "bundleId": bundleIDFromRaw(bundleRaw), "forceUpload": false,
	}
	var initRes map[string]any
	if err := c.doJSON("POST", "/uploads/init", initBody, &initRes); err != nil {
		if isUploadUnsupported(err) {
			return nil, &errPreferMultipart{reason: err.Error()}
		}
		return nil, err
	}
	if exists, _ := initRes["alreadyExists"].(bool); exists {
		artID := str(initRes, "artifactId")
		log("服务器已有相同内容的产物，跳过上传（去重命中）")
		c.LastUpload = map[string]any{"mode": "chunked", "dedupe": true, "artifactId": artID, "sizeBytes": size, "sha256": sha}
		return c.deployByArtifact(appID, bundleRaw, artID, force, snapshot)
	}
	uploadID := str(initRes, "uploadId")
	chunkSize := int64(num(initRes, "chunkSize"))
	if chunkSize <= 0 {
		chunkSize = c.ChunkSize
	}
	total := num(initRes, "totalChunks")
	if uploadID == "" || total <= 0 {
		return nil, &errPreferMultipart{reason: "init 响应缺少 uploadId/totalChunks"}
	}
	resumed := false
	if r, _ := initRes["resumed"].(bool); r {
		resumed = true
		log(fmt.Sprintf("发现未完成的上传会话 %s，断点续传（已上传 %d 块）…", uploadID, num(initRes, "receivedChunks")))
	}
	uploadInfo := map[string]any{"mode": "chunked", "uploadId": uploadID, "chunkSize": chunkSize, "totalChunks": total, "sizeBytes": size, "sha256": sha, "resumed": resumed}
	c.LastUpload = uploadInfo
	// 2) Query status to know which chunks are missing (resume).
	received := map[int]bool{}
	if st := num(initRes, "receivedChunks"); st > 0 {
		var status map[string]any
		if err := c.doJSON("GET", "/uploads/"+url.PathEscape(uploadID), nil, &status); err == nil {
			if recs, ok := status["received"].([]any); ok {
				for _, r := range recs {
					if m, ok := r.(map[string]any); ok {
						received[num(m, "index")] = true
					}
				}
			}
		}
	}
	// 3) Upload missing chunks with retry.
	f, err := os.Open(packPath)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	buf := make([]byte, chunkSize)
	uploadedNow := 0
	for idx := 0; idx < total; idx++ {
		if received[idx] {
			continue
		}
		off := int64(idx) * chunkSize
		n, rerr := f.ReadAt(buf, off)
		if rerr != nil && rerr != io.EOF {
			return nil, rerr
		}
		chunk := buf[:n]
		sum := sha256.Sum256(chunk)
		chunkHex := hex.EncodeToString(sum[:])
		if err := c.putChunkWithRetry(uploadID, idx, chunk, chunkHex, log); err != nil {
			var ae *APIError
			if errors.As(err, &ae) && (ae.Code == "ND_E_UPLOAD_EXPIRED" || ae.Code == "ND_E_UPLOAD_NOT_FOUND" || ae.Code == "ND_E_UPLOAD_ABORTED" || ae.Code == "ND_E_UPLOAD_STATUS") {
				// Session gone: restart once from init.
				log("上传会话已失效，重新开始分段上传…")
				return c.deployChunkedFresh(appID, bundleRaw, packPath, force, snapshot, sha, size, log)
			}
			return nil, err
		}
		uploadedNow++
		uploadInfo["uploadedChunks"] = uploadedNow
		if total >= 4 && (uploadedNow%4 == 0 || idx == total-1) {
			log(fmt.Sprintf("已上传分块 %d/%d（%.0f%%）", idx+1, total, float64(idx+1)/float64(total)*100))
		}
	}
	// 4) Complete (merge + verify).
	var compRes map[string]any
	if err := c.doJSON("POST", "/uploads/"+url.PathEscape(uploadID)+"/complete", map[string]any{}, &compRes); err != nil {
		return nil, err
	}
	artID := str(compRes, "artifactId")
	if artID == "" {
		artID = sha
	}
	uploadInfo["artifactId"] = artID
	uploadInfo["dedupe"] = mapBool(compRes, "deduplicated")
	log("分段上传完成并通过服务器校验，开始发布…")
	// 5) Deploy referencing the stored artifact.
	res, derr := c.deployByArtifact(appID, bundleRaw, artID, force, snapshot)
	if derr != nil {
		return nil, derr
	}
	if res != nil {
		res["upload"] = uploadInfo
	}
	return res, nil
}

func (c *Client) deployChunkedFresh(appID, bundleRaw, packPath string, force, snapshot bool, sha string, size int64, log func(string)) (map[string]any, error) {
	initBody := map[string]any{
		"appId": appID, "fileName": filepath.Base(packPath), "size": size, "sha256": sha,
		"chunkSize": c.ChunkSize, "bundleId": bundleIDFromRaw(bundleRaw), "forceUpload": true,
	}
	var initRes map[string]any
	if err := c.doJSON("POST", "/uploads/init", initBody, &initRes); err != nil {
		if isUploadUnsupported(err) {
			return nil, &errPreferMultipart{reason: err.Error()}
		}
		return nil, err
	}
	uploadID := str(initRes, "uploadId")
	chunkSize := int64(num(initRes, "chunkSize"))
	if chunkSize <= 0 {
		chunkSize = c.ChunkSize
	}
	total := num(initRes, "totalChunks")
	f, err := os.Open(packPath)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	buf := make([]byte, chunkSize)
	for idx := 0; idx < total; idx++ {
		n, rerr := f.ReadAt(buf, int64(idx)*chunkSize)
		if rerr != nil && rerr != io.EOF {
			return nil, rerr
		}
		sum := sha256.Sum256(buf[:n])
		if err := c.putChunkWithRetry(uploadID, idx, buf[:n], hex.EncodeToString(sum[:]), log); err != nil {
			return nil, err
		}
	}
	var compRes map[string]any
	if err := c.doJSON("POST", "/uploads/"+url.PathEscape(uploadID)+"/complete", map[string]any{}, &compRes); err != nil {
		return nil, err
	}
	artID := str(compRes, "artifactId")
	if artID == "" {
		artID = sha
	}
	return c.deployByArtifact(appID, bundleRaw, artID, force, snapshot)
}

func (c *Client) putChunkWithRetry(uploadID string, idx int, chunk []byte, chunkSHA string, log func(string)) error {
	u := agentBase(c.BaseURL) + "/uploads/" + url.PathEscape(uploadID) + "/chunks/" + fmt.Sprint(idx)
	var lastErr error
	for attempt := 1; attempt <= 4; attempt++ {
		req, err := http.NewRequest("PUT", u, bytes.NewReader(chunk))
		if err != nil {
			return err
		}
		req.Header.Set("Authorization", "Bearer "+c.Token)
		req.Header.Set("Content-Type", "application/octet-stream")
		req.Header.Set("X-Chunk-Sha256", chunkSHA)
		resp, err := c.HTTP.Do(req)
		if err != nil {
			lastErr = &APIError{Code: "ND_E_INTERNAL", Message: fmt.Sprintf("上传分块 %d 失败：%v（将重试）", idx, err)}
			if attempt < 4 {
				time.Sleep(time.Duration(attempt) * 500 * time.Millisecond)
				log(fmt.Sprintf("分块 %d 网络异常，重试第 %d 次…", idx, attempt))
				continue
			}
			return lastErr
		}
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		resp.Body.Close()
		if resp.StatusCode >= 400 {
			ae := parseAPIError(resp.StatusCode, string(raw))
			lastErr = ae
			// Retry only transient errors (5xx/429); validation errors are final.
			if (resp.StatusCode >= 500 || resp.StatusCode == 429) && attempt < 4 {
				time.Sleep(time.Duration(attempt) * 500 * time.Millisecond)
				log(fmt.Sprintf("分块 %d 服务器临时错误（HTTP %d），重试第 %d 次…", idx, resp.StatusCode, attempt))
				continue
			}
			return lastErr
		}
		return nil
	}
	return lastErr
}

func (c *Client) deployByArtifact(appID, bundleRaw, artifactID string, force, snapshot bool) (map[string]any, error) {
	body := map[string]any{"artifactId": artifactID, "force": force, "snapshot": snapshot}
	var out map[string]any
	if err := c.doJSON("POST", "/apps/"+url.PathEscape(appID)+"/deploy", body, &out); err != nil {
		if isUploadUnsupported(err) {
			return nil, &errPreferMultipart{reason: err.Error()}
		}
		return nil, err
	}
	return out, nil
}

func isUploadUnsupported(err error) bool {
	var ae *APIError
	if !errors.As(err, &ae) {
		return false
	}
	if ae.Status == 404 || ae.Status == 405 {
		return true
	}
	return ae.Code == "ND_E_NOT_FOUND" || ae.Code == "ND_E_BAD_REQUEST"
}

func bundleIDFromRaw(raw string) string {
	var b struct {
		BundleID string `json:"bundleId"`
	}
	_ = json.Unmarshal([]byte(raw), &b)
	return b.BundleID
}

// mcpCall invokes the server-side MCP endpoint with a JSON-RPC tools/call.
func (c *Client) mcpCall(name string, args map[string]any) (map[string]any, error) {
	if name == "deploy" {
		// Read package file path from special arg before base64 encoding.
		pkgPath, _ := args["_packagePath"].(string)
		delete(args, "_packagePath")
		if pkgPath != "" {
			raw, err := os.ReadFile(pkgPath)
			if err != nil {
				return nil, err
			}
			args["packageBase64"] = base64.StdEncoding.EncodeToString(raw)
		}
	}
	reqBody := map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "tools/call",
		"params": map[string]any{"name": name, "arguments": args},
	}
	raw, _ := json.Marshal(reqBody)
	req, err := http.NewRequest("POST", agentBase(c.BaseURL)+"/mcp", bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+c.Token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return nil, fmt.Errorf("无法连接服务器 %s：%v", c.BaseURL, err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
	if resp.StatusCode >= 400 {
		return nil, parseAPIError(resp.StatusCode, string(body))
	}
	var rpc struct {
		Result struct {
			Content []struct {
				Text string `json:"text"`
			} `json:"content"`
			IsError bool `json:"isError"`
		} `json:"result"`
		Error *struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(body, &rpc); err != nil {
		return nil, errors.New("MCP 响应无法解析")
	}
	if rpc.Error != nil {
		return nil, fmt.Errorf("MCP 错误：%s", rpc.Error.Message)
	}
	text := ""
	if len(rpc.Result.Content) > 0 {
		text = rpc.Result.Content[0].Text
	}
	var out map[string]any
	if err := json.Unmarshal([]byte(text), &out); err != nil {
		return map[string]any{"text": text}, nil
	}
	if rpc.Result.IsError {
		return out, &APIError{Code: str(out, "code"), Message: str(out, "error")}
	}
	return out, nil
}

func str(m map[string]any, k string) string {
	if m == nil {
		return ""
	}
	if v, ok := m[k].(string); ok {
		return v
	}
	return ""
}

func num(m map[string]any, k string) int {
	if m == nil {
		return 0
	}
	switch v := m[k].(type) {
	case float64:
		return int(v)
	case int:
		return v
	case json.Number:
		n, _ := v.Int64()
		return int(n)
	}
	return 0
}

func int64Val(m map[string]any, k string) int64 {
	if m == nil {
		return 0
	}
	switch v := m[k].(type) {
	case float64:
		return int64(v)
	case int64:
		return v
	case int:
		return int64(v)
	}
	return 0
}

func mapBool(m map[string]any, k string) bool {
	if m == nil {
		return false
	}
	b, _ := m[k].(bool)
	return b
}
