package cli

import (
	"bytes"
	"encoding/base64"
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

// Client talks to the NEBULA Deploy agent API.
type Client struct {
	BaseURL string
	Token   string
	HTTP    *http.Client
}

func newClient(server, token string) *Client {
	return &Client{BaseURL: strings.TrimRight(server, "/"), Token: token, HTTP: &http.Client{Timeout: 180 * time.Second}}
}

func agentBase(server string) string {
	return strings.TrimRight(server, "/") + "/api/plugins/nebula-deploy/api/agent"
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
		return &ae
	}
	return &APIError{Status: status, Message: fmt.Sprintf("HTTP %d", status)}
}

func (c *Client) doJSON(method, path string, body any, out any) error {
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
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return fmt.Errorf("无法连接服务器 %s：%v", c.BaseURL, err)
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

// deploy uploads bundle.json + .ndpack as multipart/form-data.
func (c *Client) deploy(appID, bundleRaw, packPath string, force, snapshot bool) (map[string]any, error) {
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
		return nil, fmt.Errorf("上传失败：%v", err)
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
	if v, ok := m[k].(float64); ok {
		return int(v)
	}
	return 0
}
