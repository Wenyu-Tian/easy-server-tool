package bundlefmt

import (
	"bytes"
	"encoding/json"
	"sort"
	"strings"
)

// CanonicalJSON encodes v with object keys sorted lexicographically and no
// insignificant whitespace (HTML escaping disabled). Mirrored by the JS helper
// in scripts/verify-deploy.mjs.
func CanonicalJSON(v any) string {
	raw, err := json.Marshal(v)
	if err != nil {
		return "null"
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var anyVal any
	if err := dec.Decode(&anyVal); err != nil {
		return "null"
	}
	var sb strings.Builder
	encodeCanonical(&sb, anyVal)
	return sb.String()
}

func encodeCanonical(sb *strings.Builder, v any) {
	switch t := v.(type) {
	case nil:
		sb.WriteString("null")
	case bool:
		if t {
			sb.WriteString("true")
		} else {
			sb.WriteString("false")
		}
	case json.Number:
		sb.WriteString(t.String())
	case string:
		writeJSONString(sb, t)
	case []any:
		sb.WriteByte('[')
		for i, x := range t {
			if i > 0 {
				sb.WriteByte(',')
			}
			encodeCanonical(sb, x)
		}
		sb.WriteByte(']')
	case map[string]any:
		keys := make([]string, 0, len(t))
		for k := range t {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		sb.WriteByte('{')
		for i, k := range keys {
			if i > 0 {
				sb.WriteByte(',')
			}
			writeJSONString(sb, k)
			sb.WriteByte(':')
			encodeCanonical(sb, t[k])
		}
		sb.WriteByte('}')
	default:
		sb.WriteString("null")
	}
}

func writeJSONString(sb *strings.Builder, s string) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(s)
	out := strings.TrimSuffix(buf.String(), "\n")
	sb.WriteString(out)
}
