package nebulaedeploy

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"strconv"
	"strings"
)

// OpsSettings holds v1 ops knobs persisted under nd_settings["ops.settings"].
type OpsSettings struct {
	DiskWarnPercent     float64 `json:"diskWarnPercent"`     // disk usage percent threshold for disk.low
	MinFreeDiskMb       int     `json:"minFreeDiskMb"`       // free disk below this triggers disk.low & blocks deploy
	MetricsIntervalSec  int     `json:"metricsIntervalSec"`  // metrics_sample interval
	DefaultDiskMb       int     `json:"defaultDiskMb"`       // default per-app disk quota when unset
	DefaultMemoryMb     int     `json:"defaultMemoryMb"`     // default per-app memory limit when unset
	DefaultCPU          float64 `json:"defaultCpu"`          // default per-app cpu limit when unset
	DefaultPids         int     `json:"defaultPids"`         // default per-app pids limit when unset
	WebhookAllowPrivate bool    `json:"webhookAllowPrivate"` // global override: allow private/loopback webhook targets
	WebhookTimeoutMs    int     `json:"webhookTimeoutMs"`    // default webhook request timeout
	WebhookMaxAttempts  int     `json:"webhookMaxAttempts"`  // default attempts (1 + retries)
	WebhookRetryBaseMs  int     `json:"webhookRetryBaseMs"`  // default exponential backoff base
	TmpMaxAgeHours      int     `json:"tmpMaxAgeHours"`      // upload temp cleanup age threshold
	DailyBackupHour     int     `json:"dailyBackupHour"`     // local hour for daily_backup task
	CertRenewHour       int     `json:"certRenewHour"`       // local hour for cert_renew task
	CertRenewDays       int     `json:"certRenewDays"`       // renew certs expiring within N days
}

const opsSettingsKey = "ops.settings"

func defaultOpsSettings() OpsSettings {
	s := OpsSettings{
		DiskWarnPercent:     90,
		MinFreeDiskMb:       512,
		MetricsIntervalSec:  60,
		DefaultDiskMb:       2048,
		DefaultMemoryMb:     512,
		DefaultCPU:          1.0,
		DefaultPids:         128,
		WebhookAllowPrivate: false,
		WebhookTimeoutMs:    5000,
		WebhookMaxAttempts:  4,
		WebhookRetryBaseMs:  500,
		TmpMaxAgeHours:      24,
		DailyBackupHour:     3,
		CertRenewHour:       3,
		CertRenewDays:       30,
	}
	// Environment overrides (useful for tests / operator tuning).
	if v := strings.TrimSpace(envVar("NEBULA_DEPLOY_DISK_WARN_PERCENT", "")); v != "" {
		if f, err := strconv.ParseFloat(v, 64); err == nil && f > 0 && f <= 100 {
			s.DiskWarnPercent = f
		}
	}
	if v := envInt("NEBULA_DEPLOY_MIN_FREE_DISK_MB", 0); v > 0 {
		s.MinFreeDiskMb = v
	}
	if v := envInt("NEBULA_DEPLOY_METRICS_INTERVAL_SEC", 0); v > 0 {
		s.MetricsIntervalSec = v
	}
	return s
}

func (a *App) loadOpsSettings(ctx context.Context) *OpsSettings {
	st := a.ops()
	st.settingsMu.Lock()
	if st.settings != nil {
		cp := *st.settings
		st.settingsMu.Unlock()
		return &cp
	}
	st.settingsMu.Unlock()
	s := defaultOpsSettings()
	if db := a.currentDB(); db != nil {
		var raw string
		if err := queryRowContext(ctx, db, `SELECT value FROM nd_settings WHERE key=?`, opsSettingsKey).Scan(&raw); err == nil && strings.TrimSpace(raw) != "" {
			_ = json.Unmarshal([]byte(raw), &s)
		}
	}
	s = sanitizeOpsSettings(s)
	st.settingsMu.Lock()
	st.settings = &s
	cp := s
	st.settingsMu.Unlock()
	return &cp
}

func sanitizeOpsSettings(s OpsSettings) OpsSettings {
	def := defaultOpsSettings()
	if s.DiskWarnPercent <= 0 || s.DiskWarnPercent > 100 {
		s.DiskWarnPercent = def.DiskWarnPercent
	}
	if s.MinFreeDiskMb < 0 {
		s.MinFreeDiskMb = def.MinFreeDiskMb
	}
	if s.MetricsIntervalSec < 1 || s.MetricsIntervalSec > 3600 {
		s.MetricsIntervalSec = def.MetricsIntervalSec
	}
	if s.DefaultDiskMb <= 0 {
		s.DefaultDiskMb = def.DefaultDiskMb
	}
	if s.DefaultMemoryMb <= 0 {
		s.DefaultMemoryMb = def.DefaultMemoryMb
	}
	if s.DefaultCPU <= 0 {
		s.DefaultCPU = def.DefaultCPU
	}
	if s.DefaultPids <= 0 {
		s.DefaultPids = def.DefaultPids
	}
	if s.WebhookTimeoutMs < 100 || s.WebhookTimeoutMs > 60000 {
		s.WebhookTimeoutMs = def.WebhookTimeoutMs
	}
	if s.WebhookMaxAttempts < 1 || s.WebhookMaxAttempts > 10 {
		s.WebhookMaxAttempts = def.WebhookMaxAttempts
	}
	if s.WebhookRetryBaseMs < 10 || s.WebhookRetryBaseMs > 600000 {
		s.WebhookRetryBaseMs = def.WebhookRetryBaseMs
	}
	if s.TmpMaxAgeHours < 1 || s.TmpMaxAgeHours > 24*30 {
		s.TmpMaxAgeHours = def.TmpMaxAgeHours
	}
	if s.DailyBackupHour < 0 || s.DailyBackupHour > 23 {
		s.DailyBackupHour = def.DailyBackupHour
	}
	if s.CertRenewHour < 0 || s.CertRenewHour > 23 {
		s.CertRenewHour = def.CertRenewHour
	}
	if s.CertRenewDays < 1 || s.CertRenewDays > 365 {
		s.CertRenewDays = def.CertRenewDays
	}
	return s
}

func (a *App) saveOpsSettings(ctx context.Context, s OpsSettings) error {
	s = sanitizeOpsSettings(s)
	db := a.currentDB()
	if db == nil {
		return errDBNotReady
	}
	if _, err := db.ExecContext(ctx, `INSERT INTO nd_settings(key,value,updated_at) VALUES(?,?,?)
ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`, opsSettingsKey, marshalJSON(s), nowISO()); err != nil {
		return err
	}
	st := a.ops()
	st.settingsMu.Lock()
	cp := s
	st.settings = &cp
	st.settingsMu.Unlock()
	// invalidate disk cache when thresholds changed
	st.diskMu.Lock()
	st.diskHasStat = false
	st.diskMu.Unlock()
	return nil
}

func (a *App) handleConsoleGetOpsSettings(w http.ResponseWriter, r *http.Request) {
	s := a.loadOpsSettings(r.Context())
	writeJSON(w, 200, map[string]any{"ok": true, "settings": s, "items": s})
}

func (a *App) handleConsolePatchOpsSettings(w http.ResponseWriter, r *http.Request) {
	cur := a.loadOpsSettings(r.Context())
	var patch map[string]any
	if err := decodeJSON(r, &patch); err != nil {
		writeDecodeErr(w, err)
		return
	}
	num := func(v any) (float64, bool) {
		switch t := v.(type) {
		case float64:
			return t, true
		case int:
			return float64(t), true
		case json.Number:
			f, err := t.Float64()
			return f, err == nil
		}
		return 0, false
	}
	for k, v := range patch {
		f, okNum := num(v)
		switch k {
		case "diskWarnPercent":
			if !okNum || f <= 0 || f > 100 {
				writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "diskWarnPercent 必须在 (0,100] 范围内", map[string]any{"field": k}))
				return
			}
			cur.DiskWarnPercent = f
		case "minFreeDiskMb":
			if !okNum || f < 0 || f > 100_000_000 {
				writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "minFreeDiskMb 不合法", map[string]any{"field": k}))
				return
			}
			cur.MinFreeDiskMb = int(f)
		case "metricsIntervalSec":
			if !okNum || f < 1 || f > 3600 {
				writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "metricsIntervalSec 必须在 1–3600 之间", map[string]any{"field": k}))
				return
			}
			cur.MetricsIntervalSec = int(f)
		case "defaultDiskMb":
			if !okNum || f < 1 || f > 1_048_576 {
				writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "defaultDiskMb 必须在 1–1048576 之间", map[string]any{"field": k}))
				return
			}
			cur.DefaultDiskMb = int(f)
		case "defaultMemoryMb":
			if !okNum || f < 32 || f > 1_048_576 {
				writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "defaultMemoryMb 不合法", map[string]any{"field": k}))
				return
			}
			cur.DefaultMemoryMb = int(f)
		case "defaultCpu":
			if !okNum || f < 0.05 || f > 256 {
				writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "defaultCpu 不合法", map[string]any{"field": k}))
				return
			}
			cur.DefaultCPU = f
		case "defaultPids":
			if !okNum || f < 8 || f > 65536 {
				writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "defaultPids 不合法", map[string]any{"field": k}))
				return
			}
			cur.DefaultPids = int(f)
		case "webhookAllowPrivate":
			b, ok := v.(bool)
			if !ok {
				writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "webhookAllowPrivate 必须为布尔值", map[string]any{"field": k}))
				return
			}
			cur.WebhookAllowPrivate = b
		case "webhookTimeoutMs":
			if !okNum || f < 100 || f > 60000 {
				writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "webhookTimeoutMs 必须在 100–60000 之间", map[string]any{"field": k}))
				return
			}
			cur.WebhookTimeoutMs = int(f)
		case "webhookMaxAttempts":
			if !okNum || f < 1 || f > 10 {
				writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "webhookMaxAttempts 必须在 1–10 之间", map[string]any{"field": k}))
				return
			}
			cur.WebhookMaxAttempts = int(f)
		case "webhookRetryBaseMs":
			if !okNum || f < 10 || f > 600000 {
				writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "webhookRetryBaseMs 必须在 10–600000 之间", map[string]any{"field": k}))
				return
			}
			cur.WebhookRetryBaseMs = int(f)
		case "tmpMaxAgeHours":
			if !okNum || f < 1 || f > 720 {
				writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "tmpMaxAgeHours 必须在 1–720 之间", map[string]any{"field": k}))
				return
			}
			cur.TmpMaxAgeHours = int(f)
		case "dailyBackupHour", "certRenewHour":
			if !okNum || f < 0 || f > 23 || math.Trunc(f) != f {
				writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", k+" 必须是 0–23 的整数", map[string]any{"field": k}))
				return
			}
			if k == "dailyBackupHour" {
				cur.DailyBackupHour = int(f)
			} else {
				cur.CertRenewHour = int(f)
			}
		case "certRenewDays":
			if !okNum || f < 1 || f > 365 {
				writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "certRenewDays 必须在 1–365 之间", map[string]any{"field": k}))
				return
			}
			cur.CertRenewDays = int(f)
		default:
			writeAPIError(w, newAPIError(400, "ND_E_VALIDATION", "未知设置字段："+k, map[string]any{"field": k}))
			return
		}
	}
	if err := a.saveOpsSettings(r.Context(), *cur); err != nil {
		writeAPIError(w, newAPIError(500, "ND_E_INTERNAL", "保存运维设置失败", nil))
		return
	}
	a.audit(r.Context(), "console", "", "", "update_ops_settings", RiskAuto, true, "更新运维监控设置", map[string]any{"keys": mapKeys(patch)})
	writeJSON(w, 200, map[string]any{"ok": true, "settings": cur})
}
