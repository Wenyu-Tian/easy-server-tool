package agentrt

import (
	"encoding/json"
	"strings"
)

// Event is a normalized event extracted from an agent's streaming JSONL output.
type Event struct {
	Type      string          `json:"type"` // init|text|tool_use|tool_result|permission|usage|result|raw
	Text      string          `json:"text,omitempty"`
	Tool      string          `json:"tool,omitempty"`
	ToolInput json.RawMessage `json:"toolInput,omitempty"`
	ToolOut   json.RawMessage `json:"toolOutput,omitempty"`
	SessionID string          `json:"sessionId,omitempty"`
	Usage     json.RawMessage `json:"usage,omitempty"`
	CostUSD   float64         `json:"costUsd,omitempty"`
	IsError   bool            `json:"isError,omitempty"`
	Subtype   string          `json:"subtype,omitempty"`
	Raw       json.RawMessage `json:"raw,omitempty"`
}

// ParseLine parses a single JSONL line into zero or more typed events.
// Invalid JSON, non-object values and empty lines are skipped (no error is
// returned) so a malformed line can never abort a run. Unknown event shapes
// are returned as Event{Type:"raw"} with the original bytes in Raw.
//
// The parser understands both claude stream-json output (system/init,
// stream_event with content_block_delta, assistant, user, result) and codex
// exec --json output (thread.started, item.*, turn.completed, turn.failed).
// Lines larger than maxLineBytes are truncated before parsing.
func ParseLine(line []byte) []Event {
	if len(line) > maxLineBytes {
		line = line[:maxLineBytes]
	}
	line = []byte(strings.TrimSpace(string(line)))
	if len(line) == 0 {
		return nil
	}
	if line[0] != '{' {
		if string(line) == "null" {
			return nil
		}
		return []Event{{Type: "raw", Raw: json.RawMessage(append([]byte(nil), line...))}}
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(line, &obj); err != nil {
		return nil // invalid JSON: skip
	}
	if obj == nil {
		return nil // JSON null: skip
	}
	raw := json.RawMessage(append([]byte(nil), line...))

	t := jsonString(obj["type"])
	// Codex uses "item.completed"/"item.started" etc. under "type" too.
	switch t {
	case "system":
		return parseClaudeSystem(obj, raw)
	case "stream_event":
		if evs := parseStreamEvent(obj, raw); len(evs) > 0 {
			return evs
		}
		return []Event{{Type: "raw", Raw: raw}}
	case "assistant":
		return parseClaudeAssistant(obj, raw)
	case "user":
		return parseClaudeUser(obj, raw)
	case "result":
		return parseClaudeResult(obj, raw)
	case "rate_limit_event":
		return []Event{{Type: "permission", Text: "rate_limit", Raw: raw}}
	case "thread.started":
		ev := Event{Type: "init", Raw: raw}
		ev.SessionID = firstString(obj, "thread_id", "threadId", "session_id", "sessionId")
		return []Event{ev}
	case "turn.started":
		return []Event{{Type: "raw", Raw: raw}}
	case "turn.completed":
		evs := []Event{{Type: "usage", Raw: raw}}
		if u, ok := obj["usage"]; ok && len(u) > 0 && string(u) != "null" {
			evs[0].Usage = u
		}
		return evs
	case "turn.failed":
		msg := ""
		if e, ok := obj["error"]; ok {
			msg = jsonString(e) // may be object; fallthrough
			if msg == "" {
				var em map[string]json.RawMessage
				if json.Unmarshal(e, &em) == nil {
					msg = jsonString(em["message"])
				}
			}
		}
		if msg == "" {
			msg = jsonString(obj["message"])
		}
		return []Event{{Type: "result", Text: msg, IsError: true, Raw: raw}}
	case "error":
		return []Event{{Type: "raw", Raw: raw}}
	}

	if strings.HasPrefix(t, "item.") {
		return parseCodexItem(t, obj, raw)
	}
	// Some codex versions nest type under "msg" or use "event".
	if t == "" {
		if u, ok := obj["usage"]; ok && len(u) > 0 && string(u) != "null" {
			return []Event{{Type: "usage", Usage: u, Raw: raw}}
		}
		if s := firstString(obj, "session_id", "sessionId", "thread_id", "threadId"); s != "" {
			return []Event{{Type: "init", SessionID: s, Raw: raw}}
		}
	}
	return []Event{{Type: "raw", Raw: raw}}
}

func parseClaudeSystem(obj map[string]json.RawMessage, raw json.RawMessage) []Event {
	sub := jsonString(obj["subtype"])
	ev := Event{Type: "init", Subtype: sub, SessionID: firstString(obj, "session_id", "sessionId", "thread_id"), Raw: raw}
	if sub == "init" || ev.SessionID != "" {
		if sub == "" {
			ev.Subtype = "init"
		}
		return []Event{ev}
	}
	if sub == "api_retry" || sub == "compact_boundary" || sub == "status" {
		return []Event{{Type: "raw", Raw: raw}}
	}
	return []Event{{Type: "raw", Raw: raw}}
}

func parseStreamEvent(obj map[string]json.RawMessage, raw json.RawMessage) []Event {
	evRaw := obj["event"]
	if len(evRaw) == 0 {
		return nil
	}
	var inner map[string]json.RawMessage
	if json.Unmarshal(evRaw, &inner) != nil {
		return nil
	}
	sessionID := firstString(obj, "session_id", "sessionId")
	switch jsonString(inner["type"]) {
	case "content_block_delta":
		var delta map[string]json.RawMessage
		if json.Unmarshal(inner["delta"], &delta) != nil {
			return nil
		}
		switch jsonString(delta["type"]) {
		case "text_delta":
			txt := jsonString(delta["text"])
			if txt != "" {
				return []Event{{Type: "text", Text: txt, SessionID: sessionID, Raw: raw}}
			}
		case "thinking_delta":
			return nil
		}
	case "content_block_start":
		var cb map[string]json.RawMessage
		if json.Unmarshal(inner["content_block"], &cb) != nil {
			return nil
		}
		switch jsonString(cb["type"]) {
		case "tool_use":
			return []Event{{
				Type:      "tool_use",
				Tool:      jsonString(cb["name"]),
				ToolInput: cb["input"],
				SessionID: sessionID,
				Raw:       raw,
			}}
		}
	case "message_start":
		var msg map[string]json.RawMessage
		if json.Unmarshal(inner["message"], &msg) == nil {
			if sid := firstString(msg, "id", "session_id"); sid != "" {
				return []Event{{Type: "raw", SessionID: sid, Raw: raw}}
			}
		}
	case "message_delta":
		if u, ok := inner["usage"]; ok && len(u) > 0 {
			return []Event{{Type: "usage", Usage: u, SessionID: sessionID, Raw: raw}}
		}
	}
	return nil
}

func parseClaudeAssistant(obj map[string]json.RawMessage, raw json.RawMessage) []Event {
	sessionID := firstString(obj, "session_id", "sessionId")
	var msg map[string]json.RawMessage
	if json.Unmarshal(obj["message"], &msg) != nil {
		// Fall back: top-level content.
		msg = obj
	}
	if sessionID == "" {
		sessionID = firstString(msg, "session_id", "sessionId")
	}
	var evs []Event
	var content []json.RawMessage
	if err := json.Unmarshal(msg["content"], &content); err == nil {
		for _, c := range content {
			var blk map[string]json.RawMessage
			if json.Unmarshal(c, &blk) != nil {
				continue
			}
			switch jsonString(blk["type"]) {
			case "text":
				if txt := jsonString(blk["text"]); txt != "" {
					evs = append(evs, Event{Type: "text", Text: txt, SessionID: sessionID, Raw: raw})
				}
			case "tool_use":
				evs = append(evs, Event{Type: "tool_use", Tool: jsonString(blk["name"]), ToolInput: blk["input"], SessionID: sessionID, Raw: raw})
			case "thinking":
				// ignore
			}
		}
	}
	if len(evs) == 0 {
		evs = append(evs, Event{Type: "raw", SessionID: sessionID, Raw: raw})
	}
	return evs
}

func parseClaudeUser(obj map[string]json.RawMessage, raw json.RawMessage) []Event {
	sessionID := firstString(obj, "session_id", "sessionId")
	var msg map[string]json.RawMessage
	if json.Unmarshal(obj["message"], &msg) != nil {
		msg = obj
	}
	if sessionID == "" {
		sessionID = firstString(msg, "session_id", "sessionId")
	}
	var evs []Event
	var content []json.RawMessage
	if err := json.Unmarshal(msg["content"], &content); err == nil {
		for _, c := range content {
			var blk map[string]json.RawMessage
			if json.Unmarshal(c, &blk) != nil {
				continue
			}
			switch jsonString(blk["type"]) {
			case "tool_result":
				evs = append(evs, Event{
					Type:      "tool_result",
					ToolOut:   blk["content"],
					IsError:   jsonBool(blk["is_error"]),
					SessionID: sessionID,
					Raw:       raw,
				})
			case "text":
				// echoed prompt: skip
			}
		}
	}
	if len(evs) == 0 {
		evs = append(evs, Event{Type: "raw", SessionID: sessionID, Raw: raw})
	}
	return evs
}

func parseClaudeResult(obj map[string]json.RawMessage, raw json.RawMessage) []Event {
	ev := Event{
		Type:      "result",
		Text:      firstString(obj, "result", "text"),
		SessionID: firstString(obj, "session_id", "sessionId"),
		IsError:   jsonBool(obj["is_error"]),
		Subtype:   jsonString(obj["subtype"]),
		Raw:       raw,
	}
	if v, ok := obj["total_cost_usd"]; ok {
		ev.CostUSD = jsonFloat(v)
	}
	if u, ok := obj["usage"]; ok && len(u) > 0 && string(u) != "null" {
		ev.Usage = u
	}
	return []Event{ev}
}

func parseCodexItem(t string, obj map[string]json.RawMessage, raw json.RawMessage) []Event {
	// codex: {"type":"item.completed","item":{...}} | {"type":"item.started",...} | older: {"type":"item.delta",...}
	item := obj["item"]
	var it map[string]json.RawMessage
	hasItem := len(item) > 0 && json.Unmarshal(item, &it) == nil
	if !hasItem {
		it = obj
	}
	kind := jsonString(it["type"])
	// item.updated carries partial text for agent_message / reasoning.
	if t == "item.updated" || t == "item.delta" || t == "item.started" {
		if kind == "agent_message" || kind == "text" {
			txt := firstString(it, "text", "delta", "message")
			if t == "item.delta" {
				if txt != "" {
					return []Event{{Type: "text", Text: txt, Raw: raw}}
				}
			}
		}
		if t == "item.started" && kind == "command_execution" {
			return []Event{{Type: "tool_use", Tool: "command", ToolInput: it["command"], Raw: raw}}
		}
		return []Event{{Type: "raw", Raw: raw}}
	}
	// item.completed / item.failed
	switch kind {
	case "agent_message", "assistant_message", "text":
		txt := firstString(it, "text", "message", "content")
		if txt != "" {
			return []Event{{Type: "text", Text: txt, Raw: raw}}
		}
	case "reasoning":
		return []Event{{Type: "raw", Raw: raw}}
	case "command_execution":
		out := it["aggregated_output"]
		if len(out) == 0 {
			out = it["output"]
		}
		return []Event{{
			Type:    "tool_result",
			Tool:    "command",
			ToolOut: out,
			IsError: t == "item.failed" || jsonInt(it["exit_code"]) != 0,
			Raw:     raw,
		}}
	case "mcp_tool_call", "tool_call", "file_change":
		if t == "item.failed" {
			return []Event{{Type: "tool_result", Tool: kind, ToolOut: it["error"], IsError: true, Raw: raw}}
		}
		return []Event{{Type: "tool_result", Tool: kind, ToolOut: it["result"], Raw: raw}}
	case "error":
		msg := firstString(it, "message", "text")
		return []Event{{Type: "result", Text: msg, IsError: true, Raw: raw}}
	}
	if t == "item.failed" {
		return []Event{{Type: "tool_result", Tool: kind, ToolOut: it["error"], IsError: true, Raw: raw}}
	}
	return []Event{{Type: "raw", Raw: raw}}
}

func jsonString(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		return s
	}
	// Accept numbers/bools coerced to string, ignore objects/arrays.
	t := strings.TrimSpace(string(raw))
	if t == "null" {
		return ""
	}
	if t[0] == '{' || t[0] == '[' {
		return ""
	}
	return t
}

func jsonBool(raw json.RawMessage) bool {
	if len(raw) == 0 {
		return false
	}
	var b bool
	if err := json.Unmarshal(raw, &b); err == nil {
		return b
	}
	return false
}

func jsonFloat(raw json.RawMessage) float64 {
	var f float64
	if len(raw) > 0 && json.Unmarshal(raw, &f) == nil {
		return f
	}
	return 0
}

func jsonInt(raw json.RawMessage) int {
	var n int
	if len(raw) > 0 && json.Unmarshal(raw, &n) == nil {
		return n
	}
	return 0
}

func firstString(obj map[string]json.RawMessage, keys ...string) string {
	for _, k := range keys {
		if v := jsonString(obj[k]); v != "" {
			return v
		}
	}
	return ""
}
