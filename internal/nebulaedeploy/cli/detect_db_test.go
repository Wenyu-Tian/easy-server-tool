package cli

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/nebula-console/nebula/internal/nebulaedeploy/bundlefmt"
)

func writeFixture(t *testing.T, dir string, files map[string]string) {
	t.Helper()
	for rel, content := range files {
		p := filepath.Join(dir, rel)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func findSpec(specs []bundlefmt.DatabaseSpec, engine string) *bundlefmt.DatabaseSpec {
	for i := range specs {
		if specs[i].Engine == engine {
			return &specs[i]
		}
	}
	return nil
}

func TestDetectEnvAndPrisma(t *testing.T) {
	dir := t.TempDir()
	writeFixture(t, dir, map[string]string{
		".env.example": "DATABASE_URL=postgres://user:secret@prod.example.com:5432/mydb\n",
		".env":         "DATABASE_URL=postgres://user:online-secret@prod.example.com:5432/mydb\nREDIS_URL=redis://localhost:6379\n",
		"prisma/schema.prisma": `datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}
`,
	})
	specs := detectDatabases(dir)
	if len(specs) != 1 {
		t.Fatalf("expected 1 db spec, got %+v", specs)
	}
	s := specs[0]
	if s.Engine != "postgres" || s.Env["url"] != "DATABASE_URL" {
		t.Fatalf("unexpected env spec: %+v", s)
	}
	if s.Confidence != "high" {
		t.Errorf("confidence should be high, got %s", s.Confidence)
	}
	if len(s.DetectedFrom) == 0 {
		t.Errorf("detectedFrom should list sources")
	}
	// Values must never leak into specs.
	for _, src := range s.DetectedFrom {
		if src == "" || hasSub(src, "online-secret") || hasSub(src, "prod.example.com") {
			t.Errorf("value leaked in detectedFrom: %q", src)
		}
	}
}

func hasSub(s, sub string) bool { return strings.Contains(s, sub) }

func TestDetectDockerCompose(t *testing.T) {
	dir := t.TempDir()
	writeFixture(t, dir, map[string]string{
		"docker-compose.yml": `services:
  db:
    image: mysql:8
    environment:
      MYSQL_ROOT_PASSWORD: secret
      MYSQL_DATABASE: app
  api:
    image: node:20
    environment:
      - DB_HOST=db
      - DB_PORT=3306
      - DATABASE_URL=mysql://root:secret@db:3306/app
    depends_on:
      - db
`,
	})
	specs := detectDatabases(dir)
	if len(specs) != 1 || specs[0].Engine != "mysql" {
		t.Fatalf("expected mysql spec, got %+v", specs)
	}
	if specs[0].Env["url"] != "DATABASE_URL" && specs[0].Env["host"] != "DB_HOST" {
		t.Fatalf("expected url or host env name, got %+v", specs[0].Env)
	}
}

func TestDetectSpringAndDotnetAndSource(t *testing.T) {
	dir := t.TempDir()
	writeFixture(t, dir, map[string]string{
		"src/main/resources/application.yml": "spring:\n  datasource:\n    url: jdbc:postgresql://${DB_HOST}:${DB_PORT}/${DB_NAME}\n    username: ${DB_USER}\n    password: ${DB_PASSWORD}\n",
	})
	specs := detectDatabases(dir)
	s := findSpec(specs, "postgres")
	if s == nil {
		t.Fatalf("expected postgres spec: %+v", specs)
	}
	if s.Env["host"] != "DB_HOST" || s.Env["port"] != "DB_PORT" || s.Env["database"] != "DB_NAME" || s.Env["username"] != "DB_USER" || s.Env["password"] != "DB_PASSWORD" {
		t.Fatalf("spring parts env wrong: %+v", s.Env)
	}

	// .NET appsettings
	dir2 := t.TempDir()
	writeFixture(t, dir2, map[string]string{
		"appsettings.json": `{"ConnectionStrings":{"Default":"Host=127.0.0.1;Database=app;Username=${DB_USER};Password=${DB_PASSWORD}"}}`,
	})
	specs2 := detectDatabases(dir2)
	s2 := findSpec(specs2, "postgres")
	if s2 == nil || s2.Env["username"] != "DB_USER" || s2.Env["password"] != "DB_PASSWORD" {
		t.Fatalf(".NET detection wrong: %+v", specs2)
	}

	// Go source os.Getenv + viper + template URL
	dir3 := t.TempDir()
	writeFixture(t, dir3, map[string]string{
		"main.go": `package main
import ("os"; "fmt")
func main() {
  dsn := os.Getenv("MY_POSTGRES_DSN")
  h := os.Getenv("PGHOST")
  _ = fmt.Sprintf("postgres://%s@localhost/db", h)
  _ = dsn
  // postgres database
}
`,
	})
	specs3 := detectDatabases(dir3)
	s3 := findSpec(specs3, "postgres")
	if s3 == nil {
		t.Fatalf("go source detection failed: %+v", specs3)
	}
	foundURL := s3.Env["url"] == "MY_POSTGRES_DSN" || s3.Env["host"] == "PGHOST"
	if !foundURL {
		t.Fatalf("go env vars not detected: %+v", s3.Env)
	}
}

func TestDetectMySQLAndNoDB(t *testing.T) {
	dir := t.TempDir()
	writeFixture(t, dir, map[string]string{
		".env":       "MYSQL_URL=mysql://root:pass@127.0.0.1:3306/app\n",
		"index.html": "<html></html>",
	})
	specs := detectDatabases(dir)
	if len(specs) != 1 || specs[0].Engine != "mysql" || specs[0].Env["url"] != "MYSQL_URL" {
		t.Fatalf("mysql env detection wrong: %+v", specs)
	}

	empty := t.TempDir()
	writeFixture(t, empty, map[string]string{"main.go": "package main\nfunc main(){}\n"})
	if got := detectDatabases(empty); len(got) != 0 {
		t.Fatalf("no db dependency should produce no specs, got %+v", got)
	}
}

func TestDetectDrizzleKnexAndPython(t *testing.T) {
	dir := t.TempDir()
	writeFixture(t, dir, map[string]string{
		"drizzle.config.ts": "export default { dialect: 'postgresql', dbCredentials: { url: process.env.DRIZZLE_DB_URL } }\n",
		"src/db.ts":         "import postgres from 'postgres'; const sql = postgres(process.env.DATABASE_URL!);\n",
	})
	specs := detectDatabases(dir)
	s := findSpec(specs, "postgres")
	if s == nil {
		t.Fatalf("drizzle detection failed: %+v", specs)
	}
	if s.Env["url"] != "DRIZZLE_DB_URL" && s.Env["url"] != "DATABASE_URL" {
		t.Fatalf("unexpected drizzle env: %+v", s.Env)
	}

	dir2 := t.TempDir()
	writeFixture(t, dir2, map[string]string{
		"settings.py": "DATABASES = {'default': {'ENGINE': 'django.db.backends.postgresql', 'NAME': os.environ.get('PG_DATABASE'), 'HOST': os.getenv('PG_HOST'), 'PASSWORD': os.environ['PG_PASSWORD']}}\n",
	})
	specs2 := detectDatabases(dir2)
	s2 := findSpec(specs2, "postgres")
	if s2 == nil || s2.Env["host"] != "PG_HOST" || s2.Env["password"] != "PG_PASSWORD" {
		t.Fatalf("python detection wrong: %+v", specs2)
	}
}

func TestMergeConfiguredNormalizesConnectionString(t *testing.T) {
	cfg := []bundlefmt.DatabaseSpec{{
		Key: "main", Engine: "postgres", Mode: "managed",
		Env: map[string]string{"connectionString": "CONN_URL"},
	}}
	out := mergeConfiguredDatabases(cfg, nil)
	if len(out) != 1 || out[0].Env["url"] != "CONN_URL" || out[0].Env["connectionString"] != "" {
		t.Fatalf("connectionString alias not normalized: %+v", out)
	}
}
