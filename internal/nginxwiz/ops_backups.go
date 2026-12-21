package nginxwiz

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"
)

/* ------------------------------ script builders ------------------------------ */

// backupDir layout: /var/backups/nebula-nginx/<id>/
//
//	manifest.json
//	files/<scope>/<filename>
const backupCreateScript = `set +e
SUDO=''
if [ "$(id -u)" != "0" ]; then
  if sudo -n true 2>/dev/null; then SUDO='sudo -n'; else echo 'NEBULA_NEED_SUDO' >&2; exit 97; fi
fi
ROOT=/var/backups/nebula-nginx
SITES_AVAIL=/etc/nginx/sites-available
SITES_ENABLED=/etc/nginx/sites-enabled
CONF_D=/etc/nginx/conf.d
$SUDO mkdir -p "$ROOT" || { echo 'NEBULA_MKDIR_FAIL'; exit 13; }

# stdin: manifest meta payload. Format: first line "note_b64", then lines "scope\tname"
IFS= read -r NOTE_B64
NOTE=$(printf '%s' "$NOTE_B64" | base64 -d 2>/dev/null || true)
SEL_SCOPE=()
SEL_NAME=()
while IFS=$'\t' read -r sc nm; do
  [ -z "$nm" ] && continue
  SEL_SCOPE+=("$sc"); SEL_NAME+=("$nm")
done
ALL=0
[ ${#SEL_NAME[@]} -eq 0 ] && ALL=1

# Generate unique id
BASE_TS=$(date -u +%Y%m%dT%H%M%SZ)
ID="$BASE_TS"
if [ -e "$ROOT/$ID" ]; then
  n=1
  while [ -e "$ROOT/${BASE_TS}-${n}" ]; do n=$((n+1)); done
  ID="${BASE_TS}-${n}"
fi
DEST="$ROOT/$ID"
$SUDO mkdir -p "$DEST/files" || { echo 'NEBULA_MKDIR_FAIL'; exit 13; }
$SUDO chmod 700 "$DEST" 2>/dev/null || true

MANIFEST="$DEST/manifest.json"
printf '{\n  "id": "%s",\n  "createdAt": "%s",\n  "note": "%s",\n  "sites": [\n' "$ID" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(printf '%s' "$NOTE" | sed 's/\\/\\\\/g; s/"/\\"/g' | tr '\n' ' ')" > /tmp/nebula-manifest-tmp.$$
FIRST=1
COUNT=0
add_site() {
  sc="$1"; nm="$2"; enabled="$3"; path="$4"; rel="$5"; size="$6"
  if [ "$FIRST" = "1" ]; then FIRST=0; else printf ',\n' >> /tmp/nebula-manifest-tmp.$$; fi
  printf '    {"name": "%s", "scope": "%s", "enabled": %s, "path": "%s", "file": "%s", "size": %s}' "$nm" "$sc" "$enabled" "$path" "$rel" "$size" >> /tmp/nebula-manifest-tmp.$$
  COUNT=$((COUNT+1))
}

copy_file() {
  sc="$1"; nm="$2"; src="$3"; rel="$4"; enabled="$5"
  mkdir_scope="$DEST/files/$sc"
  $SUDO mkdir -p "$mkdir_scope" || return 1
  $SUDO cp -a -- "$src" "$DEST/files/$sc/$nm" || return 1
  size=$(stat -c '%s' -- "$DEST/files/$sc/$nm" 2>/dev/null || echo 0)
  add_site "$sc" "$nm" "$enabled" "/etc/nginx/$sc/$nm" "files/$sc/$nm" "$size"
  return 0
}

if [ "$ALL" = "1" ]; then
  for f in "$SITES_AVAIL"/*; do
    [ -f "$f" ] || continue
    nm=$(basename -- "$f")
    en=false
    if [ -e "$SITES_ENABLED/$nm" ] || [ -L "$SITES_ENABLED/$nm" ]; then en=true; fi
    copy_file "sites-available" "$nm" "$f" "files/sites-available/$nm" "$en" || { echo "NEBULA_COPY_FAIL:$nm"; exit 13; }
  done
  for f in "$CONF_D"/*.conf "$CONF_D"/*.conf.disabled; do
    [ -f "$f" ] || continue
    bn=$(basename -- "$f")
    en=true
    if [ "${bn%.disabled}" != "$bn" ]; then en=false; fi
    copy_file "conf.d" "$bn" "$f" "files/conf.d/$bn" "$en" || { echo "NEBULA_COPY_FAIL:$bn"; exit 13; }
  done
else
  for ((i=0; i<${#SEL_NAME[@]}; i++)); do
    sc="${SEL_SCOPE[$i]}"; nm="${SEL_NAME[$i]}"
    if [ "$sc" = "sites-available" ]; then
      if [ ! -f "$SITES_AVAIL/$nm" ]; then printf 'NEBULA_MISSING|%s|%s\n' "$sc" "$nm"; exit 10; fi
      en=false
      if [ -e "$SITES_ENABLED/$nm" ] || [ -L "$SITES_ENABLED/$nm" ]; then en=true; fi
      copy_file "sites-available" "$nm" "$SITES_AVAIL/$nm" "files/sites-available/$nm" "$en" || { echo "NEBULA_COPY_FAIL:$nm"; exit 13; }
    else
      if [ -f "$CONF_D/$nm.conf" ]; then
        copy_file "conf.d" "$nm.conf" "$CONF_D/$nm.conf" "files/conf.d/$nm.conf" "true" || { echo "NEBULA_COPY_FAIL:$nm"; exit 13; }
      elif [ -f "$CONF_D/$nm.conf.disabled" ]; then
        copy_file "conf.d" "$nm.conf.disabled" "$CONF_D/$nm.conf.disabled" "files/conf.d/$nm.conf.disabled" "false" || { echo "NEBULA_COPY_FAIL:$nm"; exit 13; }
      else
        printf 'NEBULA_MISSING|%s|%s\n' "$sc" "$nm"; exit 10
      fi
    fi
  done
fi
if [ "$COUNT" = "0" ] && [ "$ALL" = "1" ]; then
  rm -rf "$DEST" 2>/dev/null
  echo 'NEBULA_NOTHING'
  exit 18
fi
printf '\n  ]\n}\n' >> /tmp/nebula-manifest-tmp.$$
$SUDO cp /tmp/nebula-manifest-tmp.$$ "$MANIFEST"
rm -f /tmp/nebula-manifest-tmp.$$
# Total size (du -sb)
SIZE=$($SUDO du -sb "$DEST" 2>/dev/null | awk '{print $1}')
[ -z "$SIZE" ] && SIZE=0
echo "NEBULA_BACKUP_ID=$ID"
echo "NEBULA_BACKUP_SIZE=$SIZE"
echo "NEBULA_BACKUP_COUNT=$COUNT"
echo 'NEBULA_MANIFEST_BEGIN'
$SUDO cat "$MANIFEST"
echo
echo 'NEBULA_MANIFEST_END'
echo 'NEBULA_OK=1'
`

// backupListScript lists backups (newest first) up to 50 and emits manifest.���
const backupListScript = `SUDO=''
if [ "$(id -u)" != "0" ]; then
  if sudo -n true 2>/dev/null; then SUDO='sudo -n'; fi
fi
ROOT=/var/backups/nebula-nginx
echo 'NEBULA_LIST_BEGIN'
for d in $($SUDO ls -1 "$ROOT" 2>/dev/null | sort -r | head -n 50); do
  $SUDO test -d "$ROOT/$d" || continue
  $SUDO test -f "$ROOT/$d/manifest.json" || continue
  echo "NEBULA_ENTRY|$d"
  $SUDO cat "$ROOT/$d/manifest.json" 2>/dev/null | base64 | tr -d '\n'
  echo
done
echo 'NEBULA_LIST_END'
echo 'NEBULA_OK=1'
`

// buildBackupRestoreScript restores files from a backup with rollback.
func buildBackupRestoreScript(id, mode string) string {
	return `set +e
SUDO=''
if [ "$(id -u)" != "0" ]; then
  if sudo -n true 2>/dev/null; then SUDO='sudo -n'; else echo 'NEBULA_NEED_SUDO' >&2; exit 97; fi
fi
ID=` + ShellQuote(id) + `
MODE=` + ShellQuote(mode) + `
ROOT=/var/backups/nebula-nginx
DEST="$ROOT/$ID"
SITES_AVAIL=/etc/nginx/sites-available
SITES_ENABLED=/etc/nginx/sites-enabled
CONF_D=/etc/nginx/conf.d
if ! $SUDO test -d "$DEST/files" || ! $SUDO test -f "$DEST/manifest.json"; then echo 'NEBULA_NOTFOUND'; exit 10; fi
SNAP=$(mktemp -d /tmp/nebula-restore-XXXXXX) || { echo 'NEBULA_TMP_FAIL'; exit 13; }
trap 'rm -rf "$SNAP"' EXIT
$SUDO mkdir -p "$SITES_AVAIL" "$SITES_ENABLED" "$CONF_D" || { echo 'NEBULA_MKDIR_FAIL'; exit 13; }

# stdin: item list scope\tfile\tname\tenabled  (from manifest parsed by Go)
I_SCOPE=(); I_FILE=(); I_NAME=(); I_EN=()
IDX=0
while IFS=$'\t' read -r sc fbase nm en; do
  [ -z "$nm" ] && continue
  I_SCOPE+=("$sc"); I_FILE+=("$fbase"); I_NAME+=("$nm"); I_EN+=("$en"); IDX=$((IDX+1))
done
N=${#I_NAME[@]}

# Decide which items to restore / skip
RESTORE_IDX=()
for ((i=0; i<N; i++)); do
  sc="${I_SCOPE[$i]}"; fbase="${I_FILE[$i]}"; nm="${I_NAME[$i]}"
  if [ "$sc" = "sites-available" ]; then
    target="$SITES_AVAIL/$nm"
  else
    target="$CONF_D/$fbase"
  fi
  if [ "$MODE" = "skip-existing" ] && { [ -f "$target" ] || { [ "$sc" = "sites-available" ] && [ -L "$SITES_ENABLED/$nm" ]; }; }; then
    /usr/bin/env printf 'NEBULA_SKIP|%s|%s|%s\n' "$sc" "$nm" "$fbase"
    continue
  fi
  RESTORE_IDX+=("$i")
done

# Snapshot current state of the targets to restore
for k in "${RESTORE_IDX[@]}"; do
  sc="${I_SCOPE[$k]}"; fbase="${I_FILE[$k]}"; nm="${I_NAME[$k]}"
  if [ "$sc" = "sites-available" ]; then
    if [ -f "$SITES_AVAIL/$nm" ]; then $SUDO cp -a -- "$SITES_AVAIL/$nm" "$SNAP/k_${k}_file"; fi
    if [ -L "$SITES_ENABLED/$nm" ]; then readlink -- "$SITES_ENABLED/$nm" > "$SNAP/k_${k}_link" 2>/dev/null || true
    elif [ -f "$SITES_ENABLED/$nm" ]; then echo "FILE" > "$SNAP/k_${k}_link"; fi
  else
    if [ -f "$CONF_D/$fbase" ]; then $SUDO cp -a -- "$CONF_D/$fbase" "$SNAP/k_${k}_en"; fi
    if [ "$fbase" = "$nm.conf" ] && [ -f "$CONF_D/$nm.conf.disabled" ]; then $SUDO cp -a -- "$CONF_D/$nm.conf.disabled" "$SNAP/k_${k}_dis"; fi
    if [ "$fbase" = "$nm.conf.disabled" ] && [ -f "$CONF_D/$nm.conf" ]; then $SUDO cp -a -- "$CONF_D/$nm.conf" "$SNAP/k_${k}_other"; fi
  fi
done

rollback() {
  set +e
  for k in "${RESTORE_IDX[@]}"; do
    sc="${I_SCOPE[$k]}"; fbase="${I_FILE[$k]}"; nm="${I_NAME[$k]}"
    if [ "$sc" = "sites-available" ]; then
      if [ -f "$SNAP/k_${k}_file" ]; then $SUDO cp -a -- "$SNAP/k_${k}_file" "$SITES_AVAIL/$nm"; else $SUDO rm -f -- "$SITES_AVAIL/$nm"; fi
      if [ -f "$SNAP/k_${k}_link" ]; then $SUDO ln -sfn -- "$(cat "$SNAP/k_${k}_link")" "$SITES_ENABLED/$nm"; else $SUDO rm -f -- "$SITES_ENABLED/$nm"; fi
    else
      if [ -f "$SNAP/k_${k}_en" ]; then $SUDO cp -a -- "$SNAP/k_${k}_en" "$CONF_D/$fbase"; else $SUDO rm -f -- "$CONF_D/$fbase"; fi
      if [ "$fbase" = "$nm.conf" ] && [ -f "$SNAP/k_${k}_dis" ]; then $SUDO cp -a -- "$SNAP/k_${k}_dis" "$CONF_D/$nm.conf.disabled"; fi
      if [ "$fbase" = "$nm.conf.disabled" ] && [ -f "$SNAP/k_${k}_other" ]; then $SUDO cp -a -- "$SNAP/k_${k}_other" "$CONF_D/$nm.conf"; fi
    fi
  done
  echo 'NEBULA_ROLLED_BACK'
}

for k in "${RESTORE_IDX[@]}"; do
  sc="${I_SCOPE[$k]}"; fbase="${I_FILE[$k]}"; nm="${I_NAME[$k]}"; en="${I_EN[$k]}"
  src="$DEST/files/$sc/$fbase"
  if ! $SUDO test -f "$src"; then printf 'NEBULA_SKIP|%s|%s|%s\n' "$sc" "$nm" "$fbase"; continue; fi
  if [ "$sc" = "sites-available" ]; then
    $SUDO install -m 644 -- "$src" "$SITES_AVAIL/$nm" || { echo "NEBULA_RESTORE_FAIL:$nm"; rollback; exit 13; }
    if [ "$en" = "true" ]; then
      $SUDO ln -sfn -- "$SITES_AVAIL/$nm" "$SITES_ENABLED/$nm" || { echo "NEBULA_RESTORE_FAIL:$nm"; rollback; exit 13; }
    else
      $SUDO rm -f -- "$SITES_ENABLED/$nm"
    fi
  else
    if [ "$fbase" = "$nm.conf" ]; then
      $SUDO install -m 644 -- "$src" "$CONF_D/$nm.conf" || { echo "NEBULA_RESTORE_FAIL:$nm"; rollback; exit 13; }
      $SUDO rm -f -- "$CONF_D/$nm.conf.disabled"
    else
      $SUDO install -m 644 -- "$src" "$CONF_D/$fbase" || { echo "NEBULA_RESTORE_FAIL:$nm"; rollback; exit 13; }
      $SUDO rm -f -- "$CONF_D/$nm.conf"
    fi
    if [ "$en" = "false" ] || [ "$fbase" = "$nm.conf.disabled" ]; then
      if [ -f "$CONF_D/$nm.conf" ]; then $SUDO mv -- "$CONF_D/$nm.conf" "$CONF_D/$nm.conf.disabled"; fi
    fi
  fi
  printf 'NEBULA_RESTORED|%s|%s|%s\n' "$sc" "$nm" "$fbase"
done

OUT=$($SUDO nginx -t 2>&1); RC=$?
if [ "$RC" != "0" ]; then
  rollback
  printf '%s\n' "$OUT"
  echo 'NEBULA_TEST_FAIL'
  exit 11
fi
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

// buildBackupDeleteScript deletes a validated backup directory.
func buildBackupDeleteScript(id string) string {
	return `set +e
SUDO=''
if [ "$(id -u)" != "0" ]; then
  if sudo -n true 2>/dev/null; then SUDO='sudo -n'; else echo 'NEBULA_NEED_SUDO' >&2; exit 97; fi
fi
ROOT=/var/backups/nebula-nginx
DEST="$ROOT/` + id + `"
if ! $SUDO test -d "$DEST"; then echo 'NEBULA_NOTFOUND'; exit 10; fi
$SUDO rm -rf -- "$DEST" || { echo 'NEBULA_RM_FAIL'; exit 13; }
echo 'NEBULA_OK=1'
`
}

// backupTarScript streams the backup directory as base64-encoded tar.gz.
func buildBackupTarScript(id string) string {
	return `set +e
SUDO=''
if [ "$(id -u)" != "0" ]; then
  if sudo -n true 2>/dev/null; then SUDO='sudo -n'; else echo 'NEBULA_NEED_SUDO' >&2; exit 97; fi
fi
ROOT=/var/backups/nebula-nginx
DEST="$ROOT/` + id + `"
if ! $SUDO test -d "$DEST"; then echo 'NEBULA_NOTFOUND'; exit 10; fi
echo 'NEBULA_TAR_BEGIN'
$SUDO tar -czf - -C "$ROOT" "` + id + `" 2>/dev/null | base64 | tr -d '\n'
echo
echo 'NEBULA_TAR_END'
`
}

/* ------------------------------ parsing helpers ------------------------------ */

type manifestJSON struct {
	ID        string            `json:"id"`
	CreatedAt string            `json:"createdAt"`
	Note      string            `json:"note"`
	Sites     []BackupSiteEntry `json:"sites"`
	SizeBytes int64             `json:"sizeBytes,omitempty"`
}

func backupInfoFromManifest(id string, raw []byte, size int64) (BackupInfo, bool) {
	var m manifestJSON
	if err := json.Unmarshal(raw, &m); err != nil {
		return BackupInfo{}, false
	}
	if m.ID == "" {
		m.ID = id
	}
	if m.Sites == nil {
		m.Sites = []BackupSiteEntry{}
	}
	return BackupInfo{ID: id, CreatedAt: m.CreatedAt, Note: m.Note, Sites: m.Sites, SizeBytes: size}, true
}

func parseBackupsList(out string) []BackupInfo {
	backups := []BackupInfo{}
	lines := strings.Split(strings.ReplaceAll(out, "\r\n", "\n"), "\n")
	inList := false
	curID := ""
	for i := 0; i < len(lines); i++ {
		line := lines[i]
		switch {
		case line == "NEBULA_LIST_BEGIN":
			inList = true
		case line == "NEBULA_LIST_END":
			inList = false
		case inList && strings.HasPrefix(line, "NEBULA_ENTRY|"):
			curID = strings.TrimPrefix(line, "NEBULA_ENTRY|")
		case inList && curID != "" && !strings.HasPrefix(line, "NEBULA_"):
			raw, err := decodeBase64(strings.TrimSpace(line))
			if err != nil || raw == "" {
				continue
			}
			if info, ok := backupInfoFromManifest(curID, []byte(raw), 0); ok {
				info.SizeBytes = estimateManifestSitesSize(info)
				backups = append(backups, info)
			}
			curID = ""
		}
	}
	return backups
}

func estimateManifestSitesSize(info BackupInfo) int64 {
	var n int64
	for _, s := range info.Sites {
		n += s.Size
	}
	return n
}

/* ------------------------------ operations ------------------------------ */

// CreateBackup creates a backup of selected (or all) sites.
func CreateBackup(r Runner, req *BackupsCreateRequest) (*BackupsCreateResult, error) {
	if req == nil {
		return nil, errBad("请求体为空")
	}
	note := strings.TrimSpace(req.Note)
	if len([]rune(note)) > 200 {
		return nil, errBad("备份备注过长（最多 200 字符）")
	}
	var payload strings.Builder
	payload.WriteString(encodeBase64(note))
	payload.WriteString("\n")
	if len(req.Names) > 0 {
		if len(req.Names) > 200 {
			return nil, errBad("单次备份站点数量过多（最多 200 个）")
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
			fmt.Fprintf(&payload, "%s\t%s\n", scope, base)
		}
	}
	res, err := runWithInput(r, backupCreateScript, []byte(payload.String()), 120*time.Second)
	if err != nil {
		return nil, err
	}
	_, markers := splitMarkers(res.Stdout)
	if missing := parseMissing(markers); len(missing) > 0 {
		names := make([]string, 0, len(missing))
		for _, m := range missing {
			names = append(names, m.Name)
		}
		return nil, &OpError{Status: 404, Msg: "站点不存在：" + strings.Join(names, ", ")}
	}
	if res.Code != 0 || !hasMarker(markers, "NEBULA_OK=1") {
		if hasMarker(markers, "NEBULA_NOTHING") {
			return nil, errBad("没有可备份的站点")
		}
		if hasMarker(markers, "NEBULA_MKDIR_FAIL") {
			return nil, &OpError{Status: 502, Msg: "创建备份目录失败", Details: strings.TrimSpace(res.Stderr)}
		}
		body, _ := splitMarkers(res.Stdout)
		return nil, &OpError{Status: 502, Msg: "创建站点备份失败", Details: bodyTrimmed(body)}
	}
	id, _ := markerValue(markers, "NEBULA_BACKUP_ID")
	sizeStr, _ := markerValue(markers, "NEBULA_BACKUP_SIZE")
	size, _ := strconv.ParseInt(strings.TrimSpace(sizeStr), 10, 64)
	manifestRaw := strings.TrimSpace(sectionBetween(res.Stdout, "NEBULA_MANIFEST_BEGIN", "NEBULA_MANIFEST_END"))
	info, ok := backupInfoFromManifest(id, []byte(manifestRaw), size)
	if !ok {
		return nil, &OpError{Status: 502, Msg: "解析备份清单失败", Details: manifestRaw}
	}
	if info.SizeBytes == 0 {
		info.SizeBytes = size
	}
	return &BackupsCreateResult{OK: true, Backup: info}, nil
}

// ListBackups lists existing backups newest first (max 50).
func ListBackups(r Runner) (*BackupsResult, error) {
	res, err := execChecked(r, backupListScript, 30*time.Second)
	if err != nil {
		return nil, err
	}
	if res.Code != 0 && !hasMarker(mustMarkers(res.Stdout), "NEBULA_OK=1") {
		body, _ := splitMarkers(res.Stdout)
		return nil, &OpError{Status: 502, Msg: "读取备份列表失败", Details: bodyTrimmed(body)}
	}
	list := parseBackupsList(res.Stdout)
	sort.SliceStable(list, func(i, j int) bool { return list[i].ID > list[j].ID })
	if len(list) > maxBackups {
		list = list[:maxBackups]
	}
	return &BackupsResult{Backups: list}, nil
}

func mustMarkers(out string) []string {
	_, m := splitMarkers(out)
	return m
}

// RestoreBackup restores sites from a backup with validation and rollback.
func RestoreBackup(r Runner, req *BackupsRestoreRequest) (*BackupsRestoreResult, error) {
	if req == nil {
		return nil, errBad("请求体为空")
	}
	id, err := ValidateBackupID(req.ID)
	if err != nil {
		return nil, errBad(err.Error())
	}
	mode := strings.ToLower(strings.TrimSpace(req.Mode))
	if mode == "" {
		mode = "overwrite"
	}
	if mode != "overwrite" && mode != "skip-existing" {
		return nil, errBad("不支持的恢复模式：" + req.Mode + "（支持 overwrite 或 skip-existing）")
	}
	// Fetch manifest via list script filtered? Read directly with a small script:
	manifestOut, merr := execChecked(r, buildBackupManifestScript(id), 25*time.Second)
	if merr != nil {
		return nil, merr
	}
	mm := mustMarkers(manifestOut.Stdout)
	if hasMarker(mm, "NEBULA_NOTFOUND") {
		return nil, errNotFound("备份不存在：" + id)
	}
	manifestRaw := strings.TrimSpace(sectionBetween(manifestOut.Stdout, "NEBULA_MANIFEST_BEGIN", "NEBULA_MANIFEST_END"))
	info, ok := backupInfoFromManifest(id, []byte(manifestRaw), 0)
	if !ok {
		return nil, &OpError{Status: 502, Msg: "解析备份清单失败", Details: manifestRaw}
	}
	if len(info.Sites) == 0 {
		return nil, errBad("备份中没有站点数据")
	}
	var payload strings.Builder
	for _, s := range info.Sites {
		sc := s.Scope
		nm := s.Name
		fbase := nm
		if sc == scopeConfD {
			fbase = nm + ".conf"
			if strings.HasSuffix(s.Path, ".conf.disabled") {
				fbase = nm + ".conf.disabled"
			}
		}
		if sc != scopeSitesAvailable && sc != scopeConfD {
			continue
		}
		en := "false"
		if s.Enabled {
			en = "true"
		}
		fmt.Fprintf(&payload, "%s\t%s\t%s\t%s\n", sc, fbase, nm, en)
	}
	res, rerr := runWithInput(r, buildBackupRestoreScript(id, mode), []byte(payload.String()), 120*time.Second)
	if rerr != nil {
		return nil, rerr
	}
	body, markers := splitMarkers(res.Stdout)
	if hasMarker(markers, "NEBULA_NOTFOUND") {
		return nil, errNotFound("备份不存在：" + id)
	}
	if res.Code != 0 || !hasMarker(markers, "NEBULA_OK=1") {
		msg := "恢复备份失败，已回滚到恢复前状态"
		if hasMarker(markers, "NEBULA_TEST_FAIL") {
			msg = "恢复备份失败：nginx -t 配置校验未通过，已回滚到恢复前状态"
		} else if hasMarker(markers, "NEBULA_RELOAD_FAIL") {
			msg = "恢复备份失败：Nginx 重载失败，已回滚到恢复前状态"
		} else if hasMarker(markers, "NEBULA_TMP_FAIL") || hasMarker(markers, "NEBULA_MKDIR_FAIL") {
			msg = "恢复备份失败：临时目录或配置目录创建失败"
		}
		return nil, &OpError{Status: 400, Msg: msg, Details: bodyTrimmed(body), Extra: map[string]any{"rolledBack": hasMarker(markers, "NEBULA_ROLLED_BACK"), "log": bodyTrimmed(body)}}
	}
	restored, skipped := []string{}, []string{}
	for _, m := range markers {
		if strings.HasPrefix(m, "NEBULA_RESTORED|") {
			parts := strings.SplitN(m, "|", 4)
			if len(parts) >= 3 {
				restored = append(restored, parts[2])
			}
		}
		if strings.HasPrefix(m, "NEBULA_SKIP|") {
			parts := strings.SplitN(m, "|", 4)
			if len(parts) >= 3 {
				skipped = append(skipped, parts[2])
			}
		}
	}
	reloaded, _ := markerValue(markers, "NEBULA_RELOADED")
	return &BackupsRestoreResult{OK: true, Restored: restored, Skipped: skipped, Reloaded: reloaded == "1", BackupID: id}, nil
}

// buildBackupManifestScript emits the manifest of a single backup.
func buildBackupManifestScript(id string) string {
	return `SUDO=''
if [ "$(id -u)" != "0" ]; then
  if sudo -n true 2>/dev/null; then SUDO='sudo -n'; fi
fi
ROOT=/var/backups/nebula-nginx
DEST="$ROOT/` + id + `"
if ! $SUDO test -f "$DEST/manifest.json"; then echo 'NEBULA_NOTFOUND'; exit 10; fi
echo 'NEBULA_MANIFEST_BEGIN'
$SUDO cat "$DEST/manifest.json"
echo
echo 'NEBULA_MANIFEST_END'
echo 'NEBULA_OK=1'
`
}

// DeleteBackup removes a backup directory.
func DeleteBackup(r Runner, idRaw string) error {
	id, err := ValidateBackupID(idRaw)
	if err != nil {
		return errBad(err.Error())
	}
	res, rerr := execChecked(r, buildBackupDeleteScript(id), 30*time.Second)
	if rerr != nil {
		return rerr
	}
	_, markers := splitMarkers(res.Stdout)
	if hasMarker(markers, "NEBULA_NOTFOUND") {
		return errNotFound("备份不存在：" + id)
	}
	if res.Code != 0 || !hasMarker(markers, "NEBULA_OK=1") {
		return &OpError{Status: 502, Msg: "删除备份失败", Details: strings.TrimSpace(res.Stderr)}
	}
	return nil
}

// DownloadBackup returns the raw tar.gz bytes of a backup.
func DownloadBackup(r Runner, idRaw string) ([]byte, string, error) {
	id, err := ValidateBackupID(idRaw)
	if err != nil {
		return nil, "", errBad(err.Error())
	}
	res, rerr := execChecked(r, buildBackupTarScript(id), 60*time.Second)
	if rerr != nil {
		return nil, "", rerr
	}
	_, markers := splitMarkers(res.Stdout)
	if hasMarker(markers, "NEBULA_NOTFOUND") {
		return nil, "", errNotFound("备份不存在：" + id)
	}
	if res.Code != 0 || !hasMarker(markers, "NEBULA_TAR_END") {
		body, _ := splitMarkers(res.Stdout)
		return nil, "", &OpError{Status: 502, Msg: "打包下载备份失败", Details: bodyTrimmed(body)}
	}
	b64 := strings.Join(strings.Fields(sectionBetween(res.Stdout, "NEBULA_TAR_BEGIN", "NEBULA_TAR_END")), "")
	data, derr := base64.StdEncoding.DecodeString(b64)
	if derr != nil {
		return nil, "", &OpError{Status: 502, Msg: "解码备份压缩包失败"}
	}
	return data, "nebula-nginx-sites-" + id + ".tar.gz", nil
}
