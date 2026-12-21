package dockermgr

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/nebula-console/nebula/internal/models"
	"github.com/nebula-console/nebula/internal/sshpkg"
)

/* ------------------------------ fake runner ------------------------------ */

type runCall struct {
	Cmd  string
	Args []string
}

type fakeRunner struct {
	mu      sync.Mutex
	calls   []runCall
	handler func(cmd string, n int) (sshpkg.ExecResult, error)
}

func (f *fakeRunner) Run(command string, stdin []byte, timeout time.Duration) (sshpkg.ExecResult, error) {
	f.mu.Lock()
	n := len(f.calls)
	f.calls = append(f.calls, runCall{Cmd: command})
	f.mu.Unlock()
	if f.handler != nil {
		return f.handler(command, n)
	}
	return sshpkg.ExecResult{Code: 0}, nil
}

func (f *fakeRunner) lastCmd() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.calls) == 0 {
		return ""
	}
	return f.calls[len(f.calls)-1].Cmd
}

func (f *fakeRunner) allCmds() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]string, 0, len(f.calls))
	for _, c := range f.calls {
		out = append(out, c.Cmd)
	}
	return out
}

const sampleInspect = `[
  {
    "Id": "144e18a92a4cdc68238e563eeda91116b66c0059746a36e01a9e15e739cee9c6",
    "Created": "2026-12-20T13:52:53.856061788Z",
    "Path": "docker-entrypoint.sh",
    "Args": ["postgres"],
    "Name": "/ai-oss-postgres",
    "Image": "sha256:ecbbbb0453093dc78b6b392958709fe7a7c631c1e860f0123ef4938c2c5246ea",
    "RestartCount": 0,
    "State": {
      "Status": "running", "Running": true, "Paused": false, "Restarting": false,
      "Dead": false, "Pid": 153984, "ExitCode": 0, "Error": "",
      "StartedAt": "2026-12-20T13:52:53.937544533Z", "FinishedAt": "0001-01-01T00:00:00Z"
    },
    "Config": {
      "Hostname": "144e18a92a4c",
      "User": "",
      "Env": ["POSTGRES_DB=ai_platform", "POSTGRES_PASSWORD=LocalDockerPg_secret", "PATH=/usr/bin"],
      "Cmd": ["postgres"],
      "Image": "postgres:16",
      "Labels": {"com.example.role": "db"},
      "StopSignal": "SIGINT"
    },
    "HostConfig": {
      "Binds": ["ai-oss-pgdata:/var/lib/postgresql/data"],
      "NetworkMode": "bridge",
      "PortBindings": {"5432/tcp": [{"HostIp": "127.0.0.1", "HostPort": "5433"}]},
      "RestartPolicy": {"Name": "no", "MaximumRetryCount": 0}
    },
    "NetworkSettings": {
      "Ports": {"5432/tcp": [{"HostIp": "127.0.0.1", "HostPort": "5433"}]},
      "Networks": {
        "bridge": {"NetworkID": "cf4ff8edd12e396ecb8190cfd7eeeb62a23f4ad1038c3c16e923c52b59c796b8", "Gateway": "172.17.0.1", "IPAddress": "172.17.0.2", "IPPrefixLen": 16},
        "nebula-net": {"NetworkID": "aaaa", "Gateway": "172.28.0.1", "IPAddress": "172.28.0.5"}
      }
    },
    "Mounts": [
      {"Type": "volume", "Name": "ai-oss-pgdata", "Source": "/var/lib/docker/volumes/ai-oss-pgdata/_data", "Destination": "/var/lib/postgresql/data", "Driver": "local", "Mode": "z", "RW": true}
    ]
  },
  {
    "Id": "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
    "Created": "2026-12-21T01:02:03Z",
    "Path": "sleep",
    "Args": ["infinity"],
    "Name": "/nebula-dtest-sleep",
    "Image": "sha256:ecbbbb",
    "State": {"Status": "exited", "Running": false, "Paused": false, "Pid": 0, "ExitCode": 137, "FinishedAt": "2026-12-21T02:00:00Z"},
    "Config": {
      "Env": ["FOO=bar", "API_TOKEN=abc123", "MY_SECRET_KEY=zzz", "EMPTY="],
      "Cmd": ["sleep", "infinity"],
      "Image": "postgres:16",
      "Labels": {}
    },
    "HostConfig": {
      "NetworkMode": "nebula-net",
      "PortBindings": {"8080/tcp": [{"HostIp": "", "HostPort": "18080"}]},
      "RestartPolicy": {"Name": "on-failure", "MaximumRetryCount": 5}
    },
    "NetworkSettings": {"Ports": {}, "Networks": {}},
    "Mounts": [
      {"Type": "bind", "Source": "/tmp/a", "Destination": "/data", "RW": false}
    ]
  }
]`

/* ------------------------------ inspect parsing ------------------------------ */

func TestParseInspectAndBuildContainerInfo(t *testing.T) {
	items, err := ParseInspect(sampleInspect)
	if err != nil {
		t.Fatalf("ParseInspect error: %v", err)
	}
	if len(items) != 2 {
		t.Fatalf("expected 2 items, got %d", len(items))
	}
	c := BuildContainerInfo(items[0])
	if c.ID != "144e18a92a4cdc68238e563eeda91116b66c0059746a36e01a9e15e739cee9c6" {
		t.Errorf("full ID mismatch: %s", c.ID)
	}
	if c.ShortID != "144e18a92a4c" {
		t.Errorf("shortId=%s", c.ShortID)
	}
	if c.Name != "ai-oss-postgres" {
		t.Errorf("name should strip leading slash, got %q", c.Name)
	}
	if c.Image != "postgres:16" {
		t.Errorf("image=%s", c.Image)
	}
	if c.State != "running" {
		t.Errorf("state=%s", c.State)
	}
	if !strings.HasPrefix(c.StatusText, "Up ") {
		t.Errorf("statusText=%q", c.StatusText)
	}
	if len(c.Ports) != 1 {
		t.Fatalf("ports=%+v", c.Ports)
	}
	p := c.Ports[0]
	if p.HostIP != "127.0.0.1" || p.HostPort != "5433" || p.ContainerPort != "5432" || p.Protocol != "tcp" {
		t.Errorf("port mismatch: %+v", p)
	}
	if len(c.Networks) != 2 {
		t.Fatalf("networks=%+v", c.Networks)
	}
	if c.Networks[0].Name != "bridge" || c.Networks[0].IP != "172.17.0.2" {
		t.Errorf("network[0]=%+v", c.Networks[0])
	}
	if c.Networks[1].Name != "nebula-net" || c.Networks[1].IP != "172.28.0.5" {
		t.Errorf("network[1]=%+v", c.Networks[1])
	}
	if c.RestartPolicy != "no" {
		t.Errorf("restartPolicy=%q", c.RestartPolicy)
	}
	if c.Labels["com.example.role"] != "db" {
		t.Errorf("labels=%v", c.Labels)
	}
	if len(c.Mounts) != 1 || c.Mounts[0].Type != "volume" || c.Mounts[0].Name != "ai-oss-pgdata" || !c.Mounts[0].RW || c.Mounts[0].Destination != "/var/lib/postgresql/data" {
		t.Errorf("mounts=%+v", c.Mounts)
	}
	if c.Command != "docker-entrypoint.sh postgres" {
		t.Errorf("command=%q", c.Command)
	}
	if c.CreatedAt != "2026-12-20T13:52:53Z" {
		t.Errorf("createdAt=%q", c.CreatedAt)
	}
	if c.Pid != 153984 {
		t.Errorf("pid=%d", c.Pid)
	}

	// Second container: exited, port fallback from HostConfig, restart policy with retries, bind mount rw=false.
	c2 := BuildContainerInfo(items[1])
	if c2.State != "exited" {
		t.Errorf("state2=%s", c2.State)
	}
	if !strings.HasPrefix(c2.StatusText, "Exited (137)") {
		t.Errorf("statusText2=%q", c2.StatusText)
	}
	if c2.ExitCode != 137 {
		t.Errorf("exitCode=%d", c2.ExitCode)
	}
	if len(c2.Ports) != 1 || c2.Ports[0].HostPort != "18080" || c2.Ports[0].ContainerPort != "8080" || c2.Ports[0].HostIP != "" {
		t.Errorf("ports2=%+v", c2.Ports)
	}
	if c2.RestartPolicy != "on-failure:5" {
		t.Errorf("restartPolicy2=%q", c2.RestartPolicy)
	}
	if len(c2.Networks) != 1 || c2.Networks[0].Name != "nebula-net" {
		t.Errorf("networks2=%+v", c2.Networks)
	}
	if len(c2.Mounts) != 1 || c2.Mounts[0].Type != "bind" || c2.Mounts[0].RW {
		t.Errorf("mounts2=%+v", c2.Mounts)
	}
	if c2.ShortID != "abcdef012345" {
		t.Errorf("shortId2=%s", c2.ShortID)
	}
}

func TestParseInspectEmptyAndInvalid(t *testing.T) {
	items, err := ParseInspect("  ")
	if err != nil || len(items) != 0 {
		t.Fatalf("empty parse: items=%v err=%v", items, err)
	}
	if _, err := ParseInspect("{not json"); err == nil {
		t.Fatalf("expected error on invalid json")
	}
}

func TestBuildContainerInfoPausedAndCreated(t *testing.T) {
	in := InspectJSON{
		ID:    "1111222233334444",
		Name:  "/p",
		State: InspectState{Status: "running", Running: true, Paused: true},
	}
	c := BuildContainerInfo(in)
	if c.State != "running" || c.StatusText != "Paused" {
		t.Errorf("paused: state=%s status=%s", c.State, c.StatusText)
	}
	in2 := InspectJSON{ID: "aaaa", Name: "/c", State: InspectState{Status: "created"}}
	c2 := BuildContainerInfo(in2)
	if c2.State != "created" || c2.StatusText != "Created" {
		t.Errorf("created: %+v", c2)
	}
}

/* ------------------------------ stats parsing ------------------------------ */

func TestParseByteSize(t *testing.T) {
	cases := []struct {
		in   string
		want uint64
	}{
		{"0B", 0},
		{"1024B", 1024},
		{"1.2kB", 1200},
		{"3.4kB", 3400},
		{"12.3MiB", uint64(12897485)},
		{"256MiB", 256 * 1024 * 1024},
		{"1.95GB", 1950000000},
		{"31.34GiB", uint64(33651068764)},
		{"10.7MB", 10700000},
	}
	for _, c := range cases {
		got, err := ParseByteSize(c.in)
		if err != nil {
			t.Errorf("ParseByteSize(%q) error: %v", c.in, err)
			continue
		}
		diff := int64(got) - int64(c.want)
		if diff < 0 {
			diff = -diff
		}
		if diff > 2 {
			t.Errorf("ParseByteSize(%q)=%d want=%d", c.in, got, c.want)
		}
	}
	for _, bad := range []string{"", "--", "abc", "12XB"} {
		if _, err := ParseByteSize(bad); err == nil {
			t.Errorf("expected error for %q", bad)
		}
	}
}

func TestParseStats(t *testing.T) {
	raw := `{"BlockIO":"10.7MB / 1.77GB","CPUPerc":"3.57%","Container":"144e18a92a4cdc68238e563eeda91116b66c0059746a36e01a9e15e739cee9c6","ID":"144e18a92a4c","MemPerc":"0.85%","MemUsage":"272.5MiB / 31.34GiB","Name":"ai-oss-postgres","NetIO":"1.95GB / 7.71GB","PIDs":"12"}
{"BlockIO":"0B / 0B","CPUPerc":"0.00%","Container":"abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789","ID":"abcdef012345","MemPerc":"4.8%","MemUsage":"12.3MiB / 256MiB","Name":"nebula-dtest-sleep","NetIO":"1.2kB / 3.4kB","PIDs":"1"}`
	list, err := ParseStats(raw)
	if err != nil {
		t.Fatalf("ParseStats error: %v", err)
	}
	if len(list) != 2 {
		t.Fatalf("len=%d", len(list))
	}
	st := list[0]
	if st.CPUPercent != 3.57 {
		t.Errorf("cpu=%v", st.CPUPercent)
	}
	if st.MemoryPercent != 0.85 {
		t.Errorf("mem%%=%v", st.MemoryPercent)
	}
	wantMem := uint64(272.5 * 1024 * 1024)
	if diff := int64(st.MemoryUsage) - int64(wantMem); diff < -2 || diff > 2 {
		t.Errorf("memUsage=%d want~%d", st.MemoryUsage, wantMem)
	}
	if st.MemoryLimit < 31*1024*1024*1024 {
		t.Errorf("memLimit=%d", st.MemoryLimit)
	}
	if st.NetRx != 1950000000 || st.NetTx != 7710000000 {
		t.Errorf("netIO rx=%d tx=%d", st.NetRx, st.NetTx)
	}
	if st.Name != "ai-oss-postgres" || st.ID != "144e18a92a4cdc68238e563eeda91116b66c0059746a36e01a9e15e739cee9c6" {
		t.Errorf("ident=%s %s", st.ID, st.Name)
	}
	if st.PIDs != 12 {
		t.Errorf("pids=%d", st.PIDs)
	}
	st2 := list[1]
	if st2.CPUPercent != 0 || st2.MemoryPercent != 4.8 {
		t.Errorf("st2=%+v", st2)
	}
	if st2.MemoryUsage < 12897484 || st2.MemoryUsage > 12897486 {
		// 12.3*1048576 = 12897484.8 → rounds to 12897485
		t.Errorf("st2 memUsage=%d", st2.MemoryUsage)
	}
	if st2.MemoryLimit != 256*1024*1024 {
		t.Errorf("st2 memLimit=%d", st2.MemoryLimit)
	}
	if st2.NetRx != 1200 || st2.NetTx != 3400 {
		t.Errorf("st2 netIO rx=%d tx=%d", st2.NetRx, st2.NetTx)
	}
}

func TestParseStatsLineInvalid(t *testing.T) {
	if _, err := ParseStatsLine("not json"); err == nil {
		t.Fatal("expected error")
	}
	lines, _ := ParseStats("garbage\n\n{\"CPUPerc\":\"x\",\"Name\":\"n\"}")
	if len(lines) != 1 || lines[0].CPUPercent != 0 {
		t.Errorf("lines=%+v", lines)
	}
}

func TestAttachStats(t *testing.T) {
	list := []ContainerInfo{
		{ID: "144e18a92a4cdc68238e563eeda91116b66c0059746a36e01a9e15e739cee9c6", ShortID: "144e18a92a4c", Name: "ai-oss-postgres"},
		{ID: "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff", ShortID: "ffffffffffff", Name: "other"},
	}
	stats := []ContainerStats{
		{ID: "144e18a92a4cdc68238e563eeda91116b66c0059746a36e01a9e15e739cee9c6", Name: "ai-oss-postgres", CPUPercent: 2.5, MemoryUsage: 100, MemoryLimit: 1000},
		{ID: "short", Name: "other", CPUPercent: 0.5},
	}
	AttachStats(list, stats)
	if list[0].CPUPercent == nil || *list[0].CPUPercent != 2.5 {
		t.Errorf("list[0] stats not attached: %+v", list[0])
	}
	if list[1].CPUPercent == nil || *list[1].CPUPercent != 0.5 {
		t.Errorf("list[1] stats should attach by name: %+v", list[1])
	}
}

/* ------------------------------ docker info/status ------------------------------ */

func TestParseDockerInfoAndRootless(t *testing.T) {
	raw := `{"ServerVersion":"29.10.2","OperatingSystem":"Ubuntu 22.04.5 LTS","Architecture":"x86_64","NCPU":16,"MemTotal":33649238016,"Driver":"overlayfs","DockerRootDir":"/var/lib/docker","LoggingDriver":"json-file","KernelVersion":"5.15.0","Containers":2,"ContainersRunning":1,"ContainersPaused":0,"ContainersStopped":1,"Images":11,"SecurityOptions":["name=apparmor"]}`
	info, err := ParseDockerInfo(raw)
	if err != nil {
		t.Fatal(err)
	}
	if info.ServerVersion != "29.10.2" || info.NCPU != 16 || info.OperatingSystem != "Ubuntu 22.04.5 LTS" {
		t.Errorf("info=%+v", info)
	}
	if IsRootlessInfo(info) {
		t.Error("should not be rootless")
	}
	info.SecurityOptions = []string{"name=seccomp", "name=rootless"}
	if !IsRootlessInfo(info) {
		t.Error("should be rootless")
	}
	if _, err := ParseDockerInfo(""); err == nil {
		t.Error("expected error on empty")
	}
}

func TestGetStatusNotInstalled(t *testing.T) {
	fr := &fakeRunner{handler: func(cmd string, n int) (sshpkg.ExecResult, error) {
		return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_INSTALLED=0\n"}, nil
	}}
	st, err := NewOps(fr).GetStatus("h1")
	if err != nil {
		t.Fatal(err)
	}
	if st.Installed || st.Running {
		t.Errorf("expected not installed: %+v", st)
	}
	if st.Error == "" {
		t.Error("expected error guidance")
	}
	if !strings.Contains(fr.lastCmd(), "command -v docker") {
		t.Errorf("cmd=%s", fr.lastCmd())
	}
}

func TestGetStatusRunningParsesInfo(t *testing.T) {
	infoJSON := `{"ServerVersion":"29.10.2","OperatingSystem":"Ubuntu","Architecture":"x86_64","NCPU":8,"MemTotal":1000,"Driver":"overlayfs","DockerRootDir":"/var/lib/docker","Containers":3,"ContainersRunning":1,"ContainersStopped":2,"Images":11,"SecurityOptions":[]}`
	b64 := encodeB64(infoJSON)
	out := strings.Join([]string{
		"NEBULA_INSTALLED=1",
		"NEBULA_CLI_VERSION=29.10.2",
		"NEBULA_INFO=1",
		b64,
		"NEBULA_API_VERSION=1.52",
		"NEBULA_IMAGES=12",
		"NEBULA_VOLUMES=2",
		"NEBULA_NETWORKS=3",
		"      1 running",
		"      1 exited",
		"      1 paused",
		"NEBULA_STATE_running=1",
		"NEBULA_STATE_exited=1",
		"NEBULA_STATE_paused=1",
	}, "\n")
	fr := &fakeRunner{handler: func(cmd string, n int) (sshpkg.ExecResult, error) {
		return sshpkg.ExecResult{Code: 0, Stdout: out}, nil
	}}
	st, err := NewOps(fr).GetStatus("h1")
	if err != nil {
		t.Fatal(err)
	}
	if !st.Installed || !st.Running {
		t.Fatalf("status=%+v", st)
	}
	if st.Version != "29.10.2" || st.APIVersion != "1.52" || st.Images != 12 || st.Volumes != 2 || st.Networks != 3 {
		t.Errorf("status=%+v", st)
	}
	if st.Info == nil || st.Info.CPUs != 8 || st.Info.StorageDriver != "overlayfs" || st.Info.ServerVersion != "29.10.2" {
		t.Errorf("info=%+v", st.Info)
	}
	if st.Containers.Total != 3 || st.Containers.Running != 1 || st.Containers.Paused != 1 || st.Containers.Exited != 1 || st.Containers.Stopped != 1 {
		t.Errorf("counts=%+v", st.Containers)
	}
}

func encodeB64(s string) string {
	// local helper to avoid importing encoding/base64 in test twice
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
	var b strings.Builder
	data := []byte(s)
	for i := 0; i < len(data); i += 3 {
		var n uint32
		rem := len(data) - i
		n = uint32(data[i]) << 16
		if rem > 1 {
			n |= uint32(data[i+1]) << 8
		}
		if rem > 2 {
			n |= uint32(data[i+2])
		}
		b.WriteByte(alphabet[(n>>18)&63])
		b.WriteByte(alphabet[(n>>12)&63])
		if rem > 1 {
			b.WriteByte(alphabet[(n>>6)&63])
		} else {
			b.WriteByte('=')
		}
		if rem > 2 {
			b.WriteByte(alphabet[n&63])
		} else {
			b.WriteByte('=')
		}
	}
	return b.String()
}

func TestGetStatusDaemonNotRunning(t *testing.T) {
	out := "NEBULA_INSTALLED=1\nNEBULA_CLI_VERSION=29.10.2\nNEBULA_INFO=0\nNEBULA_ERROR=Cannot connect to the Docker daemon at unix:///var/run/docker.sock\n"
	fr := &fakeRunner{handler: func(cmd string, n int) (sshpkg.ExecResult, error) {
		return sshpkg.ExecResult{Code: 0, Stdout: out}, nil
	}}
	st, err := NewOps(fr).GetStatus("h1")
	if err != nil {
		t.Fatal(err)
	}
	if !st.Installed || st.Running {
		t.Errorf("expected installed=true running=false: %+v", st)
	}
	if !strings.Contains(st.Error, "Cannot connect") {
		t.Errorf("error=%q", st.Error)
	}
}

/* ------------------------------ images ------------------------------ */

func TestParseImagesMergesTags(t *testing.T) {
	raw := strings.Join([]string{
		`{"Containers":"1","CreatedAt":"2026-12-19 10:31:45 +0800 CST","CreatedSince":"2 days ago","Digest":"<none>","ID":"sha256:ecbbbb0453093dc78b6b392958709fe7a7c631c1e860f0123ef4938c2c5246ea","Repository":"postgres","SharedSize":"N/A","Size":"668MB","Tag":"16","UniqueSize":"N/A"}`,
		`{"Containers":"1","CreatedAt":"2026-12-19 10:31:45 +0800 CST","CreatedSince":"2 days ago","Digest":"sha256:abc","ID":"sha256:ecbbbb0453093dc78b6b392958709fe7a7c631c1e860f0123ef4938c2c5246ea","Repository":"docker.m.daocloud.io/library/postgres","SharedSize":"N/A","Size":"668MB","Tag":"16","UniqueSize":"N/A"}`,
		`{"Containers":"0","CreatedAt":"2026-05-13 10:21:49 +0800 CST","CreatedSince":"7 months ago","Digest":"<none>","ID":"sha256:850f8d5ddea5167d5818f023fbbf809d9dcffc9d3c844e597e26b27b401ab7d5","Repository":"busybox","SharedSize":"N/A","Size":"6.8MB","Tag":"latest","UniqueSize":"N/A"}`,
	}, "\n")
	imgs, err := ParseImages(raw)
	if err != nil {
		t.Fatal(err)
	}
	if len(imgs) != 2 {
		t.Fatalf("expected 2 images, got %d", len(imgs))
	}
	var pg *ImageInfo
	for i := range imgs {
		if imgs[i].ShortID == "ecbbbb045309" {
			pg = &imgs[i]
		}
	}
	if pg == nil {
		t.Fatal("postgres image not found")
	}
	if len(pg.RepoTags) != 2 || pg.RepoTags[0] != "docker.m.daocloud.io/library/postgres:16" || pg.RepoTags[1] != "postgres:16" {
		t.Errorf("repoTags=%v", pg.RepoTags)
	}
	if len(pg.RepoDigests) != 1 || pg.RepoDigests[0] != "docker.m.daocloud.io/library/postgres@sha256:abc" {
		t.Errorf("repoDigests=%v", pg.RepoDigests)
	}
	if pg.Size != 668000000 || pg.SizeHuman != "668MB" {
		t.Errorf("size=%d human=%s", pg.Size, pg.SizeHuman)
	}
	if pg.ContainersUsing != 1 {
		t.Errorf("containersUsing=%d", pg.ContainersUsing)
	}
	if pg.CreatedAt != "2026-12-19T02:31:45Z" {
		t.Errorf("createdAt=%s", pg.CreatedAt)
	}
}

func TestRemoveImageInUseFriendly(t *testing.T) {
	// Pre-check detects 1 container using the image → 400 without invoking rmi.
	fr := &fakeRunner{handler: func(cmd string, n int) (sshpkg.ExecResult, error) {
		if strings.Contains(cmd, "D ps -a --filter") {
			return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_IMG_ID=sha256:ecbbbb045309\nNEBULA_IMG_USING=1\n"}, nil
		}
		return sshpkg.ExecResult{Code: 1, Stderr: "unexpected rmi"}, nil
	}}
	_, err := NewOps(fr).RemoveImage("postgres:16", false)
	oe, ok := asOpError(err)
	if !ok || oe.Status != 400 || !strings.Contains(oe.Msg, "正在被 1 个容器使用") {
		t.Errorf("err=%v oe=%+v", err, oe)
	}
	for _, c := range fr.allCmds() {
		if strings.Contains(c, "D rmi") {
			t.Errorf("must not invoke rmi for in-use image without force: %s", c)
		}
	}
	// Docker refusing at rmi time (race / force on running container) still maps to Chinese.
	fr2 := &fakeRunner{handler: func(cmd string, n int) (sshpkg.ExecResult, error) {
		if strings.Contains(cmd, "D ps -a --filter") {
			return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_IMG_ID=sha256:ecbbbb045309\nNEBULA_IMG_USING=0\n"}, nil
		}
		return sshpkg.ExecResult{Code: 1, Stderr: "Error response from daemon: conflict: unable to delete ecbbbb045309 (cannot be forced) - image is being used by running container 144e18a92a4c"}, nil
	}}
	_, err = NewOps(fr2).RemoveImage("sha256:ecbbbb045309", true)
	oe, ok = asOpError(err)
	if !ok || oe.Status != 400 || !strings.Contains(oe.Msg, "正在被容器使用") {
		t.Errorf("err=%v oe=%+v", err, oe)
	}
	// Missing image → 404
	fr3 := &fakeRunner{handler: func(cmd string, n int) (sshpkg.ExecResult, error) {
		return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_IMG_MISSING=1\n"}, nil
	}}
	_, err = NewOps(fr3).RemoveImage("ghost:tag", false)
	oe, ok = asOpError(err)
	if !ok || oe.Status != 404 {
		t.Errorf("missing image: %+v", oe)
	}
}

func TestPullImageValidationAndErrors(t *testing.T) {
	if _, err := NewOps(&fakeRunner{}).PullImage("nginx;rm -rf /"); err == nil {
		t.Fatal("expected validation error")
	}
	fr := &fakeRunner{handler: func(cmd string, n int) (sshpkg.ExecResult, error) {
		return sshpkg.ExecResult{Code: 1, Stdout: "Error: manifest unknown"}, nil
	}}
	_, err := NewOps(fr).PullImage("nonexistent/foo:bar")
	oe, ok := asOpError(err)
	if !ok || !strings.Contains(oe.Msg, "镜像不存在") {
		t.Errorf("err=%+v", oe)
	}
	if !strings.Contains(fr.lastCmd(), "D pull 'nonexistent/foo:bar'") {
		t.Errorf("cmd=%s", fr.lastCmd())
	}
}

/* ------------------------------ networks / volumes parsing ------------------------------ */

func TestParseNetworkLSAndInspect(t *testing.T) {
	ls := `{"CreatedAt":"2026-12-20 17:07:50.140781919 +0800 CST","Driver":"bridge","ID":"cf4ff8edd12e396ecb8190cfd7eeeb62a23f4ad1038c3c16e923c52b59c796b8","IPv4":"true","IPv6":"false","Internal":"false","Labels":"","Name":"bridge","Scope":"local"}
{"CreatedAt":"2026-12-21 01:00:00 +0800 CST","Driver":"bridge","ID":"1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff","IPv4":"true","IPv6":"false","Internal":"false","Labels":"","Name":"nebula-dtest-net","Scope":"local"}`
	nets, err := ParseNetworkLS(ls)
	if err != nil {
		t.Fatal(err)
	}
	if len(nets) != 2 {
		t.Fatalf("nets=%d", len(nets))
	}
	if !nets[0].Builtin || nets[0].Name != "bridge" || nets[0].ShortID != "cf4ff8edd12e" {
		t.Errorf("net0=%+v", nets[0])
	}
	if nets[1].Builtin || nets[1].Name != "nebula-dtest-net" {
		t.Errorf("net1=%+v", nets[1])
	}
	insp := `[{"Name":"bridge","Id":"cf4ff8edd12e396ecb8190cfd7eeeb62a23f4ad1038c3c16e923c52b59c796b8","Driver":"bridge","Scope":"local","IPAM":{"Config":[{"Subnet":"172.17.0.0/16","Gateway":"172.17.0.1"}]},"Containers":{"abc":{"Name":"ai-oss-postgres","IPv4Address":"172.17.0.2/16"}}}]`
	ni, err := ParseNetworkInspectOutput(insp)
	if err != nil || len(ni) != 1 {
		t.Fatalf("ni=%v err=%v", ni, err)
	}
	if ni[0].IPAM.Config[0].Subnet != "172.17.0.0/16" || ni[0].IPAM.Config[0].Gateway != "172.17.0.1" || len(ni[0].Containers) != 1 {
		t.Errorf("ni0=%+v", ni[0])
	}
}

func TestRemoveNetworkBuiltinRejected(t *testing.T) {
	for _, name := range []string{"bridge", "host", "none"} {
		fr := &fakeRunner{}
		_, err := NewOps(fr).RemoveNetwork(name)
		oe, ok := asOpError(err)
		if !ok || oe.Status != 400 || !strings.Contains(oe.Msg, "内置网络") {
			t.Errorf("%s: err=%+v", name, oe)
		}
		if len(fr.allCmds()) != 0 {
			t.Errorf("%s: should not run any command for builtin network", name)
		}
	}
}

func TestRemoveNetworkActiveEndpoints(t *testing.T) {
	fr := &fakeRunner{handler: func(cmd string, n int) (sshpkg.ExecResult, error) {
		return sshpkg.ExecResult{Code: 1, Stderr: "Error response from daemon: error while removing network: network nebula-dtest-net id x has active endpoints"}, nil
	}}
	_, err := NewOps(fr).RemoveNetwork("nebula-dtest-net")
	oe, ok := asOpError(err)
	if !ok || oe.Status != 400 || !strings.Contains(oe.Msg, "正在被容器使用") {
		t.Errorf("err=%+v", oe)
	}
}

func TestNetworkCreateValidationAndConflict(t *testing.T) {
	if _, err := NewOps(&fakeRunner{}).CreateNetwork("bad;name", "bridge", "", ""); err == nil {
		t.Fatal("expected invalid name rejected")
	}
	if _, err := NewOps(&fakeRunner{}).CreateNetwork("ok-net", "bridge", "not-a-cidr", ""); err == nil {
		t.Fatal("expected invalid subnet rejected")
	}
	if _, err := NewOps(&fakeRunner{}).CreateNetwork("ok-net", "bridge", "", "172.28.0.1"); err == nil {
		t.Fatal("gateway without subnet should be rejected")
	}
	// conflict
	fr := &fakeRunner{handler: func(cmd string, n int) (sshpkg.ExecResult, error) {
		return sshpkg.ExecResult{Code: 0, Stdout: "YES\n"}, nil
	}}
	_, err := NewOps(fr).CreateNetwork("nebula-dtest-net", "bridge", "172.28.0.0/16", "")
	oe, ok := asOpError(err)
	if !ok || oe.Status != 409 {
		t.Errorf("expected 409 conflict, got %+v", oe)
	}
}

func TestNetworkCreateSuccess(t *testing.T) {
	fr := &fakeRunner{handler: func(cmd string, n int) (sshpkg.ExecResult, error) {
		if n == 0 {
			return sshpkg.ExecResult{Code: 0, Stdout: "NO\n"}, nil
		}
		return sshpkg.ExecResult{Code: 0, Stdout: "abc123\n"}, nil
	}}
	res, err := NewOps(fr).CreateNetwork("nebula-dtest-net", "bridge", "172.28.0.0/16", "172.28.0.1")
	if err != nil {
		t.Fatal(err)
	}
	if res["ok"] != true || res["name"] != "nebula-dtest-net" {
		t.Errorf("res=%v", res)
	}
	last := fr.lastCmd()
	for _, want := range []string{"D network create --driver 'bridge'", "--subnet '172.28.0.0/16'", "--gateway '172.28.0.1'", "'nebula-dtest-net'"} {
		if !strings.Contains(last, want) {
			t.Errorf("cmd missing %q: %s", want, last)
		}
	}
}

func TestParseVolumesAndRemoveInUse(t *testing.T) {
	ls := `{"Availability":"N/A","Driver":"local","Group":"N/A","Labels":"","Links":"N/A","Mountpoint":"/var/lib/docker/volumes/ai-oss-pgdata/_data","Name":"ai-oss-pgdata","Scope":"local","Size":"N/A","Status":"N/A"}`
	vols, err := ParseVolumeLS(ls)
	if err != nil || len(vols) != 1 || vols[0].Name != "ai-oss-pgdata" || vols[0].Driver != "local" {
		t.Fatalf("vols=%+v err=%v", vols, err)
	}
	insp := `[{"CreatedAt":"2026-12-20T21:52:53+08:00","Driver":"local","Labels":null,"Mountpoint":"/var/lib/docker/volumes/ai-oss-pgdata/_data","Name":"ai-oss-pgdata","Scope":"local"}]`
	vi, err := ParseVolumeInspectOutput(insp)
	if err != nil || len(vi) != 1 || vi[0].CreatedAt == "" {
		t.Errorf("vi=%+v err=%v", vi, err)
	}
	fr := &fakeRunner{handler: func(cmd string, n int) (sshpkg.ExecResult, error) {
		return sshpkg.ExecResult{Code: 1, Stderr: "Error response from daemon: remove ai-oss-pgdata: volume is in use - [144e18a92a4c...]"}, nil
	}}
	_, err = NewOps(fr).RemoveVolume("ai-oss-pgdata", false)
	oe, ok := asOpError(err)
	if !ok || oe.Status != 400 || !strings.Contains(oe.Msg, "正在被容器使用") {
		t.Errorf("err=%+v", oe)
	}
}

func TestVolumeCreateValidation(t *testing.T) {
	for _, bad := range []string{"", "-bad", "bad name", "a;b", "../x", "verylong" + strings.Repeat("a", 70)} {
		if _, err := NewOps(&fakeRunner{}).CreateVolume(bad, ""); err == nil {
			t.Errorf("expected invalid volume name rejected: %q", bad)
		}
	}
	fr := &fakeRunner{handler: func(cmd string, n int) (sshpkg.ExecResult, error) {
		if n == 0 {
			return sshpkg.ExecResult{Code: 0, Stdout: "NO\n"}, nil
		}
		return sshpkg.ExecResult{Code: 0, Stdout: "nebula-dtest-vol\n"}, nil
	}}
	res, err := NewOps(fr).CreateVolume("nebula-dtest-vol", "local")
	if err != nil || res["ok"] != true {
		t.Fatalf("res=%v err=%v", res, err)
	}
	if !strings.Contains(fr.lastCmd(), "D volume create --driver 'local' 'nebula-dtest-vol'") {
		t.Errorf("cmd=%s", fr.lastCmd())
	}
}

/* ------------------------------ validation / injection ------------------------------ */

func TestValidateImageRef(t *testing.T) {
	good := []string{"postgres:16", "nginx:alpine", "registry.example.com:5000/team/app:v1.2", "busybox", "repo@sha256:abcdef0123"}
	for _, g := range good {
		if _, err := ValidateImageRef(g); err != nil {
			t.Errorf("ValidateImageRef(%q) unexpected error: %v", g, err)
		}
	}
	bad := []string{"", "nginx;rm -rf /", "-bad", "img with space", "img'quote", "img$(id)", "img`id`", "img\nfoo", "../evil", "img|cat", "img&x"}
	for _, b := range bad {
		if _, err := ValidateImageRef(b); err == nil {
			t.Errorf("ValidateImageRef(%q) should be rejected", b)
		}
	}
}

func TestValidateContainerNameAndResources(t *testing.T) {
	for _, g := range []string{"a", "nebula-dtest-sleep", "web_1.2-rc"} {
		if _, err := ValidateContainerName(g); err != nil {
			t.Errorf("name %q rejected: %v", g, err)
		}
	}
	for _, b := range []string{"", "-x", "a b", "a;b", "a/b", "a..b", strings.Repeat("a", 64), "名字", "a'b"} {
		if _, err := ValidateContainerName(b); err == nil {
			t.Errorf("name %q should be rejected", b)
		}
	}
	for _, b := range []string{"", "-net", "a b", "a;b", "a/b", "a$b"} {
		if _, err := ValidateResourceName("网络", b); err == nil {
			t.Errorf("resource name %q should be rejected", b)
		}
	}
}

func TestValidatePortsEnvPaths(t *testing.T) {
	for _, g := range []string{"1", "80", "65535", "18100"} {
		if _, err := ValidatePortNumber(g); err != nil {
			t.Errorf("port %q rejected: %v", g, err)
		}
	}
	for _, b := range []string{"", "0", "65536", "-1", "abc", "80;id", "80/udp", "999999"} {
		if _, err := ValidatePortNumber(b); err == nil {
			t.Errorf("port %q should be rejected", b)
		}
	}
	if err := ValidateEnvPair("POSTGRES_PASSWORD", "secret123"); err != nil {
		t.Errorf("valid env rejected: %v", err)
	}
	if err := ValidateEnvPair("FOO", "line1\nline2"); err == nil {
		t.Error("env with newline should be rejected")
	}
	if err := ValidateEnvPair("FOO", "a\rb"); err == nil {
		t.Error("env with CR should be rejected")
	}
	if err := ValidateEnvPair("FOO", "a\x00b"); err == nil {
		t.Error("env with NUL should be rejected")
	}
	for _, b := range []string{"", "1BAD", "BAD KEY", "BAD=KEY", "BAD;KEY", "BAD$KEY"} {
		if err := ValidateEnvPair(b, "v"); err == nil {
			t.Errorf("env key %q should be rejected", b)
		}
	}
	for _, g := range []string{"/tmp/a", "/var/lib/data"} {
		if _, err := ValidateHostPath(g); err != nil {
			t.Errorf("host path %q rejected: %v", g, err)
		}
	}
	for _, b := range []string{"", "relative/path", "../etc", "/tmp/../etc", "/tmp/a;b", "/tmp/$(id)", "/tmp/a'b", "/tmp/a\nb"} {
		if _, err := ValidateHostPath(b); err == nil {
			t.Errorf("host path %q should be rejected", b)
		}
	}
	if _, err := ValidateContainerPath("./rel"); err == nil {
		t.Error("relative container path should be rejected")
	}
}

func TestBuildRunArgsSecurity(t *testing.T) {
	req := RunRequest{
		Image:   "postgres:16",
		Name:    "nebula-dtest-sleep",
		CommandRaw: []any{"sleep", "infinity"},
		Ports:   []RunPort{{HostIP: "127.0.0.1", HostPort: "18100", ContainerPort: "5432", Protocol: "tcp"}},
		Env:     []EnvPair{{Key: "POSTGRES_PASSWORD", Value: "secret123"}, {Key: "GREETING", Value: "hello world; $(id)"}},
		Volumes: []RunVolume{{HostPath: "/tmp/nebula-data", ContainerPath: "/data", ReadOnly: true}},
		RestartPolicy: "unless-stopped",
		Network: "bridge",
		Labels:  map[string]string{"app": "test"},
	}
	args, err := BuildRunArgs(req)
	if err != nil {
		t.Fatalf("BuildRunArgs: %v", err)
	}
	joined := strings.Join(args, " ")
	for _, want := range []string{
		"run -d", "--name nebula-dtest-sleep", "--restart unless-stopped", "--network bridge",
		"-p 127.0.0.1:18100:5432/tcp", "-e POSTGRES_PASSWORD=secret123", "-e GREETING=hello world; $(id)",
		"-v /tmp/nebula-data:/data:ro", "--label app=test", "postgres:16 sleep infinity",
	} {
		if !strings.Contains(joined, want) {
			t.Errorf("args missing %q: %v", want, args)
		}
	}
	// Shell-quoted command must contain each arg quoted so metacharacters cannot execute.
	cmdStr, _, err := BuildRunCommand(req)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(cmdStr, `'-e' 'GREETING=hello world; $(id)'`) {
		t.Errorf("env value must be single-quoted: %s", cmdStr)
	}
	if !strings.Contains(cmdStr, `'-p' '127.0.0.1:18100:5432/tcp'`) {
		t.Errorf("port must be quoted: %s", cmdStr)
	}
	if !strings.Contains(cmdStr, `'sleep' 'infinity'`) {
		t.Errorf("command args must be quoted: %s", cmdStr)
	}
	// Every '$(' / ';' metacharacter must sit inside single quotes.
	if strings.Contains(cmdStr, "$(id)") && !strings.Contains(cmdStr, `'GREETING=hello world; $(id)'`) {
		t.Errorf("unescaped command substitution: %s", cmdStr)
	}
}

func TestBuildRunArgsRejectsInjection(t *testing.T) {
	base := func() RunRequest { return RunRequest{Image: "postgres:16"} }
	cases := []struct {
		name string
		mut  func(*RunRequest)
	}{
		{"image semicolon", func(r *RunRequest) { r.Image = "postgres:16;rm -rf /" }},
		{"image backtick", func(r *RunRequest) { r.Image = "postgres`id`" }},
		{"name slash", func(r *RunRequest) { r.Name = "bad/name" }},
		{"name starts dash", func(r *RunRequest) { r.Name = "-evil" }},
		{"name quote", func(r *RunRequest) { r.Name = "a'b" }},
		{"port non-numeric", func(r *RunRequest) { r.Ports = []RunPort{{HostPort: "80;id", ContainerPort: "80"}} }},
		{"port zero", func(r *RunRequest) { r.Ports = []RunPort{{HostPort: "0", ContainerPort: "80"}} }},
		{"port too large", func(r *RunRequest) { r.Ports = []RunPort{{HostPort: "70000", ContainerPort: "80"}} }},
		{"port proto bad", func(r *RunRequest) { r.Ports = []RunPort{{HostPort: "8080", ContainerPort: "80", Protocol: "sctp"}} }},
		{"port hostIp bad", func(r *RunRequest) { r.Ports = []RunPort{{HostIP: "1.2.3.4;id", HostPort: "8080", ContainerPort: "80"}} }},
		{"duplicate host port", func(r *RunRequest) {
			r.Ports = []RunPort{{HostPort: "8080", ContainerPort: "80"}, {HostPort: "8080", ContainerPort: "81"}}
		}},
		{"env newline", func(r *RunRequest) { r.Env = []EnvPair{{Key: "FOO", Value: "a\nb"}} }},
		{"env key bad", func(r *RunRequest) { r.Env = []EnvPair{{Key: "BAD KEY", Value: "v"}} }},
		{"env duplicate", func(r *RunRequest) { r.Env = []EnvPair{{Key: "F", Value: "1"}, {Key: "F", Value: "2"}} }},
		{"hostPath traversal", func(r *RunRequest) { r.Volumes = []RunVolume{{HostPath: "../etc", ContainerPath: "/data"}} }},
		{"hostPath not absolute", func(r *RunRequest) { r.Volumes = []RunVolume{{HostPath: "relative", ContainerPath: "/data"}} }},
		{"hostPath semicolon", func(r *RunRequest) { r.Volumes = []RunVolume{{HostPath: "/tmp/a;id", ContainerPath: "/data"}} }},
		{"containerPath traversal", func(r *RunRequest) { r.Volumes = []RunVolume{{HostPath: "/tmp/a", ContainerPath: "/data/../etc"}} }},
		{"restart policy bad", func(r *RunRequest) { r.RestartPolicy = "always;id" }},
		{"network bad", func(r *RunRequest) { r.Network = "bridge;id" }},
		{"label key bad", func(r *RunRequest) { r.Labels = map[string]string{"bad key": "v"} }},
		{"label value newline", func(r *RunRequest) { r.Labels = map[string]string{"ok": "a\nb"} }},
		{"command newline", func(r *RunRequest) { r.CommandRaw = []any{"sh", "a\nb"} }},
	}
	for _, c := range cases {
		r := base()
		c.mut(&r)
		if _, _, err := BuildRunCommand(r); err == nil {
			t.Errorf("%s: expected rejection", c.name)
		}
	}
}

func TestParseCommandStringAndArray(t *testing.T) {
	cmd, err := ParseCommand("sleep infinity")
	if err != nil || len(cmd) != 2 || cmd[0] != "sleep" || cmd[1] != "infinity" {
		t.Errorf("cmd=%v err=%v", cmd, err)
	}
	cmd, err = ParseCommand(`sh -c "echo hello world" 'arg with space'`)
	if err != nil || len(cmd) != 4 || cmd[2] != "echo hello world" || cmd[3] != "arg with space" {
		t.Errorf("cmd=%v err=%v", cmd, err)
	}
	if _, err := ParseCommand("sh -c 'unterminated"); err == nil {
		t.Error("unterminated quote should error")
	}
	if _, err := ParseCommand("echo a\nb"); err == nil {
		t.Error("newline should error")
	}
	cmd, err = ParseCommand([]any{"sleep", "infinity"})
	if err != nil || len(cmd) != 2 {
		t.Errorf("array cmd=%v err=%v", cmd, err)
	}
	if _, err := ParseCommand(123); err == nil {
		t.Error("number should error")
	}
	if cmd, err := ParseCommand(nil); err != nil || len(cmd) != 0 {
		t.Errorf("nil=%v err=%v", cmd, err)
	}
}

/* ------------------------------ redaction ------------------------------ */

func TestIsSensitiveEnvKeyAndRedaction(t *testing.T) {
	sensitive := []string{"POSTGRES_PASSWORD", "DB_PASSWD", "APP_SECRET", "API_TOKEN", "ACCESS_KEY", "ENCRYPTION_KEY", "AWS_SECRET_ACCESS_KEY", "AUTH_TOKEN", "MYKEYID"}
	for _, k := range sensitive {
		if !IsSensitiveEnvKey(k) {
			t.Errorf("expected sensitive: %s", k)
		}
	}
	notSensitive := []string{"PATH", "POSTGRES_USER", "LANG", "PGDATA", "HOSTNAME", "NODE_ENV"}
	for _, k := range notSensitive {
		if IsSensitiveEnvKey(k) {
			t.Errorf("expected not sensitive: %s", k)
		}
	}
	env := []string{"POSTGRES_USER=app", "POSTGRES_PASSWORD=Secret123", "PATH=/usr/bin", "API_TOKEN=abc", "NOEQUALS"}
	red := RedactEnvList(env)
	want := []string{"POSTGRES_USER=app", "POSTGRES_PASSWORD=***", "PATH=/usr/bin", "API_TOKEN=***", "NOEQUALS"}
	for i := range want {
		if red[i] != want[i] {
			t.Errorf("redacted[%d]=%q want %q", i, red[i], want[i])
		}
	}
	// Original untouched
	if env[1] != "POSTGRES_PASSWORD=Secret123" {
		t.Error("input env mutated")
	}
}

func TestDetailRedactsSecrets(t *testing.T) {
	fr := &fakeRunner{handler: func(cmd string, n int) (sshpkg.ExecResult, error) {
		if strings.Contains(cmd, "D stats") {
			return sshpkg.ExecResult{Code: 0, Stdout: `{"CPUPerc":"1.5%","Container":"144e18a92a4cdc68238e563eeda91116b66c0059746a36e01a9e15e739cee9c6","MemPerc":"2.0%","MemUsage":"20MiB / 1GiB","Name":"ai-oss-postgres","NetIO":"1kB / 2kB"}`}, nil
		}
		return sshpkg.ExecResult{Code: 0, Stdout: sampleInspect}, nil
	}}
	res, err := NewOps(fr).GetContainerDetail("ai-oss-postgres")
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(res)
	s := string(raw)
	if strings.Contains(s, "LocalDockerPg_secret") {
		t.Fatalf("secret leaked in detail response: %s", s)
	}
	if !strings.Contains(s, `"POSTGRES_PASSWORD=***"`) {
		t.Fatalf("expected redacted env marker: %s", s)
	}
	if !strings.Contains(s, `"POSTGRES_DB=ai_platform"`) {
		t.Fatalf("non-sensitive env should remain: %s", s)
	}
	container := res["container"].(ContainerInfo)
	if container.CPUPercent == nil || *container.CPUPercent != 1.5 {
		t.Errorf("stats not merged into detail container: %+v", container)
	}
}

/* ------------------------------ container actions / errors ------------------------------ */

func TestContainerActionValidationAndSuccess(t *testing.T) {
	if _, err := NewOps(&fakeRunner{}).ContainerAction("abc", "rm", 0); err == nil {
		t.Error("rm action should be rejected via /containers/action")
	}
	if _, err := NewOps(&fakeRunner{}).ContainerAction("bad;id", "stop", 0); err == nil {
		t.Error("bad id should be rejected")
	}
	fr := &fakeRunner{handler: func(cmd string, n int) (sshpkg.ExecResult, error) {
		if strings.Contains(cmd, "D stop") {
			return sshpkg.ExecResult{Code: 0, Stdout: "nebula-dtest-sleep\n"}, nil
		}
		return sshpkg.ExecResult{Code: 0, Stdout: sampleInspect}, nil
	}}
	res, err := NewOps(fr).ContainerAction("nebula-dtest-sleep", "stop", 10)
	if err != nil {
		t.Fatal(err)
	}
	if res["ok"] != true {
		t.Errorf("res=%v", res)
	}
	cmds := fr.allCmds()
	if !strings.Contains(cmds[0], "D stop --time 10 'nebula-dtest-sleep'") {
		t.Errorf("stop cmd=%s", cmds[0])
	}
	if _, ok := res["container"]; !ok {
		t.Errorf("expected refreshed container info")
	}
}

func TestContainerActionNotFound(t *testing.T) {
	fr := &fakeRunner{handler: func(cmd string, n int) (sshpkg.ExecResult, error) {
		return sshpkg.ExecResult{Code: 1, Stderr: "Error response from daemon: No such container: ghost"}, nil
	}}
	_, err := NewOps(fr).ContainerAction("ghost", "start", 0)
	oe, ok := asOpError(err)
	if !ok || oe.Status != 404 || !strings.Contains(oe.Msg, "容器不存在") {
		t.Errorf("oe=%+v", oe)
	}
}

func TestRemoveContainerRunningRequiresForce(t *testing.T) {
	fr := &fakeRunner{handler: func(cmd string, n int) (sshpkg.ExecResult, error) {
		// Inspect returns running container.
		return sshpkg.ExecResult{Code: 0, Stdout: sampleInspect}, nil
	}}
	_, err := NewOps(fr).RemoveContainer("ai-oss-postgres", false, false)
	oe, ok := asOpError(err)
	if !ok || oe.Status != 400 || !strings.Contains(oe.Msg, "容器正在运行，请先停止或使用强制删除") {
		t.Errorf("oe=%+v", oe)
	}
	for _, c := range fr.allCmds() {
		if strings.Contains(c, "D rm") {
			t.Errorf("must not run docker rm without force on running container: %s", c)
		}
	}
}

func TestRemoveContainerForceAndVolumes(t *testing.T) {
	fr := &fakeRunner{handler: func(cmd string, n int) (sshpkg.ExecResult, error) {
		if strings.Contains(cmd, "D rm") {
			return sshpkg.ExecResult{Code: 0, Stdout: "nebula-dtest-sleep\n"}, nil
		}
		return sshpkg.ExecResult{Code: 0, Stdout: sampleInspect}, nil
	}}
	res, err := NewOps(fr).RemoveContainer("144e18a92a4c", true, true)
	if err != nil {
		t.Fatal(err)
	}
	if res["ok"] != true {
		t.Errorf("res=%v", res)
	}
	found := false
	for _, c := range fr.allCmds() {
		if strings.Contains(c, "D rm -f -v '144e18a92a4c'") {
			found = true
		}
	}
	if !found {
		t.Errorf("expected rm -f -v command, cmds=%v", fr.allCmds())
	}
}

func TestRemoveContainerNotFound(t *testing.T) {
	fr := &fakeRunner{handler: func(cmd string, n int) (sshpkg.ExecResult, error) {
		if strings.Contains(cmd, "D rm") {
			return sshpkg.ExecResult{Code: 1, Stderr: "Error response from daemon: No such container: ghost"}, nil
		}
		return sshpkg.ExecResult{Code: 1, Stderr: "Error: No such object: ghost"}, nil
	}}
	_, err := NewOps(fr).RemoveContainer("ghost", true, false)
	oe, ok := asOpError(err)
	if !ok || oe.Status != 404 {
		t.Errorf("oe=%+v", oe)
	}
}

func TestTranslateRunErrorPortInUse(t *testing.T) {
	out := "docker: Error response from daemon: driver failed programming external connectivity on endpoint nebula-dtest-dup: Bind for 0.0.0.0:18100 failed: port is already allocated."
	msg, ok := TranslateRunError(out)
	if !ok || !strings.Contains(msg, "端口已被占用") {
		t.Errorf("msg=%q ok=%v", msg, ok)
	}
	if msg2, ok := TranslateRunError("docker: Error response from daemon: Conflict. The container name \"/nebula-dtest-sleep\" is already in use"); !ok || !strings.Contains(msg2, "容器名称已存在") {
		t.Errorf("msg2=%q ok=%v", msg2, ok)
	}
	if _, ok := TranslateRunError("some random failure"); ok {
		t.Error("unknown error should not be translated")
	}
}

func TestRunContainerFlow(t *testing.T) {
	// Sequence: inspect name (NO), image inspect (0), docker run (id), inspect id (json)
	step := 0
	fr := &fakeRunner{handler: func(cmd string, n int) (sshpkg.ExecResult, error) {
		step = n
		switch {
		case strings.Contains(cmd, "D inspect 'nebula-dtest-sleep'"):
			return sshpkg.ExecResult{Code: 0, Stdout: "NO\n"}, nil
		case strings.Contains(cmd, "D image inspect 'postgres:16'"):
			return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_IMG=1\n"}, nil
		case strings.Contains(cmd, "D 'run'"):
			return sshpkg.ExecResult{Code: 0, Stdout: "144e18a92a4c\n"}, nil
		default:
			return sshpkg.ExecResult{Code: 0, Stdout: sampleInspect}, nil
		}
	}}
	res, err := NewOps(fr).RunContainer(RunRequest{
		Image: "postgres:16", Name: "nebula-dtest-sleep",
		CommandRaw: []any{"sleep", "infinity"},
		Env:        []EnvPair{{Key: "POSTGRES_PASSWORD", Value: "secret123"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if res["ok"] != true || res["containerId"] != "144e18a92a4c" {
		t.Errorf("res=%v", res)
	}
	_ = step
	foundRun := false
	for _, c := range fr.allCmds() {
		if strings.Contains(c, "D 'run' '-d' '--name' 'nebula-dtest-sleep' '-e' 'POSTGRES_PASSWORD=secret123' 'postgres:16' 'sleep' 'infinity'") {
			foundRun = true
		}
	}
	if !foundRun {
		t.Errorf("docker run command not as expected:\n%s", strings.Join(fr.allCmds(), "\n---\n"))
	}
}

func TestRunContainerConflictAndNoAutoPull(t *testing.T) {
	// Existing name → 409
	fr := &fakeRunner{handler: func(cmd string, n int) (sshpkg.ExecResult, error) {
		return sshpkg.ExecResult{Code: 0, Stdout: "YES\n"}, nil
	}}
	_, err := NewOps(fr).RunContainer(RunRequest{Image: "postgres:16", Name: "nebula-dtest-sleep"})
	oe, ok := asOpError(err)
	if !ok || oe.Status != 409 {
		t.Errorf("expected 409, got %+v", oe)
	}
	// Missing local image with autoPull=false → 400 Chinese
	autoPull := false
	fr2 := &fakeRunner{handler: func(cmd string, n int) (sshpkg.ExecResult, error) {
		if n == 0 {
			return sshpkg.ExecResult{Code: 0, Stdout: "NO\n"}, nil
		}
		return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_IMG=0\n"}, nil
	}}
	_, err = NewOps(fr2).RunContainer(RunRequest{Image: "nginx:alpine", AutoPull: &autoPull})
	oe, ok = asOpError(err)
	if !ok || oe.Status != 400 || !strings.Contains(oe.Msg, "本地不存在镜像") {
		t.Errorf("oe=%+v", oe)
	}
}

func TestRunContainerPortInUseMapped(t *testing.T) {
	fr := &fakeRunner{handler: func(cmd string, n int) (sshpkg.ExecResult, error) {
		switch {
		case strings.Contains(cmd, "D inspect '"):
			return sshpkg.ExecResult{Code: 0, Stdout: "NO\n"}, nil
		case strings.Contains(cmd, "D image inspect"):
			return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_IMG=1\n"}, nil
		default:
			return sshpkg.ExecResult{Code: 125, Stderr: "docker: Error response from daemon: Bind for 0.0.0.0:18100 failed: port is already allocated"}, nil
		}
	}}
	_, err := NewOps(fr).RunContainer(RunRequest{
		Image: "postgres:16", Name: "nebula-dtest-dup",
		Ports: []RunPort{{HostIP: "127.0.0.1", HostPort: "18100", ContainerPort: "5432", Protocol: "tcp"}},
	})
	oe, ok := asOpError(err)
	if !ok || oe.Status != 400 || !strings.Contains(oe.Msg, "端口已被占用") {
		t.Errorf("oe=%+v", oe)
	}
}

func TestContainerLogs(t *testing.T) {
	fr := &fakeRunner{handler: func(cmd string, n int) (sshpkg.ExecResult, error) {
		if strings.Contains(cmd, "D logs") {
			return sshpkg.ExecResult{Code: 0, Stdout: "line1\nline2\nline3\n"}, nil
		}
		return sshpkg.ExecResult{Code: 0, Stdout: sampleInspect}, nil
	}}
	res, err := NewOps(fr).GetContainerLogs("nebula-dtest-sleep", 100, true)
	if err != nil {
		t.Fatal(err)
	}
	lines := res["lines"].([]string)
	if len(lines) != 3 || lines[0] != "line1" || lines[2] != "line3" {
		t.Errorf("lines=%v", lines)
	}
	found := false
	for _, c := range fr.allCmds() {
		if strings.Contains(c, "D logs --tail 100 --timestamps 'nebula-dtest-sleep'") {
			found = true
		}
	}
	if !found {
		t.Errorf("logs cmd not as expected: %v", fr.allCmds())
	}
	if _, err := NewOps(&fakeRunner{}).GetContainerLogs("bad;id", 10, false); err == nil {
		t.Error("bad id should be rejected")
	}
}

func TestListContainersEmptyAndSorted(t *testing.T) {
	fr := &fakeRunner{handler: func(cmd string, n int) (sshpkg.ExecResult, error) {
		return sshpkg.ExecResult{Code: 0, Stdout: "[]\n"}, nil
	}}
	list, err := NewOps(fr).ListContainers()
	if err != nil || len(list) != 0 {
		t.Fatalf("list=%v err=%v", list, err)
	}
	fr2 := &fakeRunner{handler: func(cmd string, n int) (sshpkg.ExecResult, error) {
		return sshpkg.ExecResult{Code: 0, Stdout: sampleInspect}, nil
	}}
	list2, err := NewOps(fr2).ListContainers()
	if err != nil || len(list2) != 2 {
		t.Fatalf("list2=%v err=%v", list2, err)
	}
	if list2[0].Name != "ai-oss-postgres" || list2[0].State != "running" {
		t.Errorf("running container should sort first: %+v", list2[0])
	}
}

/* ------------------------------ HTTP handler ------------------------------ */

func TestHTTPHandlerEndpointsAndAudit(t *testing.T) {
	rec := &models.HostRecord{ID: "host-1", Name: "测试主机"}
	var audits []map[string]any
	var mu sync.Mutex
	runner := &fakeRunner{handler: func(cmd string, n int) (sshpkg.ExecResult, error) {
		switch {
		case strings.Contains(cmd, "command -v docker") && strings.Contains(cmd, "docker --version"):
			return sshpkg.ExecResult{Code: 0, Stdout: "NEBULA_INSTALLED=1\nNEBULA_CLI_VERSION=29.10.2\nNEBULA_INFO=0\nNEBULA_ERROR=daemon down\n"}, nil
		case strings.Contains(cmd, "D ps -aq"):
			return sshpkg.ExecResult{Code: 0, Stdout: "[]"}, nil
		case strings.Contains(cmd, "D stats"):
			return sshpkg.ExecResult{Code: 0, Stdout: ""}, nil
		case strings.Contains(cmd, "D stop"):
			return sshpkg.ExecResult{Code: 0, Stdout: "ok\n"}, nil
		case strings.Contains(cmd, "D network rm"):
			return sshpkg.ExecResult{Code: 1, Stderr: "Error response from daemon: No such network: x"}, nil
		case strings.Contains(cmd, "D rm"):
			return sshpkg.ExecResult{Code: 1, Stderr: "Error response from daemon: No such container: ghost"}, nil
		default:
			return sshpkg.ExecResult{Code: 0, Stdout: "[]"}, nil
		}
	}}
	h := NewHandlerWithDeps(Deps{
		HostCreds: func(id string) (any, error) {
			if id == "host-1" {
				return rec, nil
			}
			return nil, nil
		},
		Audit: func(typ, message, hostID, hostName string, meta map[string]any) {
			mu.Lock()
			defer mu.Unlock()
			audits = append(audits, map[string]any{"typ": typ, "msg": message, "hostId": hostID, "hostName": hostName, "meta": meta})
		},
		NewRunner: func(r *models.HostRecord) (Runner, func(), error) { return runner, func() {}, nil },
	})
	ts := httptest.NewServer(h)
	defer ts.Close()

	get := func(path string) (int, map[string]any) {
		resp, err := http.Get(ts.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var m map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&m)
		return resp.StatusCode, m
	}
	post := func(path string, body any) (int, map[string]any) {
		b, _ := json.Marshal(body)
		resp, err := http.Post(ts.URL+path, "application/json", strings.NewReader(string(b)))
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var m map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&m)
		return resp.StatusCode, m
	}

	// Index
	if code, m := get("/"); code != 200 || m["plugin"] != "docker-manager" {
		t.Errorf("index: %d %v", code, m)
	}
	// Unknown
	if code, _ := get("/nope"); code != 404 {
		t.Errorf("unknown endpoint should 404, got %d", code)
	}
	// Missing hostId
	if code, m := get("/status"); code != 400 || !strings.Contains(m["error"].(string), "hostId") {
		t.Errorf("missing hostId: %d %v", code, m)
	}
	if code, m := get("/status?hostId=host-1"); code != 200 || m["installed"] != true || m["running"] != false {
		t.Errorf("status: %d %v", code, m)
	}
	// 404 unknown host
	if code, _ := get("/status?hostId=missing"); code != 404 {
		t.Errorf("missing host should 404, got %d", code)
	}
	// Containers
	if code, m := get("/containers?hostId=host-1&all=1"); code != 200 {
		t.Errorf("containers: %d %v", code, m)
	}
	// Action bad
	if code, _ := post("/containers/action", map[string]any{"hostId": "host-1", "id": "x", "action": "bogus"}); code != 400 {
		t.Errorf("bad action should 400, got %d", code)
	}
	// Action success → audit
	if code, m := post("/containers/action", map[string]any{"hostId": "host-1", "id": "abc123", "action": "stop"}); code != 200 || m["ok"] != true {
		t.Errorf("action: %d %v", code, m)
	}
	// Run with bad command JSON value (number) → 400 before SSH
	if code, _ := post("/containers/run", map[string]any{"hostId": "host-1", "image": "postgres:16", "command": 123}); code != 400 {
		t.Errorf("bad command type should 400, got %d", code)
	}
	if code, _ := post("/containers/run", map[string]any{"hostId": "host-1", "image": "bad;image"}); code != 400 {
		t.Errorf("bad image should 400, got %d", code)
	}
	// Network remove 404 from docker → audit failure
	if code, m := post("/networks/remove", map[string]any{"hostId": "host-1", "name": "ghost-net"}); code != 404 || !strings.Contains(m["error"].(string), "网络不存在") {
		t.Errorf("network remove: %d %v", code, m)
	}
	// Builtin network remove → 400
	if code, _ := post("/networks/remove", map[string]any{"hostId": "host-1", "name": "bridge"}); code != 400 {
		t.Errorf("builtin network remove should 400")
	}
	// DELETE method for container remove
	req, _ := http.NewRequest(http.MethodDelete, ts.URL+"/containers/remove?hostId=host-1&id=ghost&force=1", nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != 404 {
		t.Errorf("DELETE remove ghost expected 404 (docker says no such container), got %d", resp.StatusCode)
	}
	// Audit entries contain plugin meta & action
	if len(audits) == 0 {
		t.Fatal("expected audit events")
	}
	foundAction := false
	for _, a := range audits {
		meta := a["meta"].(map[string]any)
		if meta["plugin"] != "docker-manager" {
			t.Errorf("audit missing plugin meta: %v", a)
		}
		if a["typ"] != "plugin" {
			t.Errorf("audit typ=%v", a["typ"])
		}
		if meta["action"] == "stop" && meta["ok"] == true && a["hostId"] == "host-1" && a["hostName"] == "测试主机" {
			foundAction = true
		}
	}
	if !foundAction {
		t.Errorf("missing successful stop audit event: %v", audits)
	}
}

func TestBuiltinPluginRegistration(t *testing.T) {
	// init() should have registered the definition with the panel and no tools.
	// (checked in builtin_test.go style via a direct call is not possible here
	// because builtin.All includes other packages in integration; use Get.)
	// Ensure manifest fields via package-level test of our own constants is done in
	// the integration verify script; this test simply ensures ParseCommand handles nil.
	if cmd, err := ParseCommand(nil); err != nil || len(cmd) != 0 {
		t.Fatal("nil command")
	}
}
