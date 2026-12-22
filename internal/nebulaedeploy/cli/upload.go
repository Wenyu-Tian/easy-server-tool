package cli

import (
	"archive/tar"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/nebulaedeploy/bundlefmt"
)

const (
	defaultChunkThresholdMB = 8
	defaultChunkSizeBytes   = 4 << 20
	defaultUploadRetries    = 5
)

// uploadOptions tunes the local chunked uploader.
type uploadOptions struct {
	chunked   bool
	chunkSize int64
	threshold int64
	retries   int
	log       func(string)
}

func envCLIInt(key string, def int) int {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return def
	}
	if n, err := strconv.Atoi(v); err == nil {
		return n
	}
	return def
}

func uploadOptionsFromArgs(args []string, log func(string)) uploadOptions {
	thresholdMB := envCLIInt("NEBULA_DEPLOY_CHUNK_THRESHOLD_MB", defaultChunkThresholdMB)
	if v := flagVal(args, "--chunk-threshold-mb", ""); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			thresholdMB = n
		}
	}
	if thresholdMB < 0 {
		thresholdMB = 0
	}
	chunkSize := int64(envCLIInt("NEBULA_DEPLOY_CHUNK_SIZE", defaultChunkSizeBytes))
	if v := flagVal(args, "--chunk-size", ""); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil && n > 0 {
			chunkSize = n
		}
	}
	if chunkSize < 64<<10 {
		chunkSize = defaultChunkSizeBytes
	}
	chunked := hasFlag(args, "--chunked") || os.Getenv("NEBULA_DEPLOY_FORCE_CHUNKED") == "1" || thresholdMB == 0
	return uploadOptions{
		chunked:   chunked,
		chunkSize: chunkSize,
		threshold: int64(thresholdMB) << 20,
		retries:   defaultUploadRetries,
		log:       log,
	}
}

func (o uploadOptions) logf(format string, args ...any) {
	if o.log != nil {
		o.log(fmt.Sprintf(format, args...))
	}
}

func num64(m map[string]any, k string) int64 {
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
	case json.Number:
		n, _ := v.Int64()
		return n
	}
	return 0
}

func boolVal(m map[string]any, k string) bool {
	if m == nil {
		return false
	}
	b, _ := m[k].(bool)
	return b
}

// sha256File streams a file through sha256 without loading it into memory.
func sha256File(path string) (string, int64, error) {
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

func sha256Section(f *os.File, off, length int64) (string, error) {
	h := sha256.New()
	if _, err := io.Copy(h, io.NewSectionReader(f, off, length)); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// readBundleJSONFromPack streams the root bundle.json out of a .ndpack.
func readBundleJSONFromPack(packPath string) ([]byte, error) {
	f, err := os.Open(packPath)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return nil, errors.New("产物包不是合法的 tar.gz")
	}
	defer gz.Close()
	tr := tar.NewReader(gz)
	for {
		hdr, nerr := tr.Next()
		if errors.Is(nerr, io.EOF) {
			break
		}
		if nerr != nil {
			return nil, nerr
		}
		name := strings.TrimPrefix(hdr.Name, "./")
		if name != "bundle.json" || hdr.Typeflag != tar.TypeReg {
			continue
		}
		if hdr.Size > 4<<20 {
			return nil, errors.New("bundle.json 过大")
		}
		raw, rerr := io.ReadAll(io.LimitReader(tr, 4<<20+1))
		if rerr != nil {
			return nil, rerr
		}
		if len(raw) > 4<<20 {
			return nil, errors.New("bundle.json 过大")
		}
		return raw, nil
	}
	return nil, errors.New("产物包根目录缺少 bundle.json")
}

func loadBundleFromPackage(packPath string) (*bundlefmt.Bundle, []byte, error) {
	raw, err := readBundleJSONFromPack(packPath)
	if err != nil {
		return nil, nil, fmt.Errorf("读取产物包失败：%v", err)
	}
	var b bundlefmt.Bundle
	if err := json.Unmarshal(raw, &b); err != nil {
		return nil, nil, fmt.Errorf("产物包内的 bundle.json 无法解析：%v", err)
	}
	return &b, raw, nil
}

/* ---------------- HTTP helpers ---------------- */

func (c *Client) artifactInfo(sha string) (map[string]any, error) {
	var res map[string]any
	if err := c.doJSON("GET", "/artifacts/"+url.PathEscape(sha), nil, &res); err != nil {
		return nil, err
	}
	return res, nil
}

func (c *Client) uploadInit(appID, fileName string, size int64, sha string, chunkSize int64) (map[string]any, error) {
	body := map[string]any{
		"appId": appID, "fileName": fileName, "size": size, "sha256": sha,
	}
	if chunkSize > 0 {
		body["chunkSize"] = chunkSize
	}
	var res map[string]any
	if err := c.doJSON("POST", "/uploads/init", body, &res); err != nil {
		return nil, err
	}
	return res, nil
}

func (c *Client) uploadStatus(uploadID string) (map[string]any, error) {
	var res map[string]any
	if err := c.doJSON("GET", "/uploads/"+url.PathEscape(uploadID), nil, &res); err != nil {
		return nil, err
	}
	return res, nil
}

func (c *Client) uploadAbort(uploadID string) error {
	var res map[string]any
	return c.doJSON("POST", "/uploads/"+url.PathEscape(uploadID)+"/abort", map[string]any{}, &res)
}

func (c *Client) putChunkOnce(uploadID string, idx int, f *os.File, off, length int64, chunkSha string) (map[string]any, error) {
	u := agentBase(c.BaseURL) + "/uploads/" + url.PathEscape(uploadID) + "/chunks/" + strconv.Itoa(idx)
	req, err := http.NewRequest("PUT", u, io.NewSectionReader(f, off, length))
	if err != nil {
		return nil, err
	}
	req.ContentLength = length
	req.Header.Set("Authorization", "Bearer "+c.Token)
	req.Header.Set("Content-Type", "application/octet-stream")
	if chunkSha != "" {
		req.Header.Set("X-Chunk-Sha256", chunkSha)
	}
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return nil, fmt.Errorf("分块上传中断：%v", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode >= 400 {
		return nil, parseAPIError(resp.StatusCode, string(raw))
	}
	var out map[string]any
	_ = json.Unmarshal(raw, &out)
	return out, nil
}

func retryableUploadErr(err error) bool {
	if err == nil {
		return false
	}
	var ae *APIError
	if errors.As(err, &ae) {
		return ae.Status >= 500 || ae.Status == 429 || ae.Status == 408
	}
	// Network / EOF / connection reset: safe to retry (chunk PUT is idempotent).
	return true
}

func (c *Client) uploadChunkWithRetry(uploadID string, idx int, f *os.File, off, length int64, chunkSha string, opts uploadOptions) (map[string]any, error) {
	attempts := opts.retries
	if attempts <= 0 {
		attempts = 1
	}
	var lastErr error
	for attempt := 1; attempt <= attempts; attempt++ {
		res, err := c.putChunkOnce(uploadID, idx, f, off, length, chunkSha)
		if err == nil {
			return res, nil
		}
		lastErr = err
		if !retryableUploadErr(err) || attempt == attempts {
			break
		}
		backoff := time.Duration(150*attempt*attempt) * time.Millisecond
		if backoff > 2*time.Second {
			backoff = 2 * time.Second
		}
		opts.logf("分块 %d 上传中断（%v），第 %d/%d 次重试…", idx+1, err, attempt, attempts-1)
		time.Sleep(backoff)
	}
	return nil, lastErr
}

func (c *Client) uploadCompleteWithRetry(uploadID string, opts uploadOptions) (map[string]any, error) {
	attempts := opts.retries
	if attempts <= 0 {
		attempts = 1
	}
	var lastErr error
	path := "/uploads/" + url.PathEscape(uploadID) + "/complete"
	for attempt := 1; attempt <= attempts; attempt++ {
		var res map[string]any
		err := c.doJSON("POST", path, map[string]any{}, &res)
		if err == nil {
			return res, nil
		}
		lastErr = err
		if !retryableUploadErr(err) || attempt == attempts {
			break
		}
		backoff := time.Duration(200*attempt*attempt) * time.Millisecond
		if backoff > 3*time.Second {
			backoff = 3 * time.Second
		}
		opts.logf("合并校验请求中断（%v），第 %d/%d 次重试…", err, attempt, attempts-1)
		time.Sleep(backoff)
	}
	return nil, lastErr
}

func (c *Client) deployFromArtifact(appID, artifactID string, force, snapshot bool) (map[string]any, error) {
	var out map[string]any
	body := map[string]any{"artifactId": artifactID, "force": force, "snapshot": snapshot}
	if err := c.doJSON("POST", "/apps/"+url.PathEscape(appID)+"/deploy", body, &out); err != nil {
		return nil, err
	}
	return out, nil
}

/* ---------------- chunked upload orchestration ---------------- */

// uploadPackageChunked uploads a local .ndpack via the resumable chunk API,
// reusing cached artifacts and resuming interrupted sessions.
func (c *Client) uploadPackageChunked(appID, packPath, sha string, size int64, opts uploadOptions) (map[string]any, error) {
	info := map[string]any{"chunked": true, "sha256": sha, "sizeBytes": size}

	// 1) Pre-upload dedupe query: skip uploading when the content hash exists.
	if art, err := c.artifactInfo(sha); err == nil && boolVal(art, "exists") {
		aid := str(art, "artifactId")
		if aid == "" {
			aid = sha
		}
		info["skippedUpload"] = true
		info["deduplicated"] = true
		info["artifactId"] = aid
		info["bundleId"] = str(art, "bundleId")
		info["resumed"] = false
		info["uploadedChunks"] = 0
		opts.logf("产物已存在（内容哈希 %s…），跳过上传，复用缓存", sha[:12])
		return info, nil
	}

	// 2) init (server may resume an existing open session for same user+sha+size).
	initRes, err := c.uploadInit(appID, filepath.Base(packPath), size, sha, opts.chunkSize)
	if err != nil {
		return info, err
	}
	if boolVal(initRes, "alreadyExists") {
		aid := str(initRes, "artifactId")
		if aid == "" {
			aid = sha
		}
		info["skippedUpload"] = true
		info["deduplicated"] = true
		info["artifactId"] = aid
		info["bundleId"] = str(initRes, "bundleId")
		info["resumed"] = false
		info["uploadedChunks"] = 0
		opts.logf("产物已存在（内容哈希 %s…），跳过上传，复用缓存", sha[:12])
		return info, nil
	}
	uploadID := str(initRes, "uploadId")
	if uploadID == "" {
		return info, errors.New("服务器未返回 uploadId")
	}
	chunkSize := num64(initRes, "chunkSize")
	if chunkSize <= 0 {
		chunkSize = opts.chunkSize
	}
	totalChunks := num(initRes, "totalChunks")
	if totalChunks <= 0 {
		totalChunks = int((size + chunkSize - 1) / chunkSize)
	}
	resumed := boolVal(initRes, "resumed")
	info["uploadId"] = uploadID
	info["chunkSize"] = chunkSize
	info["totalChunks"] = totalChunks

	// 3) Resume query: learn which chunks the server already has.
	missing := make([]int, 0, totalChunks)
	for i := 0; i < totalChunks; i++ {
		missing = append(missing, i)
	}
	if st, serr := c.uploadStatus(uploadID); serr == nil {
		stStatus := str(st, "status")
		if stStatus == "completed" {
			aid := str(st, "artifactId")
			if aid == "" {
				aid = sha
			}
			info["artifactId"] = aid
			info["bundleId"] = str(st, "bundleId")
			info["deduplicated"] = boolVal(st, "deduplicated")
			info["uploadedChunks"] = 0
			info["resumed"] = true
			info["completedEarlier"] = true
			return info, nil
		}
		if stStatus != "" && stStatus != "open" {
			return info, &APIError{Code: "ND_E_UPLOAD_STATUS", Message: "上传会话状态异常：" + stStatus}
		}
		if rawMissing, ok := st["missing"].([]any); ok {
			parsed := make([]int, 0, len(rawMissing))
			for _, v := range rawMissing {
				if f, ok2 := v.(float64); ok2 {
					parsed = append(parsed, int(f))
				}
			}
			missing = parsed
		}
		if rc := num(st, "receivedChunks"); rc > 0 {
			resumed = true
		}
	}
	info["resumed"] = resumed
	if resumed {
		opts.logf("断点续传：已接收 %d/%d 块，继续上传剩余 %d 块", totalChunks-len(missing), totalChunks, len(missing))
	}

	// 4) Upload missing chunks (streamed from disk, retried on disconnect).
	f, err := os.Open(packPath)
	if err != nil {
		return info, err
	}
	defer f.Close()
	uploaded := 0
	done := totalChunks - len(missing)
	for _, idx := range missing {
		off := int64(idx) * chunkSize
		length := chunkSize
		if idx == totalChunks-1 {
			length = size - off
		}
		if off < 0 || length <= 0 || off+length > size {
			return info, fmt.Errorf("分块 %d 范围越界（offset=%d length=%d size=%d）", idx, off, length, size)
		}
		chunkSha, herr := sha256Section(f, off, length)
		if herr != nil {
			return info, fmt.Errorf("读取分块失败：%v", herr)
		}
		if _, uerr := c.uploadChunkWithRetry(uploadID, idx, f, off, length, chunkSha, opts); uerr != nil {
			info["failedChunk"] = idx
			info["uploadedChunks"] = uploaded
			return info, uerr
		}
		uploaded++
		done++
		pct := int(float64(done) * 100 / float64(totalChunks))
		opts.logf("上传中：第 %d/%d 块（%d%%）· %.1f/%.1f MB", done, totalChunks, pct, float64(off+length)/1048576, float64(size)/1048576)
	}

	// 5) complete (merge + sha256 + bundle verify + artifact store commit).
	comp, err := c.uploadCompleteWithRetry(uploadID, opts)
	if err != nil {
		info["uploadedChunks"] = uploaded
		return info, err
	}
	aid := str(comp, "artifactId")
	if aid == "" {
		aid = sha
	}
	info["artifactId"] = aid
	info["bundleId"] = str(comp, "bundleId")
	info["deduplicated"] = boolVal(comp, "deduplicated")
	info["uploadedChunks"] = uploaded
	if b, ok := comp["bundle"].(map[string]any); ok {
		info["bundle"] = b
	}
	return info, nil
}

// deployAuto picks the single-request multipart path for small packages and
// the chunked/resumable path for large ones (or when forced).
func (c *Client) deployAuto(appID, bundleRaw, packPath string, force, snapshot bool, opts uploadOptions) (map[string]any, map[string]any, error) {
	st, err := os.Stat(packPath)
	if err != nil {
		return nil, nil, err
	}
	useChunked := opts.chunked || st.Size() >= opts.threshold
	if !useChunked {
		opts.logf("产物较小（%.1f KB），使用单请求上传", float64(st.Size())/1024)
		res, err := c.deployMultipart(appID, bundleRaw, packPath, force, snapshot)
		return res, map[string]any{"chunked": false, "single": true, "mode": "multipart", "sizeBytes": st.Size()}, err
	}
	sha, size, err := sha256File(packPath)
	if err != nil {
		return nil, nil, err
	}
	opts.logf("产物较大（%.1f MB），使用分段上传（可断点续传）…", float64(size)/1048576)
	info, err := c.uploadPackageChunked(appID, packPath, sha, size, opts)
	if err != nil {
		if info != nil {
			// Older servers without the upload API: fall back to single multipart.
			var ae *APIError
			if errors.As(err, &ae) && (ae.Status == 404 || ae.Status == 405 || ae.Code == "ND_E_NOT_FOUND" || ae.Code == "ND_E_BAD_REQUEST") {
				opts.logf("服务器不支持分段上传（%s），回退为单请求上传…", err.Error())
				res, merr := c.deployMultipart(appID, bundleRaw, packPath, force, snapshot)
				return res, map[string]any{"chunked": false, "single": true, "mode": "multipart-fallback", "reason": err.Error(), "sizeBytes": size}, merr
			}
		}
		return nil, info, err
	}
	art, _ := info["artifactId"].(string)
	if art == "" {
		return nil, info, errors.New("上传完成但缺少 artifactId")
	}
	info["chunked"] = true
	info["mode"] = "chunked"
	info["single"] = false
	info["deduplicateAlias"] = nil
	if v, ok := info["deduplicated"]; !ok {
		info["deduplicated"] = false
	} else {
		_ = v
	}
	if v, ok := info["dedupe"]; !ok {
		info["dedupe"] = info["deduplicated"]
	} else {
		_ = v
	}
	if _, ok := info["uploadedChunks"]; !ok {
		info["uploadedChunks"] = 0
	}
	if _, ok := info["resumed"]; !ok {
		info["resumed"] = false
	}
	c.LastUpload = info
	opts.logf("分段上传完成并通过服务器校验，开始发布…")
	res, err := c.deployFromArtifact(appID, art, force, snapshot)
	if err != nil {
		return nil, info, err
	}
	if res != nil {
		res["upload"] = info
	}
	return res, info, nil
}

var _ = num64

func fileExistsAt(p string) bool {
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}
