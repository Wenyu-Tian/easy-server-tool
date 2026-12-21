package nginxwiz

import (
	"encoding/base64"
	"fmt"
	"strings"
	"time"
)

// buildBatchScript builds the remote script applying all batch changes, then
// validating with nginx -t and rolling back to the pre-operation snapshot on
// failure. Payload (stdin) lines: `scope\tname` (validated values only).
func buildBatchScript(action string) string {
	return `set +e
SUDO=''
if [ "$(id -u)" != "0" ]; then
  if sudo -n true 2>/dev/null; then SUDO='sudo -n'; else echo 'NEBULA_NEED_SUDO' >&2; exit 97; fi
fi
ACTION=` + ShellQuote(action) + `
SITES_AVAIL=/etc/nginx/sites-available
SITES_ENABLED=/etc/nginx/sites-enabled
CONF_D=/etc/nginx/conf.d
BACKUP_DIR=/etc/nginx/.nebula-backups
TS=$(date -u +%Y%m%dT%H%M%S%NZ)
SNAP=$(mktemp -d /tmp/nebula-batch-XXXXXX) || { echo 'NEBULA_TMP_FAIL'; exit 13; }
trap 'rm -rf "$SNAP"' EXIT

$SUDO mkdir -p "$SITES_AVAIL" "$SITES_ENABLED" "$CONF_D" || { echo 'NEBULA_MKDIR_FAIL'; exit 13; }

# Read items from stdin into arrays
I_SCOPE=()
I_NAME=()
IDX=0
while IFS=$'\t' read -r sc nm; do
  [ -z "$nm" ] && continue
  I_SCOPE+=("$sc")
  I_NAME+=("$nm")
  IDX=$((IDX+1))
done
N=${#I_NAME[@]}

# Which sites to snapshot: for enable/disable/delete the items; for reload none.
if [ "$ACTION" != "reload" ]; then
  # Pre-check existence of every item; abort before any change if missing.
  for ((i=0; i<N; i++)); do
    sc="${I_SCOPE[$i]}"; nm="${I_NAME[$i]}"
    if [ "$sc" = "sites-available" ]; then
      if [ ! -f "$SITES_AVAIL/$nm" ] && [ ! -L "$SITES_ENABLED/$nm" ]; then
        printf 'NEBULA_MISSING|%s|%s\n' "$sc" "$nm"
        exit 10
      fi
    else
      if [ ! -f "$CONF_D/$nm.conf" ] && [ ! -f "$CONF_D/$nm.conf.disabled" ]; then
        printf 'NEBULA_MISSING|%s|%s\n' "$sc" "$nm"
        exit 10
      fi
    fi
  done
fi

# Snapshot
for ((i=0; i<N; i++)); do
  sc="${I_SCOPE[$i]}"; nm="${I_NAME[$i]}"
  if [ "$sc" = "sites-available" ]; then
    if [ -f "$SITES_AVAIL/$nm" ]; then $SUDO cp -a -- "$SITES_AVAIL/$nm" "$SNAP/sa_${i}_file"; fi
    if [ -L "$SITES_ENABLED/$nm" ]; then
      readlink -- "$SITES_ENABLED/$nm" > "$SNAP/sa_${i}_link" 2>/dev/null || true
    elif [ -e "$SITES_ENABLED/$nm" ]; then
      echo "FILE" > "$SNAP/sa_${i}_link"
    fi
  else
    if [ -f "$CONF_D/$nm.conf" ]; then $SUDO cp -a -- "$CONF_D/$nm.conf" "$SNAP/cd_${i}_en"; fi
    if [ -f "$CONF_D/$nm.conf.disabled" ]; then $SUDO cp -a -- "$CONF_D/$nm.conf.disabled" "$SNAP/cd_${i}_dis"; fi
  fi
done

rollback() {
  set +e
  for ((i=0; i<N; i++)); do
    sc="${I_SCOPE[$i]}"; nm="${I_NAME[$i]}"
    if [ "$sc" = "sites-available" ]; then
      if [ -f "$SNAP/sa_${i}_file" ]; then $SUDO cp -a -- "$SNAP/sa_${i}_file" "$SITES_AVAIL/$nm"; else $SUDO rm -f -- "$SITES_AVAIL/$nm"; fi
      if [ -f "$SNAP/sa_${i}_link" ]; then $SUDO ln -sfn -- "$(cat "$SNAP/sa_${i}_link")" "$SITES_ENABLED/$nm"; else $SUDO rm -f -- "$SITES_ENABLED/$nm"; fi
    else
      if [ -f "$SNAP/cd_${i}_en" ]; then $SUDO cp -a -- "$SNAP/cd_${i}_en" "$CONF_D/$nm.conf"; else $SUDO rm -f -- "$CONF_D/$nm.conf"; fi
      if [ -f "$SNAP/cd_${i}_dis" ]; then $SUDO cp -a -- "$SNAP/cd_${i}_dis" "$CONF_D/$nm.conf.disabled"; else $SUDO rm -f -- "$CONF_D/$nm.conf.disabled"; fi
    fi
  done
  echo 'NEBULA_ROLLED_BACK'
}

if [ "$ACTION" != "reload" ]; then
  for ((i=0; i<N; i++)); do
    sc="${I_SCOPE[$i]}"; nm="${I_NAME[$i]}"
    ERR=''
    case "$ACTION" in
      enable)
        if [ "$sc" = "sites-available" ]; then
          if [ ! -f "$SITES_AVAIL/$nm" ]; then ERR='站点文件不存在'; else
            $SUDO ln -sfn -- "$SITES_AVAIL/$nm" "$SITES_ENABLED/$nm" 2>/dev/null || ERR='创建软链接失败'
          fi
        else
          if [ -f "$CONF_D/$nm.conf" ]; then :
          elif [ -f "$CONF_D/$nm.conf.disabled" ]; then
            $SUDO mv -- "$CONF_D/$nm.conf.disabled" "$CONF_D/$nm.conf" 2>/dev/null || ERR='启用配置文件失败'
          else ERR='站点文件不存在'; fi
        fi
        ;;
      disable)
        if [ "$sc" = "sites-available" ]; then
          $SUDO rm -f -- "$SITES_ENABLED/$nm" 2>/dev/null || ERR='删除软链接失败'
        else
          if [ -f "$CONF_D/$nm.conf" ]; then
            $SUDO mv -- "$CONF_D/$nm.conf" "$CONF_D/$nm.conf.disabled" 2>/dev/null || ERR='停用配置文件失败'
          fi
        fi
        ;;
      delete)
        $SUDO mkdir -p "$BACKUP_DIR" 2>/dev/null
        if [ "$sc" = "sites-available" ]; then
          if [ -f "$SITES_AVAIL/$nm" ]; then $SUDO cp -a -- "$SITES_AVAIL/$nm" "$BACKUP_DIR/$TS-$nm" 2>/dev/null || true; fi
          $SUDO rm -f -- "$SITES_ENABLED/$nm"
          $SUDO rm -f -- "$SITES_AVAIL/$nm"
        else
          if [ -f "$CONF_D/$nm.conf" ]; then $SUDO cp -a -- "$CONF_D/$nm.conf" "$BACKUP_DIR/$TS-$nm.conf" 2>/dev/null || true; fi
          if [ -f "$CONF_D/$nm.conf.disabled" ]; then $SUDO cp -a -- "$CONF_D/$nm.conf.disabled" "$BACKUP_DIR/$TS-$nm.conf.disabled" 2>/dev/null || true; fi
          $SUDO rm -f -- "$CONF_D/$nm.conf"
          $SUDO rm -f -- "$CONF_D/$nm.conf.disabled"
        fi
        ;;
    esac
    if [ -n "$ERR" ]; then
      printf 'NEBULA_ITEM|0|%s|%s|%s|%s\n' "$ACTION" "$sc" "$nm" "$(printf '%s' "$ERR" | base64 | tr -d '\n')"
    else
      printf 'NEBULA_ITEM|1|%s|%s|%s|\n' "$ACTION" "$sc" "$nm"
    fi
  done
fi

# Validate nginx config
OUT=$($SUDO nginx -t 2>&1); RC=$?
if [ "$RC" != "0" ]; then
  rollback
  printf '%s\n' "$OUT"
  echo 'NEBULA_TEST_FAIL'
  exit 11
fi

# Reload nginx
ACT=$($SUDO systemctl is-active nginx 2>/dev/null | head -n 1 || true)
if [ "$ACT" = "active" ] || [ "$ACT" = "reloading" ]; then
  OUT=$($SUDO systemctl reload nginx 2>&1); RC=$?
  if [ "$RC" != "0" ]; then
    rollback
    printf '%s\n' "$OUT"
    echo 'NEBULA_RELOAD_FAIL'
    exit 12
  fi
fi
echo 'NEBULA_RELOADED=1'
echo 'NEBULA_OK=1'
`
}

// parseMissing extracts NEBULA_MISSING lines.
func parseMissing(markers []string) []SiteRef {
	out := []SiteRef{}
	for _, m := range markers {
		if strings.HasPrefix(m, "NEBULA_MISSING|") {
			parts := strings.SplitN(m, "|", 3)
			if len(parts) == 3 {
				out = append(out, SiteRef{Scope: parts[1], Name: parts[2]})
			}
		}
	}
	return out
}

// parseBatchItems extracts NEBULA_ITEM results.
func parseBatchItems(markers []string, action string) []BatchItemResult {
	out := []BatchItemResult{}
	for _, m := range markers {
		if !strings.HasPrefix(m, "NEBULA_ITEM|") {
			continue
		}
		parts := strings.SplitN(m, "|", 6)
		if len(parts) < 6 {
			continue
		}
		item := BatchItemResult{
			OK: parts[1] == "1", Action: parts[2], Scope: parts[3], Name: parts[4],
		}
		if item.Action == "" {
			item.Action = action
		}
		if parts[5] != "" {
			if msg, err := base64.StdEncoding.DecodeString(parts[5]); err == nil {
				item.Error = string(msg)
			}
		}
		out = append(out, item)
	}
	return out
}

// BatchSites performs batch enable/disable/delete/reload with full rollback.
func BatchSites(r Runner, req *BatchRequest) (*BatchResult, error) {
	if req == nil {
		return nil, errBad("请求体为空")
	}
	action := strings.ToLower(strings.TrimSpace(req.Action))
	switch action {
	case "enable", "disable", "delete", "reload":
	default:
		return nil, errBad("不支持的批量操作：" + req.Action + "（支持 enable/disable/delete/reload）")
	}
	refs := []SiteRef{}
	if action != "reload" {
		if len(req.Names) == 0 {
			return nil, errBad("请至少选择一个站点")
		}
		if len(req.Names) > 100 {
			return nil, errBad("单次批量操作最多 100 个站点")
		}
		seen := map[string]bool{}
		for _, n := range req.Names {
			scope, base, err := ValidateSiteRef(n.Scope, n.Name)
			if err != nil {
				return nil, errBad(err.Error())
			}
			key := scope + ":" + base
			if seen[key] {
				continue
			}
			seen[key] = true
			refs = append(refs, SiteRef{Name: base, Scope: scope})
		}
	}
	payload := ""
	if len(refs) > 0 {
		var b strings.Builder
		for _, rf := range refs {
			fmt.Fprintf(&b, "%s\t%s\n", rf.Scope, rf.Name)
		}
		payload = b.String()
	}
	script := buildBatchScript(action)
	res, err := runWithInput(r, script, []byte(payload), 120*time.Second)
	if err != nil {
		return nil, err
	}
	body, markers := splitMarkers(res.Stdout)
	items := parseBatchItems(markers, action)
	rolledBack := hasMarker(markers, "NEBULA_ROLLED_BACK")
	details := bodyTrimmed(body)

	if missing := parseMissing(markers); len(missing) > 0 {
		names := make([]string, 0, len(missing))
		for _, m := range missing {
			names = append(names, m.Name)
		}
		return nil, &OpError{
			Status: 404, Msg: "站点不存在：" + strings.Join(names, ", "),
			Extra: map[string]any{"missing": missing, "results": items},
		}
	}
	if res.Code != 0 || !hasMarker(markers, "NEBULA_OK=1") {
		msg := "批量操作失败，已全部回滚到操作前状态"
		status := 400
		switch {
		case hasMarker(markers, "NEBULA_TEST_FAIL"):
			msg = "批量操作失败：nginx -t 配置校验未通过，已全部回滚到操作前状态"
		case hasMarker(markers, "NEBULA_RELOAD_FAIL"):
			msg = "批量操作失败：Nginx 重载失败，已全部回滚到操作前状态"
		case hasMarker(markers, "NEBULA_TMP_FAIL"):
			msg = "创建临时目录失败"
			rolledBack = false
			status = 502
		case hasMarker(markers, "NEBULA_MKDIR_FAIL"):
			msg = "创建 Nginx 配置目录失败"
			rolledBack = false
			status = 502
		}
		return nil, &OpError{
			Status: status, Msg: msg, Details: details,
			Extra: map[string]any{"rolledBack": rolledBack, "results": items, "log": details},
		}
	}
	reloaded, _ := markerValue(markers, "NEBULA_RELOADED")
	if action == "reload" {
		items = []BatchItemResult{}
	}
	return &BatchResult{OK: true, Action: action, Results: items, Reloaded: reloaded == "1"}, nil
}
