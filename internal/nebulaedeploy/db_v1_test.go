package nebulaedeploy

import (
	"errors"
	"strings"
	"testing"
	"time"
)

func TestParseExternalURL(t *testing.T) {
	okCases := []struct {
		engine, raw    string
		host           string
		port           int
		user, pass, db string
	}{
		{"postgres", "postgres://alice:s3cr3t@db.example.com:5433/appdb?sslmode=require", "db.example.com", 5433, "alice", "s3cr3t", "appdb"},
		{"postgres", "postgresql://bob@10.0.0.5/app", "10.0.0.5", 5432, "bob", "", "app"},
		{"mysql", "mysql://root:p%40ss%3Aword@127.0.0.1:3307/shop?charset=utf8mb4", "127.0.0.1", 3307, "root", "p@ss:word", "shop"},
		{"mysql", "mysql://u:p@[::1]/x", "::1", 3306, "u", "p", "x"},
		{"", "postgres://u:p@h/db", "h", 5432, "u", "p", "db"},
	}
	for _, c := range okCases {
		cn, err := parseExternalURL(c.engine, c.raw)
		if err != nil {
			t.Fatalf("expected ok for %q: %v", c.raw, err)
		}
		if cn.Host != c.host || cn.Port != c.port || cn.User != c.user || cn.Password != c.pass || cn.Database != c.db {
			t.Errorf("parse %q => %+v", c.raw, cn)
		}
		if (c.pass != "" && strings.Contains(cn.redactedEndpoint(), c.pass)) || strings.Contains(cn.redactedEndpoint(), "@") {
			t.Errorf("redactedEndpoint leaked credentials: %s", cn.redactedEndpoint())
		}
	}
	badCases := []struct {
		engine, raw string
	}{
		{"postgres", ""},
		{"postgres", "not a url"},
		{"postgres", "mysql://u:p@h/db"},
		{"mysql", "postgres://u:p@h/db"},
		{"postgres", "postgres://u:p@h:99999/db"},
		{"postgres", "postgres://u:p@/db"},
		{"postgres", "postgres://u:p@h/"},
		{"postgres", "postgres://u:p@h/a/b"},
		{"postgres", "postgres:opaque"},
		{"oracle", "oracle://u:p@h/db"},
	}
	for _, c := range badCases {
		if _, err := parseExternalURL(c.engine, c.raw); err == nil {
			t.Errorf("expected rejection for engine=%q url=%q", c.engine, c.raw)
		}
	}
}

func TestBuildDBContainerArgs(t *testing.T) {
	base := dbContainerSpec{
		ID: "db_abc", Container: "nebula-db-admin-demo", Engine: "postgres", Image: "postgres:16",
		DataDir: "/tmp/root/var/lib/nebula/users/admin/databases/demo/data", EnvFile: "/tmp/env", Port: 20500,
		QuotaMb: 1024, CPU: 1.0, UID: 1000, GID: 1000, DBName: "nd_demo", Username: "nd_demo",
	}
	args := strings.Join(buildDBContainerArgs(base), " ")
	for _, want := range []string{
		"--name nebula-db-admin-demo",
		"--restart unless-stopped",
		"--memory 1024m",
		"--cpus 1.00",
		"--pids-limit 512",
		"--security-opt no-new-privileges",
		"--user 1000:1000",
		base.DataDir + ":/var/lib/postgresql/data",
		"-p 127.0.0.1:20500:5432",
		"--env-file /tmp/env",
		"postgres:16",
	} {
		if !strings.Contains(args, want) {
			t.Errorf("postgres args missing %q: %s", want, args)
		}
	}
	if strings.Contains(args, "POSTGRES_PASSWORD") {
		t.Errorf("password must not appear in container args: %s", args)
	}
	my := base
	my.Engine = "mysql"
	my.Image = "mysql:8"
	my.QuotaMb = 512
	my.Port = 20600
	myargs := strings.Join(buildDBContainerArgs(my), " ")
	for _, want := range []string{
		"--memory 512m",
		my.DataDir + ":/var/lib/mysql",
		"--tmpfs /run/mysqld:rw,uid=1000,gid=1000",
		"-p 127.0.0.1:20600:3306",
		"mysql:8",
	} {
		if !strings.Contains(myargs, want) {
			t.Errorf("mysql args missing %q: %s", want, myargs)
		}
	}
	if got := dbCPUForQuota(512); got != 1.0 {
		t.Errorf("cpu for 512MB = %v", got)
	}
	if got := dbCPUForQuota(2048); got != 2.0 {
		t.Errorf("cpu for 2048MB = %v", got)
	}
	if got := dbCPUForQuota(8192); got != 4.0 {
		t.Errorf("cpu for 8192MB = %v", got)
	}
	if v := versionFromDBImage("postgres:16", "postgres"); v != "16" {
		t.Errorf("version = %q", v)
	}
	if v := versionFromDBImage("docker.m.daocloud.io/library/mysql:8", "mysql"); v != "8" {
		t.Errorf("version = %q", v)
	}
	if v := versionFromDBImage("mysql", "mysql"); v != "8" {
		t.Errorf("default version = %q", v)
	}
}

func TestBackupScheduleAndPolicy(t *testing.T) {
	h, m, err := parseBackupSchedule("03:00")
	if err != nil || h != 3 || m != 0 {
		t.Fatalf("parse 03:00 => %d %d %v", h, m, err)
	}
	h, m, err = parseBackupSchedule("23:59")
	if err != nil || h != 23 || m != 59 {
		t.Fatalf("parse 23:59 => %d %d %v", h, m, err)
	}
	for _, bad := range []string{"", "3:00", "24:00", "12:60", "ab:cd", "03:00:00"} {
		if _, _, err := parseBackupSchedule(bad); err == nil {
			t.Errorf("expected invalid schedule %q", bad)
		}
	}
	now := time.Date(2026, 3, 1, 2, 30, 0, 0, time.Local)
	next := nextScheduledRun("03:00", now)
	if next.Day() != 1 || next.Hour() != 3 || next.Minute() != 0 {
		t.Errorf("next run wrong: %v", next)
	}
	now2 := time.Date(2026, 3, 1, 4, 0, 0, 0, time.Local)
	next2 := nextScheduledRun("03:00", now2)
	if next2.Day() != 2 || next2.Hour() != 3 {
		t.Errorf("next run (next day) wrong: %v", next2)
	}
	// policy inheritance
	managed := &Database{ID: "db_1", Mode: "managed"}
	p := computeEffectivePolicy(managed, 0, -1, &Settings{BackupRetentionDays: 7})
	if p.EffectiveRetentionDays != 7 || !p.EffectiveDailyEnabled || p.DailyEnabled != nil {
		t.Errorf("managed inherit policy wrong: %+v", p)
	}
	p = computeEffectivePolicy(managed, 2, 0, &Settings{BackupRetentionDays: 7})
	if p.EffectiveRetentionDays != 2 || p.EffectiveDailyEnabled || p.DailyEnabled == nil || *p.DailyEnabled {
		t.Errorf("managed override policy wrong: %+v", p)
	}
	ext := &Database{ID: "db_2", Mode: "external"}
	p = computeEffectivePolicy(ext, 0, -1, &Settings{BackupRetentionDays: 5, ExternalDailyBackups: false})
	if p.EffectiveDailyEnabled || p.EffectiveRetentionDays != 5 {
		t.Errorf("external default policy wrong: %+v", p)
	}
	p = computeEffectivePolicy(ext, 0, -1, &Settings{BackupRetentionDays: 5, ExternalDailyBackups: true})
	if !p.EffectiveDailyEnabled {
		t.Errorf("external opt-in policy wrong: %+v", p)
	}
	p = computeEffectivePolicy(ext, 0, 1, &Settings{BackupRetentionDays: 5, ExternalDailyBackups: false})
	if !p.EffectiveDailyEnabled {
		t.Errorf("external per-db enable override wrong: %+v", p)
	}
	if effectiveBackupSchedule(nil) != "03:00" || effectiveBackupSchedule(&Settings{BackupSchedule: "bogus"}) != "03:00" {
		t.Errorf("schedule default wrong")
	}
	if effectiveRetentionDaysGlobal(nil) != 7 {
		t.Errorf("retention default wrong")
	}
}

func TestDBUnavailableMapping(t *testing.T) {
	e := &dbDriverError{Reason: "image_unavailable", Message: "镜像不可用", Details: map[string]any{"image": "postgres:16", "pullError": "postgres://u:secret@h/db timeout"}}
	apiErr := dbUnavailable("创建失败：", e)
	if apiErr.Status != 503 || apiErr.Code != "ND_E_DB_UNAVAILABLE" {
		t.Fatalf("unexpected mapping: %+v", apiErr)
	}
	if apiErr.Details["reason"] != "image_unavailable" || apiErr.Details["image"] != "postgres:16" {
		t.Errorf("details not preserved: %+v", apiErr.Details)
	}
	if strings.Contains(apiErr.Details["pullError"].(string), "secret") {
		t.Errorf("details leaked password: %v", apiErr.Details["pullError"])
	}
	plain := dbUnavailable("失败：", errors.New("password=hunter2 failed"))
	if plain.Details["reason"] != "unavailable" || strings.Contains(plain.Message, "hunter2") {
		t.Errorf("plain error mapping wrong: %+v", plain)
	}
}

func TestManifestYAMLHelpers(t *testing.T) {
	if got := sanitizeYAMLKey("DB.Host-1"); got != "DB_Host-1" {
		t.Errorf("sanitizeYAMLKey = %q", got)
	}
	if got := sanitizeYAMLKey("中文"); got != "__" {
		t.Errorf("sanitizeYAMLKey non-ascii = %q", got)
	}
	if got := yamlQuote(`a"b`); got != `"a\"b"` {
		t.Errorf("yamlQuote = %q", got)
	}
	if got := healthPathOfBundle(nil); got != "/" {
		t.Errorf("healthPathOfBundle nil = %q", got)
	}
}

func TestTruncatedLimitParsing(t *testing.T) {
	csv := "id,name\n1,a\n2,b\n"
	res, err := parseCSVResultInternal(csv, 1, 2)
	if err != nil || len(res.Rows) != 1 || !res.Truncated || res.RowCount != 1 {
		t.Errorf("csv truncation wrong: %+v err=%v", res, err)
	}
	res2, _ := parseCSVResultInternal(csv, 2, 3)
	if res2.Truncated || len(res2.Rows) != 2 {
		t.Errorf("csv no-truncation wrong: %+v", res2)
	}
	tsv := "id\tname\n1\ta\n2\tb\n"
	res3, err := parseTSVResultInternal(tsv, 1, 2)
	if err != nil || len(res3.Rows) != 1 || !res3.Truncated {
		t.Errorf("tsv truncation wrong: %+v err=%v", res3, err)
	}
	nohdr, err := parseTSVNoHeader("items\t24576\t2\n")
	if err != nil || len(nohdr.Rows) != 1 || len(nohdr.Rows[0]) != 3 {
		t.Errorf("parseTSVNoHeader wrong: %+v err=%v", nohdr, err)
	}
}
