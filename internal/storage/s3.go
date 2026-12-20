package storage

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
)

// Conn is the resolved (plaintext) connection configuration used by S3 operations.
type Conn struct {
	ID              string
	Name            string
	Provider        string
	Endpoint        string
	Region          string
	AccessKeyID     string
	SecretAccessKey string
	Bucket          string
	Prefix          string
	ForcePathStyle  bool
}

const defaultPartSize = 8 * 1024 * 1024

// ResolveEndpoint returns the effective endpoint for a connection (AWS derives from region).
func ResolveEndpoint(conn Conn) string {
	ep := strings.TrimSpace(conn.Endpoint)
	if ep != "" {
		return ep
	}
	if conn.Provider == "aws" {
		region := conn.Region
		if region == "" {
			region = "us-east-1"
		}
		return "https://s3." + region + ".amazonaws.com"
	}
	return ""
}

// NewClient builds a minio client for the connection.
func NewClient(conn Conn) (*minio.Client, error) {
	endpoint := ResolveEndpoint(conn)
	if endpoint == "" {
		return nil, NewError("Endpoint 不能为空，请检查连接配置", 400)
	}
	if conn.AccessKeyID == "" || conn.SecretAccessKey == "" {
		return nil, NewError("缺少 Access Key ID 或 Secret Access Key", 400)
	}
	u, err := url.Parse(endpoint)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return nil, NewError("Endpoint 格式无效，请检查连接配置", 400)
	}
	secure := u.Scheme == "https"
	lookup := minio.BucketLookupAuto
	if conn.ForcePathStyle {
		lookup = minio.BucketLookupPath
	}
	region := conn.Region
	if region == "" {
		region = "us-east-1"
	}
	opts := &minio.Options{
		Creds:        credentials.NewStaticV4(conn.AccessKeyID, conn.SecretAccessKey, ""),
		Secure:       secure,
		Region:       region,
		BucketLookup: lookup,
		MaxRetries:   2,
		// Path-style endpoints normally carry no bucket subdomain; host is enough.
		Transport: defaultTransport(),
	}
	client, err := minio.New(u.Host, opts)
	if err != nil {
		return nil, NewError("创建对象存储客户端失败："+err.Error(), 400)
	}
	return client, nil
}

// PutObjectResult captures the result of a streaming object upload.
type PutObjectResult struct {
	Key  string
	ETag string
	Size int64
}

func putObjectOptions(contentType string) minio.PutObjectOptions {
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	return minio.PutObjectOptions{
		ContentType:          contentType,
		PartSize:             defaultPartSize,
		DisableContentSha256: true,
	}
}

// PutStream streams an object to S3. When size >= 0 it is sent with a known length
// (single PUT when <= partSize, multipart otherwise). When size < 0 the stream is
// buffered up to one part first: small payloads become a single PUT, larger ones a
// multipart upload. Never buffers the whole object in memory.
func PutStream(ctx context.Context, client *minio.Client, bucket, key string, r io.Reader, size int64, contentType string) (PutObjectResult, error) {
	core := minio.Core{Client: client}
	opts := putObjectOptions(contentType)
	if contentType == "" {
		contentType = GuessMime(key)
	}
	if size >= 0 {
		if size <= defaultPartSize {
			data := make([]byte, size)
			if size > 0 {
				if _, err := io.ReadFull(r, data); err != nil {
					return PutObjectResult{}, err
				}
			}
			info, err := core.PutObject(ctx, bucket, key, bytes.NewReader(data), int64(len(data)), "", "", opts)
			if err != nil {
				return PutObjectResult{}, err
			}
			return PutObjectResult{Key: key, ETag: strings.Trim(info.ETag, `"`), Size: int64(len(data))}, nil
		}
		return putMultipartKnown(ctx, core, bucket, key, r, size, opts)
	}
	// Unknown length: read the first part into a buffer.
	first := make([]byte, defaultPartSize)
	n, err := io.ReadFull(r, first)
	if err == io.EOF || err == io.ErrUnexpectedEOF {
		buf := first[:n]
		info, perr := core.PutObject(ctx, bucket, key, bytes.NewReader(buf), int64(len(buf)), "", "", opts)
		if perr != nil {
			return PutObjectResult{}, perr
		}
		return PutObjectResult{Key: key, ETag: strings.Trim(info.ETag, `"`), Size: int64(len(buf))}, nil
	}
	if err != nil {
		return PutObjectResult{}, err
	}
	return putMultipartWithFirst(ctx, core, bucket, key, first[:n], r, opts)
}

func putMultipartKnown(ctx context.Context, core minio.Core, bucket, key string, r io.Reader, size int64, opts minio.PutObjectOptions) (PutObjectResult, error) {
	uploadID, err := core.NewMultipartUpload(ctx, bucket, key, opts)
	if err != nil {
		return PutObjectResult{}, err
	}
	abort := func() {
		actx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = core.AbortMultipartUpload(actx, bucket, key, uploadID)
	}
	var parts []minio.CompletePart
	remaining := size
	partNum := 1
	buf := make([]byte, defaultPartSize)
	for remaining > 0 {
		if ctx.Err() != nil {
			abort()
			return PutObjectResult{}, ctx.Err()
		}
		chunk := int64(len(buf))
		if remaining < chunk {
			chunk = remaining
		}
		if _, err := io.ReadFull(r, buf[:chunk]); err != nil {
			abort()
			return PutObjectResult{}, err
		}
		if err := ctx.Err(); err != nil {
			abort()
			return PutObjectResult{}, err
		}
		part, err := core.PutObjectPart(ctx, bucket, key, uploadID, partNum, bytes.NewReader(buf[:chunk]), chunk,
			minio.PutObjectPartOptions{DisableContentSha256: true})
		if err != nil {
			abort()
			return PutObjectResult{}, err
		}
		parts = append(parts, minio.CompletePart{PartNumber: partNum, ETag: part.ETag})
		remaining -= chunk
		partNum++
	}
	info, err := core.CompleteMultipartUpload(ctx, bucket, key, uploadID, parts, opts)
	if err != nil {
		abort()
		return PutObjectResult{}, err
	}
	return PutObjectResult{Key: key, ETag: strings.Trim(info.ETag, `"`), Size: size}, nil
}

func putMultipartWithFirst(ctx context.Context, core minio.Core, bucket, key string, first []byte, r io.Reader, opts minio.PutObjectOptions) (PutObjectResult, error) {
	uploadID, err := core.NewMultipartUpload(ctx, bucket, key, opts)
	if err != nil {
		return PutObjectResult{}, err
	}
	abort := func() {
		actx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = core.AbortMultipartUpload(actx, bucket, key, uploadID)
	}
	var parts []minio.CompletePart
	partNum := 1
	total := int64(0)
	part, err := core.PutObjectPart(ctx, bucket, key, uploadID, partNum, bytes.NewReader(first), int64(len(first)),
		minio.PutObjectPartOptions{DisableContentSha256: true})
	if err != nil {
		abort()
		return PutObjectResult{}, err
	}
	parts = append(parts, minio.CompletePart{PartNumber: partNum, ETag: part.ETag})
	total += int64(len(first))
	partNum++
	buf := make([]byte, defaultPartSize)
	for {
		if ctx.Err() != nil {
			abort()
			return PutObjectResult{}, ctx.Err()
		}
		n, rerr := io.ReadFull(r, buf)
		if n > 0 {
			part, perr := core.PutObjectPart(ctx, bucket, key, uploadID, partNum, bytes.NewReader(buf[:n]), int64(n),
				minio.PutObjectPartOptions{DisableContentSha256: true})
			if perr != nil {
				abort()
				return PutObjectResult{}, perr
			}
			parts = append(parts, minio.CompletePart{PartNumber: partNum, ETag: part.ETag})
			total += int64(n)
			partNum++
		}
		if rerr == io.EOF || rerr == io.ErrUnexpectedEOF {
			break
		}
		if rerr != nil {
			abort()
			return PutObjectResult{}, rerr
		}
	}
	info, err := core.CompleteMultipartUpload(ctx, bucket, key, uploadID, parts, opts)
	if err != nil {
		abort()
		return PutObjectResult{}, err
	}
	return PutObjectResult{Key: key, ETag: strings.Trim(info.ETag, `"`), Size: total}, nil
}

// PutEmpty creates a 0-byte object (folder marker or empty file).
func PutEmpty(ctx context.Context, client *minio.Client, bucket, key, contentType string) (PutObjectResult, error) {
	core := minio.Core{Client: client}
	if contentType == "" {
		contentType = GuessMime(key)
	}
	opts := putObjectOptions(contentType)
	info, err := core.PutObject(ctx, bucket, key, bytes.NewReader(nil), 0, "", "", opts)
	if err != nil {
		return PutObjectResult{}, err
	}
	return PutObjectResult{Key: key, ETag: strings.Trim(info.ETag, `"`), Size: 0}, nil
}

// TestResult mirrors the old test endpoint response.
type TestResult struct {
	OK        bool     `json:"ok"`
	LatencyMs int64    `json:"latencyMs"`
	Buckets   []string `json:"buckets,omitempty"`
	Error     string   `json:"error,omitempty"`
}

// TestConnection checks connectivity: HeadBucket when a bucket is configured,
// otherwise ListBuckets; best-effort returns visible bucket names.
func TestConnection(conn Conn) TestResult {
	started := time.Now()
	res := TestResult{}
	client, err := NewClient(conn)
	if err != nil {
		msg, _ := DescribeError(err)
		res.Error = msg
		res.LatencyMs = time.Since(started).Milliseconds()
		return res
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	if conn.Bucket != "" {
		exists, err := client.BucketExists(ctx, conn.Bucket)
		if err != nil {
			msg, _ := DescribeError(err)
			if strings.Contains(msg, "Bucket 或对象不存在") || strings.Contains(msg, "Bucket 不存在") {
				msg = "Bucket「" + conn.Bucket + "」不存在或无权限访问"
			}
			res.Error = msg
			res.LatencyMs = time.Since(started).Milliseconds()
			return res
		}
		if !exists {
			res.Error = "Bucket「" + conn.Bucket + "」不存在或无权限访问"
			res.LatencyMs = time.Since(started).Milliseconds()
			return res
		}
	} else {
		buckets, err := listBucketNames(ctx, client)
		if err != nil {
			msg, _ := DescribeError(err)
			res.Error = msg
			res.LatencyMs = time.Since(started).Milliseconds()
			return res
		}
		res.Buckets = buckets
	}
	if res.Buckets == nil {
		if buckets, lerr := listBucketNames(ctx, client); lerr == nil {
			res.Buckets = buckets
		}
	}
	if res.Buckets == nil {
		empty := []string{}
		res.Buckets = empty
	}
	res.OK = true
	res.LatencyMs = time.Since(started).Milliseconds()
	return res
}

func listBucketNames(ctx context.Context, client *minio.Client) ([]string, error) {
	infos, err := client.ListBuckets(ctx)
	if err != nil {
		return nil, err
	}
	names := make([]string, 0, len(infos))
	for _, b := range infos {
		if b.Name != "" {
			names = append(names, b.Name)
		}
	}
	sort.Strings(names)
	return names, nil
}

// ListBucketsResult is the /buckets response payload.
type ListBucketsResult struct {
	Buckets []string `json:"buckets"`
	CanList bool     `json:"canList"`
}

// ListBuckets lists visible buckets, degrading to the default bucket when ListBuckets is denied.
func ListBuckets(ctx context.Context, conn Conn) (ListBucketsResult, error) {
	client, err := NewClient(conn)
	if err != nil {
		return ListBucketsResult{}, err
	}
	names, err := listBucketNames(ctx, client)
	if err != nil {
		code := errorCode(err)
		switch code {
		case "AccessDenied", "NotImplemented", "MethodNotAllowed", "AllAccessDisabled":
			out := []string{}
			if conn.Bucket != "" {
				out = []string{conn.Bucket}
			}
			return ListBucketsResult{Buckets: out, CanList: false}, nil
		}
		return ListBucketsResult{}, err
	}
	if names == nil {
		names = []string{}
	}
	return ListBucketsResult{Buckets: names, CanList: true}, nil
}

func errorCode(err error) string {
	var er minio.ErrorResponse
	if errors.As(err, &er) {
		return er.Code
	}
	return ""
}

// Folder is a browse folder entry.
type Folder struct {
	Prefix string `json:"prefix"`
	Name   string `json:"name"`
}

// Object is a browse object entry.
type Object struct {
	Key          string `json:"key"`
	Name         string `json:"name"`
	Size         int64  `json:"size"`
	LastModified string `json:"lastModified,omitempty"`
	ETag         string `json:"etag,omitempty"`
	StorageClass string `json:"storageClass,omitempty"`
}

// BrowseResult is the browse response payload.
type BrowseResult struct {
	Bucket    string   `json:"bucket"`
	Prefix    string   `json:"prefix"`
	Folders   []Folder `json:"folders"`
	Objects   []Object `json:"objects"`
	NextToken string   `json:"nextToken,omitempty"`
	Truncated bool     `json:"truncated"`
}

func bucketFor(conn Conn, bucket string) (string, error) {
	b := strings.TrimSpace(bucket)
	if b == "" {
		b = strings.TrimSpace(conn.Bucket)
	}
	if b == "" {
		return "", NewError("尚未指定 Bucket：请在连接配置中填写默认 Bucket，或在页面顶部选择 Bucket", 400)
	}
	return b, nil
}

// BrowseOptions are the parameters for Browse.
type BrowseOptions struct {
	Bucket            string
	Prefix            string
	Delimiter         string
	DelimiterSet      bool
	ContinuationToken string
	MaxKeys           int
}

// Browse lists a bucket with delimiter-based folder emulation and continuation tokens.
func Browse(ctx context.Context, conn Conn, opts BrowseOptions) (BrowseResult, error) {
	bucket, err := bucketFor(conn, opts.Bucket)
	if err != nil {
		return BrowseResult{}, err
	}
	delimiter := opts.Delimiter
	if !opts.DelimiterSet {
		delimiter = "/"
	}
	prefix := strings.TrimLeft(opts.Prefix, "/")
	if strings.ContainsRune(prefix, 0) {
		return BrowseResult{}, NewError("前缀包含非法字符", 400)
	}
	if delimiter == "/" && prefix != "" {
		prefix = strings.TrimRight(prefix, "/") + "/"
	}
	maxKeys := opts.MaxKeys
	if maxKeys <= 0 {
		maxKeys = 200
	}
	if maxKeys > 1000 {
		maxKeys = 1000
	}
	client, err := NewClient(conn)
	if err != nil {
		return BrowseResult{}, err
	}
	core := minio.Core{Client: client}
	res, err := core.ListObjectsV2(bucket, prefix, "", opts.ContinuationToken, delimiter, maxKeys)
	if err != nil {
		return BrowseResult{}, err
	}
	folders := make([]Folder, 0, len(res.CommonPrefixes))
	for _, p := range res.CommonPrefixes {
		if p.Prefix == "" {
			continue
		}
		folders = append(folders, Folder{Prefix: p.Prefix, Name: folderNameFromPrefix(p.Prefix, prefix)})
	}
	objects := make([]Object, 0, len(res.Contents))
	for _, o := range res.Contents {
		if o.Key == "" || o.Key == prefix {
			continue
		}
		rel := strings.TrimPrefix(o.Key, prefix)
		if delimiter == "/" && (rel == "" || strings.Contains(rel, "/")) {
			continue
		}
		obj := Object{
			Key:  o.Key,
			Name: BaseName(o.Key),
			Size: o.Size,
		}
		if delimiter == "/" {
			obj.Name = rel
		}
		if !o.LastModified.IsZero() {
			obj.LastModified = o.LastModified.UTC().Format("2006-01-02T15:04:05.000Z")
		}
		if o.ETag != "" {
			obj.ETag = strings.Trim(o.ETag, `"`)
		}
		if o.StorageClass != "" {
			obj.StorageClass = o.StorageClass
		}
		objects = append(objects, obj)
	}
	out := BrowseResult{
		Bucket: bucket, Prefix: prefix, Folders: folders, Objects: objects,
		Truncated: res.IsTruncated,
	}
	if res.IsTruncated {
		out.NextToken = res.NextContinuationToken
	}
	return out, nil
}

func folderNameFromPrefix(prefix, basePrefix string) string {
	rel := strings.TrimSuffix(strings.TrimPrefix(prefix, basePrefix), "/")
	idx := strings.LastIndex(rel, "/")
	if idx >= 0 {
		return rel[idx+1:]
	}
	if rel != "" {
		return rel
	}
	return prefix
}

// ListObjectInfo is a lightweight listed object.
type ListObjectInfo struct {
	Key          string
	Size         int64
	LastModified string
	ETag         string
}

// ListAllObjects lists all objects under a prefix (recursive).
func ListAllObjects(ctx context.Context, conn Conn, bucket, prefix string) ([]ListObjectInfo, error) {
	client, err := NewClient(conn)
	if err != nil {
		return nil, err
	}
	return listAllWithClient(ctx, client, bucket, prefix)
}

func listAllWithClient(ctx context.Context, client *minio.Client, bucket, prefix string) ([]ListObjectInfo, error) {
	ch := client.ListObjects(ctx, bucket, minio.ListObjectsOptions{Prefix: prefix, Recursive: true, MaxKeys: 1000})
	out := []ListObjectInfo{}
	for o := range ch {
		if o.Err != nil {
			if IsCanceled(ctx.Err()) {
				return nil, ctx.Err()
			}
			return nil, o.Err
		}
		if o.Key == "" {
			continue
		}
		info := ListObjectInfo{Key: o.Key, Size: o.Size, ETag: strings.Trim(o.ETag, `"`)}
		if !o.LastModified.IsZero() {
			info.LastModified = o.LastModified.UTC().Format("2006-01-02T15:04:05.000Z")
		}
		out = append(out, info)
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// DeleteResult is the /delete response payload.
type DeleteResult struct {
	Deleted      int
	ExpandedKeys int
	Keys         []string
	Folders      []string
}

// DeleteObjects deletes objects; recursive=true expands keys ending with "/" to all children.
func DeleteObjects(ctx context.Context, conn Conn, bucket string, keys []string, recursive bool) (DeleteResult, error) {
	b, err := bucketFor(conn, bucket)
	if err != nil {
		return DeleteResult{}, err
	}
	inputKeys := make([]string, 0, len(keys))
	for _, k := range keys {
		k = strings.TrimSpace(k)
		if k != "" {
			inputKeys = append(inputKeys, k)
		}
	}
	if len(inputKeys) == 0 {
		return DeleteResult{}, NewError("缺少要删除的对象 key", 400)
	}
	if len(inputKeys) > 5000 {
		return DeleteResult{}, NewError("单次删除的对象数量过多", 400)
	}
	client, err := NewClient(conn)
	if err != nil {
		return DeleteResult{}, err
	}
	core := minio.Core{Client: client}
	expandedSet := map[string]bool{}
	order := []string{}
	add := func(k string) {
		if !expandedSet[k] {
			expandedSet[k] = true
			order = append(order, k)
		}
	}
	folderKeys := []string{}
	for _, key := range inputKeys {
		if recursive && strings.HasSuffix(key, "/") {
			folderKeys = append(folderKeys, key)
			children, err := listAllWithClient(ctx, client, b, key)
			if err != nil {
				return DeleteResult{}, err
			}
			for _, child := range children {
				add(child.Key)
			}
			add(key)
		} else {
			add(key)
		}
	}
	deleted := 0
	for i := 0; i < len(order); i += 1000 {
		end := i + 1000
		if end > len(order) {
			end = len(order)
		}
		batch := order[i:end]
		err := removeBatch(ctx, core, b, batch)
		if err != nil {
			code := errorCode(err)
			if code == "NotImplemented" || code == "MethodNotAllowed" {
				for _, k := range batch {
					if err := core.RemoveObject(ctx, b, k, minio.RemoveObjectOptions{}); err != nil {
						return DeleteResult{}, err
					}
					deleted++
				}
				continue
			}
			return DeleteResult{}, err
		}
		deleted += len(batch)
	}
	return DeleteResult{Deleted: deleted, ExpandedKeys: len(order), Keys: inputKeys, Folders: folderKeys}, nil
}

func removeBatch(ctx context.Context, core minio.Core, bucket string, keys []string) error {
	objCh := make(chan minio.ObjectInfo, len(keys))
	go func() {
		for _, k := range keys {
			objCh <- minio.ObjectInfo{Key: k}
		}
		close(objCh)
	}()
	var firstErr error
	var once sync.Once
	for e := range core.RemoveObjects(ctx, bucket, objCh, minio.RemoveObjectsOptions{}) {
		if e.Err != nil && e.Err.Error() != "unexpected remove object error result" {
			once.Do(func() { firstErr = e.Err })
		}
	}
	if firstErr != nil {
		return firstErr
	}
	return nil
}

// HeadObjectResult is object metadata.
type HeadObjectResult struct {
	Key          string
	Size         int64
	ETag         string
	LastModified string
	ContentType  string
}

// HeadObject stats an object.
func HeadObject(ctx context.Context, conn Conn, bucket, key string) (HeadObjectResult, error) {
	client, err := NewClient(conn)
	if err != nil {
		return HeadObjectResult{}, err
	}
	return headWithClient(ctx, client, bucket, key)
}

func headWithClient(ctx context.Context, client *minio.Client, bucket, key string) (HeadObjectResult, error) {
	o, err := client.StatObject(ctx, bucket, key, minio.StatObjectOptions{})
	if err != nil {
		return HeadObjectResult{}, err
	}
	out := HeadObjectResult{Key: key, Size: o.Size, ETag: strings.Trim(o.ETag, `"`), ContentType: o.ContentType}
	if !o.LastModified.IsZero() {
		out.LastModified = o.LastModified.UTC().Format("2006-01-02T15:04:05.000Z")
	}
	return out, nil
}

// RenameResult is part of the /rename response payload.
type RenameResult struct {
	FromKey string `json:"fromKey"`
	ToKey   string `json:"toKey"`
	Copied  int    `json:"copied"`
}

// RenameObject renames a single object (copy + delete) or a folder prefix (batch copy + delete).
func RenameObject(ctx context.Context, conn Conn, bucket, fromKeyRaw, toKeyRaw string) (RenameResult, error) {
	b, err := bucketFor(conn, bucket)
	if err != nil {
		return RenameResult{}, err
	}
	fromKey := strings.TrimLeft(fromKeyRaw, "/")
	toKey := strings.TrimLeft(toKeyRaw, "/")
	if fromKey == "" || toKey == "" {
		return RenameResult{}, NewError("源 key 与目标 key 不能为空", 400)
	}
	if fromKey == toKey {
		return RenameResult{}, NewError("新名称与原名称相同", 400)
	}
	if len(fromKey) > 1024 || len(toKey) > 1024 {
		return RenameResult{}, NewError("路径过长", 400)
	}
	client, err := NewClient(conn)
	if err != nil {
		return RenameResult{}, err
	}
	if !strings.HasSuffix(fromKey, "/") {
		if _, err := client.CopyObject(ctx,
			minio.CopyDestOptions{Bucket: b, Object: toKey},
			minio.CopySrcOptions{Bucket: b, Object: fromKey}); err != nil {
			return RenameResult{}, err
		}
		if err := client.RemoveObject(ctx, b, fromKey, minio.RemoveObjectOptions{}); err != nil {
			return RenameResult{}, err
		}
		return RenameResult{FromKey: fromKey, ToKey: toKey, Copied: 1}, nil
	}
	if !strings.HasSuffix(toKey, "/") {
		return RenameResult{}, NewError("文件夹目标路径必须以 / 结尾", 400)
	}
	if strings.HasPrefix(toKey, fromKey) {
		return RenameResult{}, NewError("不能将文件夹移动到自身内部", 400)
	}
	objects, err := listAllWithClient(ctx, client, b, fromKey)
	if err != nil {
		return RenameResult{}, err
	}
	if len(objects) == 0 {
		return RenameResult{}, NewError("源文件夹不存在或为空", 404)
	}
	type copyJob struct {
		src, dst string
		marker   bool
	}
	jobs := make([]copyJob, 0, len(objects))
	hadMarker := false
	for _, o := range objects {
		suffix := strings.TrimPrefix(o.Key, fromKey)
		if o.Key == fromKey {
			hadMarker = true
		}
		jobs = append(jobs, copyJob{src: o.Key, dst: toKey + suffix, marker: o.Key == fromKey || strings.HasSuffix(o.Key, "/")})
	}
	var (
		wg       sync.WaitGroup
		mu       sync.Mutex
		firstErr error
		cursor   int
	)
	workers := 4
	if len(jobs) < workers {
		workers = len(jobs)
	}
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				mu.Lock()
				if firstErr != nil || cursor >= len(jobs) {
					mu.Unlock()
					return
				}
				job := jobs[cursor]
				cursor++
				mu.Unlock()
				var err error
				if job.marker {
					_, err = putEmptyWithClient(ctx, client, b, job.dst)
				} else {
					_, err = client.CopyObject(ctx,
						minio.CopyDestOptions{Bucket: b, Object: job.dst},
						minio.CopySrcOptions{Bucket: b, Object: job.src})
				}
				if err != nil {
					mu.Lock()
					if firstErr == nil {
						firstErr = err
					}
					mu.Unlock()
					return
				}
			}
		}()
	}
	wg.Wait()
	if firstErr != nil {
		return RenameResult{}, firstErr
	}
	if !hadMarker {
		_, _ = putEmptyWithClient(ctx, client, b, toKey)
	}
	oldKeys := make([]string, 0, len(objects))
	for _, o := range objects {
		oldKeys = append(oldKeys, o.Key)
	}
	core := minio.Core{Client: client}
	for i := 0; i < len(oldKeys); i += 1000 {
		end := i + 1000
		if end > len(oldKeys) {
			end = len(oldKeys)
		}
		batch := oldKeys[i:end]
		if err := removeBatch(ctx, core, b, batch); err != nil {
			code := errorCode(err)
			if code == "NotImplemented" || code == "MethodNotAllowed" {
				for _, k := range batch {
					if derr := core.RemoveObject(ctx, b, k, minio.RemoveObjectOptions{}); derr != nil {
						return RenameResult{}, derr
					}
				}
			} else {
				return RenameResult{}, err
			}
		}
	}
	return RenameResult{FromKey: fromKey, ToKey: toKey, Copied: len(jobs)}, nil
}

func putEmptyWithClient(ctx context.Context, client *minio.Client, bucket, key string) (PutObjectResult, error) {
	return PutEmpty(ctx, client, bucket, key, GuessMime(key))
}

// PresignResult is the /presign response payload.
type PresignResult struct {
	URL        string `json:"url"`
	ExpiresAt  string `json:"expiresAt"`
	ExpiresSec int    `json:"expiresSec"`
	Key        string `json:"key"`
	Bucket     string `json:"bucket"`
}

// PresignGet generates a presigned GET URL.
func PresignGet(ctx context.Context, conn Conn, bucket, key string, expiresSec int, download bool) (PresignResult, error) {
	b, err := bucketFor(conn, bucket)
	if err != nil {
		return PresignResult{}, err
	}
	k := strings.TrimLeft(key, "/")
	if k == "" {
		return PresignResult{}, NewError("缺少对象 key", 400)
	}
	if expiresSec == 0 {
		expiresSec = 3600
	}
	if expiresSec < 60 {
		expiresSec = 60
	}
	if expiresSec > 604800 {
		expiresSec = 604800
	}
	client, err := NewClient(conn)
	if err != nil {
		return PresignResult{}, err
	}
	params := url.Values{}
	if download {
		params.Set("response-content-disposition", ContentDisposition(BaseName(k), "attachment"))
	}
	u, err := client.PresignedGetObject(ctx, b, k, time.Duration(expiresSec)*time.Second, params)
	if err != nil {
		return PresignResult{}, err
	}
	return PresignResult{
		URL:        u.String(),
		ExpiresAt:  time.Now().UTC().Add(time.Duration(expiresSec) * time.Second).Format("2006-01-02T15:04:05.000Z"),
		ExpiresSec: expiresSec,
		Key:        k,
		Bucket:     b,
	}, nil
}

// ObjectStream wraps an opened object for streaming reads.
type ObjectStream struct {
	Body          io.ReadCloser
	ContentType   string
	ContentLength int64
	ETag          string
	LastModified  string
}

// GetObject opens an object for streaming download.
func GetObject(ctx context.Context, conn Conn, bucket, key string) (*ObjectStream, error) {
	client, err := NewClient(conn)
	if err != nil {
		return nil, err
	}
	return getObjectWithClient(ctx, client, bucket, key)
}

func getObjectWithClient(ctx context.Context, client *minio.Client, bucket, key string) (*ObjectStream, error) {
	obj, err := client.GetObject(ctx, bucket, key, minio.GetObjectOptions{})
	if err != nil {
		return nil, err
	}
	info, err := obj.Stat()
	if err != nil {
		_ = obj.Close()
		return nil, err
	}
	ct := info.ContentType
	if ct == "" {
		ct = GuessMime(key)
	}
	out := &ObjectStream{Body: obj, ContentType: ct, ContentLength: info.Size, ETag: strings.Trim(info.ETag, `"`)}
	if !info.LastModified.IsZero() {
		out.LastModified = info.LastModified.UTC().Format("2006-01-02T15:04:05.000Z")
	}
	return out, nil
}

// DebugString is a helper for log messages.
func DebugString(conn Conn) string {
	return fmt.Sprintf("%s (%s)", conn.Name, ResolveEndpoint(conn))
}

var _ = strconv.Itoa
