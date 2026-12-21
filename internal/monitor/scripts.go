package monitor

import (
	"encoding/base64"
	"fmt"
	"strings"
)

// collectScript gathers host metrics in a single SSH round-trip. Output format:
// KEY=VALUE lines, followed by two sections delimited by @@TOPCPU / @@TOPMEM,
// one "pid|pcpu|pmem|comm" entry per line until the next @@ or EOF.
const collectScript = `set +e
export LC_ALL=C
[ -r /proc/stat ] || { echo "NEBULA_ERR=no_proc"; exit 0; }
_cpu(){ awk '/^cpu /{t=$2+$3+$4+$5+$6+$7+$8+$9; i=$5+$6; print t, i}' /proc/stat 2>/dev/null; }
C1="$(_cpu)"
sleep 0.25
C2="$(_cpu)"
echo "BEGIN_METRICS"
awk -v a="$C1" -v b="$C2" 'BEGIN{split(a,x," ");split(b,y," ");dt=y[1]-x[1];di=y[2]-x[2];if(dt<=0){printf "CPU=0.0\n";exit}v=(dt-di)*100/dt;if(v<0)v=0;if(v>100)v=100;printf "CPU=%.1f\n",v}'
awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} /^MemFree:/{f=$2} END{if(a=="")a=f; printf "MEM_TOTAL_KB=%d\nMEM_AVAIL_KB=%d\n", t+0, a+0}' /proc/meminfo 2>/dev/null
awk '/^SwapTotal:/{t=$2} /^SwapFree:/{f=$2} END{printf "SWAP_TOTAL_KB=%d\nSWAP_FREE_KB=%d\n", t+0, f+0}' /proc/meminfo 2>/dev/null
read L1 L5 L15 _ < /proc/loadavg 2>/dev/null
echo "LOAD1=${L1:-0}"; echo "LOAD5=${L5:-0}"; echo "LOAD15=${L15:-0}"
CORES=$(nproc 2>/dev/null); [ -n "$CORES" ] || CORES=$(grep -c ^processor /proc/cpuinfo 2>/dev/null); echo "CORES=${CORES:-1}"
DF=$(df -Pk / 2>/dev/null | awk 'NR==2{print $2, $3, $4}')
set -- $DF
echo "DISK_TOTAL=${1:-0}"; echo "DISK_USED=${2:-0}"; echo "DISK_AVAIL=${3:-0}"
UP=$(cut -d' ' -f1 /proc/uptime 2>/dev/null); echo "UPTIME=${UP:-0}"
PROCS=$(ps -e --no-headers 2>/dev/null | wc -l); echo "PROCS=$(( ${PROCS:-0} + 0 ))"
NET=$(tr ':' ' ' < /proc/net/dev 2>/dev/null | awk 'NR>2 && $1!="lo"{rx+=$2; tx+=$10} END{printf "%d %d", rx+0, tx+0}')
set -- $NET
echo "NET_RX=${1:-0}"; echo "NET_TX=${2:-0}"
echo "@@TOPCPU"
ps -eo pid=,pcpu=,pmem=,comm= --sort=-pcpu 2>/dev/null | head -5 | awk '{printf "%s|%s|%s|", $1, $2, $3; for(i=4;i<=NF;i++) printf "%s%s", $i, (i<NF?" ":""); printf "\n"}'
echo "@@TOPMEM"
ps -eo pid=,pcpu=,pmem=,comm= --sort=-pmem 2>/dev/null | head -5 | awk '{printf "%s|%s|%s|", $1, $2, $3; for(i=4;i<=NF;i++) printf "%s%s", $i, (i<NF?" ":""); printf "\n"}'
echo "@@END"
`

// probeSiteScript probes an HTTP(S) URL from the target host, printing
// "HTTP_CODE TIME_TOTAL" (curl) or "ERR <exit>" on failure.
func probeSiteScript(url string) string {
	return fmt.Sprintf(`set +e
export LC_ALL=C
U=%s
OUT=$(curl -s -o /dev/null -w '%%{http_code} %%{time_total}' -m 5 --max-time 5 --connect-timeout 3 "$U" 2>/dev/null)
RC=$?
echo "PROBE_CODE=$(echo "$OUT" | awk '{print $1}')"
echo "PROBE_TIME=$(echo "$OUT" | awk '{print $2}')"
echo "PROBE_RC=$RC"
`, ShellQuote(url))
}

// probeSiteLocalScript probes a local port via Host header (when only
// domain/port are supplied): "http://127.0.0.1:<port>/" with Host header.
func probeSiteLocalScript(domain string, port int) string {
	args := fmt.Sprintf("-s -o /dev/null -w '%%{http_code} %%{time_total}' -m 5 --max-time 5 --connect-timeout 3 http://127.0.0.1:%d/", port)
	if domain != "" {
		args = fmt.Sprintf("-s -o /dev/null -w '%%{http_code} %%{time_total}' -m 5 --max-time 5 --connect-timeout 3 -H %s http://127.0.0.1:%d/", ShellQuote("Host: "+domain), port)
	}
	return fmt.Sprintf(`set +e
export LC_ALL=C
OUT=$(curl %s 2>/dev/null)
RC=$?
echo "PROBE_CODE=$(echo "$OUT" | awk '{print $1}')"
echo "PROBE_TIME=$(echo "$OUT" | awk '{print $2}')"
echo "PROBE_RC=$RC"
`, args)
}

// ProbeResult captures the result of a site probe.
type ProbeResult struct {
	Up        bool    `json:"up"`
	Code      int     `json:"code"`
	TimeTotal float64 `json:"timeTotal"`
}

// ParseProbeOutput parses the KEY=VALUE output of probeSiteScript.
// Status codes < 500 count as up; connection errors are down.
func ParseProbeOutput(out string) ProbeResult {
	kv := parseKeyValues(out)
	res := ProbeResult{}
	if v, ok := kv["PROBE_CODE"]; ok {
		res.Code = atoiDefault(v, 0)
	}
	if v, ok := kv["PROBE_TIME"]; ok {
		res.TimeTotal = atofDefault(v, 0)
	}
	rc := atoiDefault(kv["PROBE_RC"], 1)
	res.Up = rc == 0 && res.Code > 0 && res.Code < 500
	return res
}

// processCheckScript counts processes matching a name with pgrep -f. The
// pattern is base64-encoded in transit so the remote shell/awk command lines
// do not contain the literal name (which would make pgrep -f match itself).
func processCheckScript(name string) string {
	enc := base64.StdEncoding.EncodeToString([]byte(name))
	return fmt.Sprintf(`set +e
P=$(printf '%%s' %s | base64 -d 2>/dev/null)
N=$(pgrep -f -- "$P" 2>/dev/null | wc -l)
echo "PROC_COUNT=$(( ${N:-0} + 0 ))"
`, ShellQuote(enc))
}

// nginxActiveScript checks systemctl is-active nginx.
const nginxActiveScript = `set +e
S=$(systemctl is-active nginx 2>/dev/null | head -1)
echo "NGINX_STATE=${S:-inactive}"
`

// ParseKeyValuesFromOutput is exported for tests.
func ParseKeyValuesFromOutput(out string) map[string]string { return parseKeyValues(out) }

// parseKeyValues parses KEY=VALUE lines, stopping at section markers.
func parseKeyValues(out string) map[string]string {
	kv := map[string]string{}
	for _, line := range strings.Split(strings.ReplaceAll(out, "\r\n", "\n"), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "@@") {
			if strings.HasPrefix(line, "@@") {
				break
			}
			continue
		}
		if idx := strings.Index(line, "="); idx > 0 {
			k := strings.TrimSpace(line[:idx])
			v := strings.TrimSpace(line[idx+1:])
			if isUpperKey(k) {
				kv[k] = v
			}
		}
	}
	return kv
}

func isUpperKey(k string) bool {
	if k == "" || len(k) > 40 {
		return false
	}
	for _, r := range k {
		if !((r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_') {
			return false
		}
	}
	return true
}
