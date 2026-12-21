package api

import (
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/nebula-console/nebula/internal/sshpkg"
	"github.com/nebula-console/nebula/internal/storage"
	"github.com/nebula-console/nebula/internal/store"
)

// storageState owns the transfer/backup engine and scheduler for the storage feature.
type storageState struct {
	s   *Server
	eng *storage.Engine
}

func newStorageState(s *Server) *storageState {
	st := &storageState{s: s}
	deps := storage.Deps{
		GetConnection: func(id string) (*storage.Conn, error) {
			creds, err := s.DB.GetStorageConnectionCredentials(id)
			if err != nil {
				return nil, storageErrorFrom(err)
			}
			return &storage.Conn{
				ID: creds.ID, Name: creds.Name, Provider: creds.Provider, Endpoint: creds.Endpoint,
				Region: creds.Region, AccessKeyID: creds.AccessKeyID, SecretAccessKey: creds.SecretAccessKey,
				Bucket: creds.Bucket, Prefix: creds.Prefix, ForcePathStyle: creds.ForcePathStyle,
			}, nil
		},
		GetHost: func(id string) (string, error) {
			h, err := s.DB.GetHostPublic(id)
			if err != nil {
				return "", storage.NewError("读取主机失败", 500)
			}
			if h == nil {
				return "", storage.NewError("主机不存在", 404)
			}
			return h.Name, nil
		},
		DialHost: func(id string) (*sshpkg.Conn, error) {
			c, _, err := s.dialHost(id, 20*time.Second)
			if err != nil {
				return nil, storage.NewError(sshpkg.DescribeError(err), 502)
			}
			return c, nil
		},
		Audit: func(typ, message, hostID, hostName string, meta map[string]any) {
			s.audit(typ, message, hostID, hostName, meta)
		},
		GetBackup:         s.DB.GetStorageBackupRecord,
		ListBackupRecords: s.DB.ListStorageBackupRecords,
		UpdateBackupRun: func(id string, patch store.StorageBackupRunPatch) error {
			_, err := s.DB.UpdateStorageBackupRun(id, patch)
			return err
		},
		SaveJob:  s.DB.SaveStorageJob,
		LoadJobs: s.DB.LoadStorageJobs,
	}
	st.eng = storage.NewEngine(deps)
	return st
}

func storageErrorFrom(err error) error {
	if err == nil {
		return nil
	}
	var ce *store.StorageCodedError
	if errors.As(err, &ce) {
		return storage.NewError(ce.Message, ce.Status)
	}
	return err
}

// credentials returns the resolved (plaintext) connection for an id.
func (s *Server) storageCreds(id string) (*storage.Conn, error) {
	creds, err := s.DB.GetStorageConnectionCredentials(id)
	if err != nil {
		return nil, storageErrorFrom(err)
	}
	return &storage.Conn{
		ID: creds.ID, Name: creds.Name, Provider: creds.Provider, Endpoint: creds.Endpoint,
		Region: creds.Region, AccessKeyID: creds.AccessKeyID, SecretAccessKey: creds.SecretAccessKey,
		Bucket: creds.Bucket, Prefix: creds.Prefix, ForcePathStyle: creds.ForcePathStyle,
	}, nil
}

// writeStorageErr maps an error to the unified `{ error: "中文" }` response.
func writeStorageErr(w http.ResponseWriter, err error, fallback int) {
	msg, status := storage.DescribeError(err)
	if status < 400 || status >= 600 {
		status = fallback
		if status == 0 {
			status = 400
		}
	}
	writeErr(w, status, msg)
}

/* ---------------- connections ---------------- */

func (s *Server) handleStorageListConns(w http.ResponseWriter, r *http.Request) {
	list, err := s.DB.ListStorageConnections()
	if err != nil {
		writeErr(w, 500, "读取对象存储连接列表失败")
		return
	}
	if list == nil {
		list = []store.StorageConnectionPublic{}
	}
	writeJSON(w, 200, map[string]any{"connections": list})
}

func (s *Server) handleStorageCreateConn(w http.ResponseWriter, r *http.Request) {
	var in store.StorageConnectionInput
	if err := readJSONBody(r, &in); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	conn, errMsg, errs, err := s.DB.CreateStorageConnection(in)
	if err != nil {
		writeErr(w, 500, "创建连接失败")
		return
	}
	if errMsg != "" {
		writeErrWith(w, 400, errMsg, map[string]any{"errors": errs})
		return
	}
	s.audit("storage", "新建对象存储连接「"+conn.Name+"」（"+conn.Provider+"）", "", conn.Name, map[string]any{
		"connectionId": conn.ID, "provider": conn.Provider, "endpoint": conn.Endpoint, "bucket": conn.Bucket,
	})
	writeJSON(w, 201, map[string]any{"connection": conn})
}

func (s *Server) handleStorageGetConn(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	conn, err := s.DB.GetStorageConnectionPublic(id)
	if err != nil {
		writeErr(w, 500, "读取连接失败")
		return
	}
	if conn == nil {
		writeErr(w, 404, "对象存储连接不存在")
		return
	}
	writeJSON(w, 200, map[string]any{"connection": conn})
}

func (s *Server) handleStorageUpdateConn(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	var in store.StorageConnectionInput
	if err := readJSONBody(r, &in); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	conn, errMsg, errs, status, err := s.DB.UpdateStorageConnection(id, in)
	if err != nil {
		writeErr(w, status, "更新连接失败")
		return
	}
	if errMsg != "" {
		writeErrWith(w, status, errMsg, map[string]any{"errors": errs})
		return
	}
	s.audit("storage", "更新对象存储连接「"+conn.Name+"」", "", conn.Name, map[string]any{
		"connectionId": conn.ID, "provider": conn.Provider, "endpoint": conn.Endpoint, "bucket": conn.Bucket,
	})
	writeJSON(w, 200, map[string]any{"connection": conn})
}

func (s *Server) handleStorageDeleteConn(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	conn, errMsg, status, err := s.DB.DeleteStorageConnection(id)
	if err != nil || errMsg != "" {
		writeErr(w, status, errMsg)
		return
	}
	s.audit("storage", "删除对象存储连接「"+conn.Name+"」", "", conn.Name, map[string]any{
		"connectionId": id, "provider": conn.Provider, "bucket": conn.Bucket,
	})
	writeJSON(w, 200, map[string]any{"ok": true, "id": id})
}

type storageTestDraftInput struct {
	ID              string  `json:"id"`
	Provider        *string `json:"provider"`
	Endpoint        *string `json:"endpoint"`
	Region          *string `json:"region"`
	AccessKeyID     *string `json:"accessKeyId"`
	SecretAccessKey *string `json:"secretAccessKey"`
	Bucket          *string `json:"bucket"`
	ForcePathStyle  *bool   `json:"forcePathStyle"`
}

var storagePresets = map[string]struct {
	Region         string
	ForcePathStyle bool
}{
	"aws":     {"us-east-1", false},
	"r2":      {"auto", false},
	"minio":   {"us-east-1", true},
	"aliyun":  {"oss-cn-hangzhou", false},
	"tencent": {"ap-guangzhou", false},
	"custom":  {"us-east-1", true},
}

func normalizeDraftEndpoint(raw string) string {
	ep := strings.TrimSpace(raw)
	if ep == "" {
		return ""
	}
	lower := strings.ToLower(ep)
	if !strings.HasPrefix(lower, "http://") && !strings.HasPrefix(lower, "https://") {
		ep = "https://" + ep
	}
	return strings.TrimRight(ep, "/")
}

/* POST /api/storage/connections/test — test an unsaved draft. */
func (s *Server) handleStorageTestDraft(w http.ResponseWriter, r *http.Request) {
	var b storageTestDraftInput
	if err := readJSONBody(r, &b); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	var saved *store.StorageConnectionCreds
	if id := strings.TrimSpace(b.ID); id != "" {
		if creds, err := s.DB.GetStorageConnectionCredentials(id); err == nil {
			saved = creds
		}
	}
	provider := "custom"
	if saved != nil && saved.Provider != "" {
		provider = saved.Provider
	}
	if b.Provider != nil && strings.TrimSpace(*b.Provider) != "" {
		provider = strings.TrimSpace(*b.Provider)
	}
	preset, ok := storagePresets[provider]
	if !ok {
		preset = storagePresets["custom"]
	}
	rawEndpoint := ""
	if b.Endpoint != nil {
		rawEndpoint = *b.Endpoint
	} else if saved != nil {
		rawEndpoint = saved.Endpoint
	}
	endpoint := normalizeDraftEndpoint(rawEndpoint)
	region := ""
	if b.Region != nil && strings.TrimSpace(*b.Region) != "" {
		region = strings.TrimSpace(*b.Region)
	} else if saved != nil && saved.Region != "" {
		region = saved.Region
	} else {
		region = preset.Region
	}
	accessKeyID := ""
	if b.AccessKeyID != nil && strings.TrimSpace(*b.AccessKeyID) != "" {
		accessKeyID = strings.TrimSpace(*b.AccessKeyID)
	} else if saved != nil {
		accessKeyID = saved.AccessKeyID
	}
	secret := ""
	if b.SecretAccessKey != nil {
		secret = strings.TrimSpace(*b.SecretAccessKey)
	}
	if secret == "" && saved != nil {
		secret = saved.SecretAccessKey
	}
	bucket := ""
	if b.Bucket != nil {
		bucket = strings.TrimSpace(*b.Bucket)
	} else if saved != nil {
		bucket = saved.Bucket
	}
	bucket = strings.Trim(bucket, "/")
	forcePathStyle := preset.ForcePathStyle
	if saved != nil {
		forcePathStyle = saved.ForcePathStyle
	}
	if b.ForcePathStyle != nil {
		forcePathStyle = *b.ForcePathStyle
	}
	if accessKeyID == "" {
		writeErr(w, 400, "Access Key ID 不能为空")
		return
	}
	if secret == "" {
		writeErr(w, 400, "Secret Access Key 不能为空")
		return
	}
	if endpoint == "" && provider != "aws" {
		writeErr(w, 400, "Endpoint 不能为空")
		return
	}
	res := storage.TestConnection(storage.Conn{
		Provider: provider, Endpoint: endpoint, Region: region,
		AccessKeyID: accessKeyID, SecretAccessKey: secret, Bucket: bucket,
		ForcePathStyle: forcePathStyle,
	})
	writeJSON(w, 200, res)
}

/* POST /api/storage/connections/{id}/test */
func (s *Server) handleStorageTestConn(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	creds, err := s.storageCreds(id)
	if err != nil {
		writeStorageErr(w, err, 400)
		return
	}
	res := storage.TestConnection(*creds)
	status := "offline"
	if res.OK {
		status = "online"
	}
	conn, uerr := s.DB.UpdateStorageConnectionStatus(id, status, res.Error)
	if uerr != nil && conn == nil {
		conn, _ = s.DB.GetStorageConnectionPublic(id)
	}
	msg := "对象存储连接「" + creds.Name + "」测试成功（" + strconv.FormatInt(res.LatencyMs, 10) + " ms）"
	if !res.OK {
		errTxt := res.Error
		if errTxt == "" {
			errTxt = "未知错误"
		}
		msg = "对象存储连接「" + creds.Name + "」测试失败：" + errTxt
	}
	s.audit("test", msg, "", creds.Name, map[string]any{
		"connectionId": id, "provider": creds.Provider, "endpoint": creds.Endpoint,
		"bucket": creds.Bucket, "ok": res.OK, "latencyMs": res.LatencyMs,
	})
	out := map[string]any{"ok": res.OK, "latencyMs": res.LatencyMs, "connection": conn}
	if len(res.Buckets) > 0 {
		out["buckets"] = res.Buckets
	} else if res.OK {
		out["buckets"] = []string{}
	}
	if !res.OK {
		out["error"] = res.Error
	}
	writeJSON(w, 200, out)
}

/* ---------------- objects ---------------- */

/* GET /api/storage/connections/{id}/browse */
func (s *Server) handleStorageBrowse(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	creds, err := s.storageCreds(id)
	if err != nil {
		writeStorageErr(w, err, 502)
		return
	}
	q := r.URL.Query()
	delimiter := "/"
	delimiterSet := false
	if q.Has("delimiter") {
		delimiterSet = true
		delimiter = q.Get("delimiter")
	}
	maxKeys := 0
	if v := strings.TrimSpace(q.Get("maxKeys")); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			maxKeys = n
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
	defer cancel()
	res, err := storage.Browse(ctx, *creds, storage.BrowseOptions{
		Bucket: q.Get("bucket"), Prefix: q.Get("prefix"), Delimiter: delimiter, DelimiterSet: delimiterSet,
		ContinuationToken: q.Get("continuationToken"), MaxKeys: maxKeys,
	})
	if err != nil {
		writeStorageErr(w, err, 502)
		return
	}
	writeJSON(w, 200, map[string]any{
		"connectionId": id, "bucket": res.Bucket, "prefix": res.Prefix,
		"folders": res.Folders, "objects": res.Objects,
		"nextToken": res.NextToken, "truncated": res.Truncated,
	})
}

/* GET /api/storage/connections/{id}/buckets */
func (s *Server) handleStorageBuckets(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	creds, err := s.storageCreds(id)
	if err != nil {
		writeStorageErr(w, err, 400)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	res, err := storage.ListBuckets(ctx, *creds)
	if err != nil {
		writeStorageErr(w, err, 400)
		return
	}
	out := map[string]any{"buckets": res.Buckets, "canList": res.CanList}
	if creds.Bucket != "" {
		out["bucket"] = creds.Bucket
	}
	writeJSON(w, 200, out)
}

type storageUploadedItem struct {
	Ok   bool   `json:"ok"`
	Name string `json:"name"`
	Key  string `json:"key"`
	Size int64  `json:"size"`
	ETag string `json:"etag,omitempty"`
}

type storageFailedItem struct {
	Ok    bool   `json:"ok"`
	Name  string `json:"name"`
	Key   string `json:"key,omitempty"`
	Error string `json:"error"`
}

/* POST /api/storage/connections/{id}/upload?prefix=&bucket= */
func (s *Server) handleStorageUpload(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	creds, err := s.storageCreds(id)
	if err != nil {
		writeStorageErr(w, err, 400)
		return
	}
	q := r.URL.Query()
	bucket := strings.TrimSpace(q.Get("bucket"))
	if bucket == "" {
		bucket = creds.Bucket
	}
	if bucket == "" {
		writeErr(w, 400, "尚未指定 Bucket：请先在连接配置中设置默认 Bucket")
		return
	}
	var prefix string
	if q.Has("prefix") {
		prefix, err = storage.NormalizePrefix(q.Get("prefix"))
		if err != nil {
			writeStorageErr(w, err, 400)
			return
		}
	} else {
		prefix, err = storage.NormalizePrefix(creds.Prefix)
		if err != nil {
			prefix = ""
		}
	}
	mediaType, _, merr := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if merr != nil || mediaType != "multipart/form-data" {
		writeErr(w, 400, "请求必须是 multipart/form-data 格式")
		return
	}
	if r.Body == nil {
		writeErr(w, 400, "请求体为空")
		return
	}
	mr, err := r.MultipartReader()
	if err != nil {
		writeErr(w, 400, "请求必须是 multipart/form-data 格式")
		return
	}
	client, err := storage.NewClient(*creds)
	if err != nil {
		writeStorageErr(w, err, 400)
		return
	}
	ctx := r.Context()
	uploaded := []storageUploadedItem{}
	failed := []storageFailedItem{}
	filesSeen := 0
	for {
		part, perr := mr.NextPart()
		if perr == io.EOF {
			break
		}
		if perr != nil {
			if msg, tooBig := isBodyTooLarge(perr); tooBig {
				writeErr(w, 413, msg)
				return
			}
			writeErr(w, 400, "解析上传表单失败："+perr.Error())
			return
		}
		filename := part.FileName()
		if filename == "" {
			_, _ = io.Copy(io.Discard, part)
			_ = part.Close()
			continue
		}
		filesSeen++
		name, nerr := storage.SanitizeFilename(filename)
		if nerr != nil {
			msg, _ := storage.DescribeError(nerr)
			failed = append(failed, storageFailedItem{Ok: false, Name: filename, Error: msg})
			_, _ = io.Copy(io.Discard, part)
			_ = part.Close()
			continue
		}
		key := storage.JoinKey(prefix, name)
		ct := strings.TrimSpace(part.Header.Get("Content-Type"))
		if ct == "" || strings.HasPrefix(strings.ToLower(ct), "application/octet-stream") {
			ct = storage.GuessMime(name)
		}
		res, uerr := storage.PutStream(ctx, client, bucket, key, part, -1, ct)
		_ = part.Close()
		if msg, tooBig := isBodyTooLarge(uerr); tooBig {
			writeErr(w, 413, msg)
			return
		}
		if uerr != nil {
			msg, _ := storage.DescribeError(uerr)
			if errors.Is(uerr, context.Canceled) {
				msg = "上传已取消"
			}
			failed = append(failed, storageFailedItem{Ok: false, Name: name, Key: key, Error: msg})
			continue
		}
		uploaded = append(uploaded, storageUploadedItem{Ok: true, Name: name, Key: key, Size: res.Size, ETag: res.ETag})
	}
	if filesSeen == 0 {
		writeErr(w, 400, "请求中没有文件（请使用 multipart 字段 file 上传）")
		return
	}
	if len(uploaded) > 0 {
		var totalBytes int64
		keys := make([]string, 0, len(uploaded))
		for _, u := range uploaded {
			totalBytes += u.Size
			if len(keys) < 20 {
				keys = append(keys, u.Key)
			}
		}
		prefixDisplay := ""
		if prefix != "" {
			prefixDisplay = prefix + "/"
		}
		s.audit("file-upload", "上传 "+strconv.Itoa(len(uploaded))+" 个文件到对象存储「"+creds.Name+"」"+bucket+"/"+prefixDisplay, "", creds.Name, map[string]any{
			"connectionId": id, "bucket": bucket, "prefix": prefix,
			"files": len(uploaded), "bytes": totalBytes, "keys": keys,
		})
	}
	if len(uploaded) == 0 && len(failed) > 0 {
		writeJSON(w, 400, map[string]any{
			"ok": false, "error": failed[0].Error, "count": 0, "uploaded": uploaded, "failed": failed,
		})
		return
	}
	writeJSON(w, 200, map[string]any{
		"ok": len(failed) == 0, "count": len(uploaded), "uploaded": uploaded, "failed": failed,
	})
}

/* GET /api/storage/connections/{id}/download?key=&bucket= */
func (s *Server) handleStorageDownload(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	creds, err := s.storageCreds(id)
	if err != nil {
		writeStorageErr(w, err, 502)
		return
	}
	q := r.URL.Query()
	key := strings.TrimSpace(q.Get("key"))
	if key == "" {
		writeErr(w, 400, "缺少 key 参数")
		return
	}
	bucket := strings.TrimSpace(q.Get("bucket"))
	if bucket == "" {
		bucket = creds.Bucket
	}
	if bucket == "" {
		writeErr(w, 400, "尚未指定 Bucket")
		return
	}
	if strings.HasSuffix(key, "/") {
		writeErr(w, 400, "不能直接下载文件夹，请选择其中的文件")
		return
	}
	ctx := r.Context()
	obj, err := storage.GetObject(ctx, *creds, bucket, key)
	if err != nil {
		writeStorageErr(w, err, 502)
		return
	}
	defer obj.Body.Close()
	filename := storage.BaseName(key)
	if filename == "" {
		filename = "download"
	}
	ct := obj.ContentType
	if ct == "" {
		ct = "application/octet-stream"
	}
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Content-Disposition", storage.ContentDisposition(filename, "attachment"))
	w.Header().Set("Cache-Control", "no-store")
	if obj.ContentLength > 0 {
		w.Header().Set("Content-Length", strconv.FormatInt(obj.ContentLength, 10))
	}
	w.WriteHeader(200)
	_, copyErr := io.Copy(w, obj.Body)
	if copyErr == nil {
		s.audit("file-download", "从对象存储「"+creds.Name+"」"+bucket+" 下载 "+key, "", creds.Name, map[string]any{
			"connectionId": id, "bucket": bucket, "key": key, "size": obj.ContentLength,
		})
	}
}

type storageMkdirInput struct {
	Prefix string  `json:"prefix"`
	Name   *string `json:"name"`
	Key    *string `json:"key"`
	Bucket string  `json:"bucket"`
}

/* POST /api/storage/connections/{id}/mkdir */
func (s *Server) handleStorageMkdir(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	var b storageMkdirInput
	if err := readJSONBody(r, &b); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	creds, err := s.storageCreds(id)
	if err != nil {
		writeStorageErr(w, err, 400)
		return
	}
	bucket := strings.TrimSpace(b.Bucket)
	if bucket == "" {
		bucket = creds.Bucket
	}
	if bucket == "" {
		writeErr(w, 400, "尚未指定 Bucket")
		return
	}
	var key string
	if b.Name == nil && b.Key != nil && strings.TrimSpace(*b.Key) != "" {
		k, nerr := storage.NormalizePrefix(*b.Key)
		if nerr != nil {
			writeStorageErr(w, nerr, 400)
			return
		}
		if k == "" {
			writeErr(w, 400, "名称不能为空")
			return
		}
		key = k + "/"
	} else {
		name := ""
		if b.Name != nil {
			name = *b.Name
		}
		validName, nerr := storage.ValidateObjectName(name)
		if nerr != nil {
			writeStorageErr(w, nerr, 400)
			return
		}
		prefix, perr := storage.NormalizePrefix(b.Prefix)
		if perr != nil {
			writeStorageErr(w, perr, 400)
			return
		}
		if prefix != "" {
			key = prefix + "/" + validName + "/"
		} else {
			key = validName + "/"
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	client, err := storage.NewClient(*creds)
	if err != nil {
		writeStorageErr(w, err, 400)
		return
	}
	if _, err := storage.PutEmpty(ctx, client, bucket, key, storage.GuessMime(key)); err != nil {
		writeStorageErr(w, err, 400)
		return
	}
	s.audit("mkdir", "在对象存储「"+creds.Name+"」"+bucket+" 中新建文件夹 "+key, "", creds.Name, map[string]any{
		"connectionId": id, "bucket": bucket, "key": key,
	})
	writeJSON(w, 201, map[string]any{"ok": true, "key": key})
}

type storageRenameInput struct {
	FromKey string `json:"fromKey"`
	ToKey   string `json:"toKey"`
	Bucket  string `json:"bucket"`
}

/* POST /api/storage/connections/{id}/rename */
func (s *Server) handleStorageRename(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	var b storageRenameInput
	if err := readJSONBody(r, &b); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	creds, err := s.storageCreds(id)
	if err != nil {
		writeStorageErr(w, err, 400)
		return
	}
	fromKey := strings.TrimSpace(b.FromKey)
	toKey := strings.TrimSpace(b.ToKey)
	if fromKey == "" || toKey == "" {
		writeErr(w, 400, "源 key 与目标 key 不能为空")
		return
	}
	bucket := strings.TrimSpace(b.Bucket)
	if bucket == "" {
		bucket = creds.Bucket
	}
	if bucket == "" {
		writeErr(w, 400, "尚未指定 Bucket")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 120*time.Second)
	defer cancel()
	res, err := storage.RenameObject(ctx, *creds, bucket, fromKey, toKey)
	if err != nil {
		writeStorageErr(w, err, 400)
		return
	}
	s.audit("rename", "重命名对象存储「"+creds.Name+"」"+bucket+" 中的 "+fromKey+" → "+toKey, "", creds.Name, map[string]any{
		"connectionId": id, "bucket": bucket, "fromKey": fromKey, "toKey": toKey, "copied": res.Copied,
	})
	writeJSON(w, 200, map[string]any{"ok": true, "fromKey": res.FromKey, "toKey": res.ToKey, "copied": res.Copied})
}

type storageDeleteInput struct {
	Keys      []string `json:"keys"`
	Recursive bool     `json:"recursive"`
	Bucket    string   `json:"bucket"`
}

/* POST /api/storage/connections/{id}/delete */
func (s *Server) handleStorageDelete(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	var b storageDeleteInput
	if err := readJSONBody(r, &b); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	creds, err := s.storageCreds(id)
	if err != nil {
		writeStorageErr(w, err, 400)
		return
	}
	if len(b.Keys) == 0 {
		writeErr(w, 400, "请选择要删除的对象")
		return
	}
	bucket := strings.TrimSpace(b.Bucket)
	if bucket == "" {
		bucket = creds.Bucket
	}
	if bucket == "" {
		writeErr(w, 400, "尚未指定 Bucket")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 120*time.Second)
	defer cancel()
	res, err := storage.DeleteObjects(ctx, *creds, bucket, b.Keys, b.Recursive)
	if err != nil {
		writeStorageErr(w, err, 400)
		return
	}
	auditKeys := b.Keys
	if len(auditKeys) > 20 {
		auditKeys = auditKeys[:20]
	}
	s.audit("delete", "删除对象存储「"+creds.Name+"」"+bucket+" 中的 "+strconv.Itoa(res.ExpandedKeys)+" 个对象", "", creds.Name, map[string]any{
		"connectionId": id, "bucket": bucket, "keys": auditKeys, "deleted": res.ExpandedKeys, "recursive": b.Recursive,
	})
	writeJSON(w, 200, map[string]any{
		"ok": true, "deleted": res.Deleted, "expandedKeys": res.ExpandedKeys, "keys": b.Keys,
	})
}

type storagePresignInput struct {
	Key        string   `json:"key"`
	ExpiresSec *float64 `json:"expiresSec"`
	Download   bool     `json:"download"`
	Bucket     string   `json:"bucket"`
}

/* POST /api/storage/connections/{id}/presign */
func (s *Server) handleStoragePresign(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	var b storagePresignInput
	if err := readJSONBody(r, &b); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	creds, err := s.storageCreds(id)
	if err != nil {
		writeStorageErr(w, err, 400)
		return
	}
	key := strings.TrimSpace(b.Key)
	if key == "" {
		writeErr(w, 400, "缺少对象 key")
		return
	}
	bucket := strings.TrimSpace(b.Bucket)
	if bucket == "" {
		bucket = creds.Bucket
	}
	if bucket == "" {
		writeErr(w, 400, "尚未指定 Bucket")
		return
	}
	expiresSec := 3600
	if b.ExpiresSec != nil {
		expiresSec = int(*b.ExpiresSec)
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	res, err := storage.PresignGet(ctx, *creds, bucket, key, expiresSec, b.Download)
	if err != nil {
		writeStorageErr(w, err, 400)
		return
	}
	minutes := (res.ExpiresSec + 59) / 60
	s.audit("storage", "生成分享链接："+creds.Name+"/"+bucket+"/"+key+"（有效期 "+strconv.Itoa(minutes)+" 分钟）", "", creds.Name, map[string]any{
		"connectionId": id, "bucket": bucket, "key": key, "expiresSec": res.ExpiresSec, "download": b.Download,
	})
	writeJSON(w, 200, map[string]any{
		"url": res.URL, "expiresAt": res.ExpiresAt, "expiresSec": res.ExpiresSec, "key": res.Key, "bucket": res.Bucket,
	})
}

/* ---------------- remote / transfer ---------------- */

/* GET /api/storage/remote/list?hostId=&path= */
func (s *Server) handleStorageRemoteList(w http.ResponseWriter, r *http.Request) {
	hostID := strings.TrimSpace(r.URL.Query().Get("hostId"))
	if hostID == "" {
		writeErr(w, 400, "缺少 hostId 参数")
		return
	}
	host, err := s.DB.GetHostPublic(hostID)
	if err != nil {
		writeErr(w, 500, "读取主机失败")
		return
	}
	if host == nil {
		writeErr(w, 404, "主机不存在")
		return
	}
	path := queryStr(r, "path", "/")
	res, err := storage.ListRemoteDir(hostID, host.Name, path, func() (*sshpkg.Conn, error) {
		c, _, derr := s.dialHost(hostID, 15*time.Second)
		return c, derr
	})
	if err != nil {
		writeStorageErr(w, err, 502)
		return
	}
	writeJSON(w, 200, res)
}

/* GET /api/storage/transfer?limit=20 */
func (s *Server) handleStorageTransferList(w http.ResponseWriter, r *http.Request) {
	limit := 20
	if v := strings.TrimSpace(r.URL.Query().Get("limit")); v != "" {
		if n, err := strconv.ParseFloat(v, 64); err == nil {
			if n > 0 {
				limit = int(n)
			} else {
				limit = 1
			}
		}
	}
	jobs := s.storeS.eng.ListJobs(limit)
	if jobs == nil {
		jobs = []*storage.Job{}
	}
	writeJSON(w, 200, map[string]any{"jobs": jobs})
}

/* POST /api/storage/transfer */
func (s *Server) handleStorageTransferCreate(w http.ResponseWriter, r *http.Request) {
	var in storage.TransferInput
	if err := readJSONBody(r, &in); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	job, err := s.storeS.eng.StartTransferJob(in)
	if err != nil {
		writeStorageErr(w, err, 400)
		return
	}
	writeJSON(w, 202, map[string]any{"job": job})
}

/* GET /api/storage/transfer/{jobId} */
func (s *Server) handleStorageTransferGet(w http.ResponseWriter, r *http.Request) {
	jobID := pathParam(r, "jobId")
	job := s.storeS.eng.GetJob(jobID)
	if job == nil {
		writeErr(w, 404, "传输任务不存在")
		return
	}
	writeJSON(w, 200, map[string]any{"job": job})
}

/* POST /api/storage/transfer/{jobId}/cancel */
func (s *Server) handleStorageTransferCancel(w http.ResponseWriter, r *http.Request) {
	jobID := pathParam(r, "jobId")
	job := s.storeS.eng.CancelTransferJob(jobID)
	if job == nil {
		writeErr(w, 404, "传输任务不存在")
		return
	}
	writeJSON(w, 200, map[string]any{"job": job})
}

/* ---------------- backups ---------------- */

/* GET /api/storage/backups */
func (s *Server) handleStorageListBackups(w http.ResponseWriter, r *http.Request) {
	list, err := s.DB.ListStorageBackups()
	if err != nil {
		writeErr(w, 500, "读取定时备份任务失败")
		return
	}
	if list == nil {
		list = []store.StorageBackup{}
	}
	sched := s.storeS.eng.SchedulerStatus()
	writeJSON(w, 200, map[string]any{"backups": list, "scheduler": sched})
}

/* POST /api/storage/backups */
func (s *Server) handleStorageCreateBackup(w http.ResponseWriter, r *http.Request) {
	var in store.StorageBackupInput
	if err := readJSONBody(r, &in); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	backup, errMsg, errs, err := s.DB.CreateStorageBackup(in)
	if err != nil {
		writeErr(w, 500, "创建备份任务失败")
		return
	}
	if errMsg != "" {
		writeErrWith(w, 400, errMsg, map[string]any{"errors": errs})
		return
	}
	s.audit("storage", "新建定时备份任务「"+backup.Name+"」（每 "+strconv.Itoa(backup.IntervalMinutes)+" 分钟）", "", "", map[string]any{
		"kind": "backup-create", "backupId": backup.ID, "connectionId": backup.ConnectionID,
		"hostId": backup.HostID, "remotePath": backup.RemotePath, "prefix": backup.Prefix,
		"intervalMinutes": backup.IntervalMinutes,
	})
	writeJSON(w, 201, map[string]any{"backup": backup})
}

/* GET /api/storage/backups/{id} */
func (s *Server) handleStorageGetBackup(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	backup, err := s.DB.GetStorageBackup(id)
	if err != nil {
		writeErr(w, 500, "读取定时备份任务失败")
		return
	}
	if backup == nil {
		writeErr(w, 404, "定时备份任务不存在")
		return
	}
	writeJSON(w, 200, map[string]any{"backup": backup})
}

/* PATCH/PUT /api/storage/backups/{id} */
func (s *Server) handleStorageUpdateBackup(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	var in store.StorageBackupInput
	if err := readJSONBody(r, &in); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	backup, errMsg, errs, status, err := s.DB.UpdateStorageBackup(id, in)
	if err != nil {
		writeErr(w, status, "更新备份任务失败")
		return
	}
	if errMsg != "" {
		writeErrWith(w, status, errMsg, map[string]any{"errors": errs})
		return
	}
	s.audit("storage", "更新定时备份任务「"+backup.Name+"」", "", "", map[string]any{
		"kind": "backup-update", "backupId": id, "enabled": backup.Enabled,
		"intervalMinutes": backup.IntervalMinutes, "prefix": backup.Prefix,
	})
	writeJSON(w, 200, map[string]any{"backup": backup})
}

/* DELETE /api/storage/backups/{id} */
func (s *Server) handleStorageDeleteBackup(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	backup, errMsg, status, err := s.DB.DeleteStorageBackup(id)
	if err != nil || errMsg != "" {
		writeErr(w, status, errMsg)
		return
	}
	name := id
	if backup != nil && backup.Name != "" {
		name = backup.Name
	}
	s.audit("storage", "删除定时备份任务「"+name+"」", "", "", map[string]any{
		"kind": "backup-delete", "backupId": id,
	})
	writeJSON(w, 200, map[string]any{"ok": true, "id": id})
}

/* POST /api/storage/backups/{id}/run */
func (s *Server) handleStorageRunBackup(w http.ResponseWriter, r *http.Request) {
	id := pathParam(r, "id")
	backup, job, err := s.storeS.eng.StartBackupRun(id, "manual")
	if err != nil {
		msg, status := storage.DescribeError(err)
		if status < 400 || status >= 600 {
			status = 400
		}
		if backup != nil {
			writeJSON(w, status, map[string]any{"error": msg, "backup": backup})
			return
		}
		writeErr(w, status, msg)
		return
	}
	writeJSON(w, 202, map[string]any{"backup": backup, "job": job})
}

var _ = fmt.Sprintf
