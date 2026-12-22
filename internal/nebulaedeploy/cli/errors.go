package cli

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
)

// Exit codes documented by `nebula --help` (CONTRACT §12).
const (
	ExitOK              = 0
	ExitError           = 1
	ExitUsage           = 2
	ExitToolMissing     = 3 // ND_E_LOCAL_TOOL_MISSING
	ExitLocalVerify     = 4 // ND_E_LOCAL_VERIFY
	ExitNotConfigured   = 5 // ND_E_LOCAL_NOT_CONFIGURED
	ExitUnauthorized    = 6 // ND_E_UNAUTHORIZED / ND_E_TOKEN_SCOPE
	ExitAppNotFound     = 7 // ND_E_APP_NOT_FOUND
	ExitServerMismatch  = 8 // ND_E_SERVER_MISMATCH
	ExitNotSupportedYet = 1
)

// CodedError is a structured CLI error with a contract error code, process
// exit code and optional hint (human friendly Chinese guidance).
type CodedError struct {
	Code     string         `json:"code,omitempty"`
	ExitCode int            `json:"exitCode,omitempty"`
	Message  string         `json:"error"`
	Details  map[string]any `json:"details,omitempty"`
	Hint     string         `json:"hint,omitempty"`
}

func (e *CodedError) Error() string {
	if e == nil {
		return ""
	}
	return e.Message
}

func codedError(code string, exit int, msg, hint string, details map[string]any) *CodedError {
	return &CodedError{Code: code, ExitCode: exit, Message: msg, Hint: hint, Details: details}
}

func errUsage(msg string) *CodedError {
	return codedError("", ExitUsage, msg, "", nil)
}

func errToolMissing(msg, hint string) *CodedError {
	if hint == "" {
		hint = "请先安装对应工具后重试"
	}
	return codedError("ND_E_LOCAL_TOOL_MISSING", ExitToolMissing, msg, hint, nil)
}

func errLocalVerify(msg, hint string, details map[string]any) *CodedError {
	if hint == "" {
		hint = "修复本地构建或验证问题后重新运行 nebula pack；本地验证未通过不能发布"
	}
	return codedError("ND_E_LOCAL_VERIFY", ExitLocalVerify, msg, hint, details)
}

func errNotConfigured(msg string) *CodedError {
	if msg == "" {
		msg = "未配置服务器或部署令牌"
	}
	return codedError("ND_E_LOCAL_NOT_CONFIGURED", ExitNotConfigured, msg,
		"请先运行 nebula login --server https://你的控制台地址 --token ndt_...，或在 NEBULA Console → NEBULA Deploy → 令牌 中创建一个部署令牌（也可设置环境变量 NEBULA_DEPLOY_SERVER / NEBULA_DEPLOY_TOKEN）", nil)
}

func errUnsupported(msg, hint string) *CodedError {
	if hint == "" {
		hint = "当前服务器版本尚未提供该接口；请升级 NEBULA Console 后在 Console 面板中完成该操作"
	}
	return codedError("ND_E_NOT_FOUND", ExitNotSupportedYet, msg, hint, nil)
}

// exitCodeForError maps an error to the process exit code table.
func exitCodeForError(err error) int {
	if err == nil {
		return ExitOK
	}
	var ce *CodedError
	if errors.As(err, &ce) && ce.ExitCode > 0 {
		return ce.ExitCode
	}
	var ae *APIError
	if errors.As(err, &ae) {
		switch ae.Code {
		case "ND_E_UNAUTHORIZED", "ND_E_TOKEN_SCOPE":
			return ExitUnauthorized
		case "ND_E_APP_NOT_FOUND":
			return ExitAppNotFound
		case "ND_E_SERVER_MISMATCH":
			return ExitServerMismatch
		case "ND_E_LOCAL_NOT_CONFIGURED":
			return ExitNotConfigured
		case "ND_E_LOCAL_TOOL_MISSING":
			return ExitToolMissing
		case "ND_E_LOCAL_VERIFY":
			return ExitLocalVerify
		}
		if ae.Status == 401 {
			return ExitUnauthorized
		}
	}
	return ExitError
}

// errorPayload builds the unified machine-readable error object.
func errorPayload(err error) map[string]any {
	out := map[string]any{"ok": false, "exitCode": exitCodeForError(err)}
	msg := err.Error()
	var ce *CodedError
	var ae *APIError
	switch {
	case errors.As(err, &ce):
		out["error"] = ce.Message
		if ce.Code != "" {
			out["code"] = ce.Code
		}
		if len(ce.Details) > 0 {
			out["details"] = ce.Details
		}
		if ce.Hint != "" {
			out["hint"] = ce.Hint
		}
	case errors.As(err, &ae):
		if ae.Code != "" {
			out["code"] = ae.Code
		}
		if ae.Status > 0 {
			out["status"] = ae.Status
		}
		if len(ae.Details) > 0 {
			out["details"] = ae.Details
		}
		if hint, ok := ae.Details["hint"].(string); ok && hint != "" {
			out["hint"] = hint
			if ae.Code == "ND_E_APP_NOT_FOUND" || ae.Code == "ND_E_SERVER_MISMATCH" {
				msg += "\n提示：" + hint
			}
		}
		out["error"] = msg
	default:
		out["error"] = msg
	}
	return out
}

// printError writes the error in JSON (when --json) or Chinese human text.
func printError(g globals, err error) int {
	code := exitCodeForError(err)
	if g.jsonOut {
		raw, _ := json.MarshalIndent(errorPayload(err), "", "  ")
		fmt.Println(string(raw))
		return code
	}
	msg := err.Error()
	fmt.Fprintln(os.Stderr, "错误："+msg)
	var ce *CodedError
	if errors.As(err, &ce) && ce.Hint != "" {
		fmt.Fprintln(os.Stderr, "提示："+ce.Hint)
	}
	var ae *APIError
	if errors.As(err, &ae) {
		if ae.Code != "" {
			fmt.Fprintf(os.Stderr, "错误码：%s\n", ae.Code)
		}
		if ae.Details != nil {
			if hint, ok := ae.Details["hint"].(string); ok && hint != "" && !strings.Contains(msg, hint) {
				fmt.Fprintln(os.Stderr, "提示："+hint)
			}
		}
		switch ae.Code {
		case "ND_E_UNAUTHORIZED":
			fmt.Fprintln(os.Stderr, "提示：部署令牌无效或已过期，请在 Console 的 NEBULA Deploy → 令牌 重新生成并运行 nebula login")
		case "ND_E_TOKEN_SCOPE":
			fmt.Fprintln(os.Stderr, "提示：当前令牌的作用域不包含该应用或权限档不足，请让管理员在 Console 重新签发令牌")
		case "ND_E_LOCAL_NOT_CONFIGURED":
			fmt.Fprintln(os.Stderr, "提示：请先运行 nebula login --server URL --token ndt_...")
		}
	}
	return code
}
