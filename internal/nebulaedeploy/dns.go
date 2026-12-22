package nebulaedeploy

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// DNSResolver checks where a domain points. Injectable for tests.
type DNSResolver interface {
	LookupHost(ctx context.Context, domain string) ([]string, error)
}

func dnsTimeout() time.Duration {
	if ms := envInt("NEBULA_DEPLOY_DNS_TIMEOUT_MS", 5000); ms > 0 {
		return time.Duration(ms) * time.Millisecond
	}
	return 5 * time.Second
}

type realDNSResolver struct {
	// Servers is an optional list of "host:port" upstream resolvers; empty uses
	// the system resolver configuration (/etc/resolv.conf).
	Servers []string
	Timeout time.Duration
}

func (r realDNSResolver) LookupHost(ctx context.Context, domain string) ([]string, error) {
	timeout := r.Timeout
	if timeout <= 0 {
		timeout = dnsTimeout()
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	resolver := net.DefaultResolver
	if len(r.Servers) > 0 {
		servers := append([]string(nil), r.Servers...)
		resolver = &net.Resolver{
			PreferGo: true,
			Dial: func(dctx context.Context, network, address string) (net.Conn, error) {
				var d net.Dialer
				var lastErr error
				for _, s := range servers {
					if !strings.Contains(s, ":") {
						s = net.JoinHostPort(s, "53")
					}
					c, err := d.DialContext(dctx, "udp", s)
					if err == nil {
						return c, nil
					}
					lastErr = err
				}
				if lastErr == nil {
					lastErr = errors.New("no DNS servers configured")
				}
				return nil, lastErr
			},
		}
	}
	ips, err := resolver.LookupHost(ctx, strings.TrimSpace(domain))
	if err != nil {
		return nil, err
	}
	return normalizeIPs(ips), nil
}

func normalizeIPs(ips []string) []string {
	seen := map[string]bool{}
	out := make([]string, 0, len(ips))
	for _, raw := range ips {
		ip := strings.TrimSpace(raw)
		ip = strings.TrimSuffix(strings.TrimPrefix(ip, "["), "]")
		if ip == "" || seen[ip] {
			continue
		}
		seen[ip] = true
		out = append(out, ip)
	}
	sort.Strings(out)
	return out
}

// fakeDNSResolver maps domains to IPs configured via SetFakeDNS.
type fakeDNSResolver struct {
	mu  sync.Mutex
	ips map[string][]string
}

func newFakeDNSResolver() *fakeDNSResolver { return &fakeDNSResolver{ips: map[string][]string{}} }
func (f *fakeDNSResolver) Set(domain string, ips []string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.ips[strings.ToLower(strings.TrimSpace(domain))] = normalizeIPs(ips)
}
func (f *fakeDNSResolver) LookupHost(ctx context.Context, domain string) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if ips, ok := f.ips[strings.ToLower(strings.TrimSpace(domain))]; ok {
		return append([]string(nil), ips...), nil
	}
	return nil, &net.DNSError{Err: "no such host", Name: domain, IsNotFound: true}
}

var globalFakeDNS = newFakeDNSResolver()

func dnsFakeForced() bool {
	return os.Getenv("NEBULA_DEPLOY_DNS_FAKE") == "1" || strings.EqualFold(strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_DNS_MODE")), "fake")
}

func realDNSFromEnv() realDNSResolver {
	var servers []string
	for _, s := range strings.Split(os.Getenv("NEBULA_DEPLOY_DNS_SERVERS"), ",") {
		if s = strings.TrimSpace(s); s != "" {
			servers = append(servers, s)
		}
	}
	return realDNSResolver{Servers: servers, Timeout: dnsTimeout()}
}

// defaultDNSMode picks the DNS mode used when settings do not specify one.
func defaultDNSMode() string {
	if dnsFakeForced() {
		return "fake"
	}
	if strings.EqualFold(strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_DNS_MODE")), "real") {
		return "real"
	}
	if os.Getenv("NEBULA_DEPLOY_FAKE") == "1" || strings.EqualFold(strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_RUNTIME")), "fake") {
		return "fake"
	}
	return "real"
}

func newDNSResolver(a *App) DNSResolver {
	mode := defaultDNSMode()
	if a != nil {
		a.settingsMu.Lock()
		if a.settings != nil && strings.TrimSpace(a.settings.DNSCheckMode) != "" {
			mode = strings.ToLower(strings.TrimSpace(a.settings.DNSCheckMode))
		}
		a.settingsMu.Unlock()
	}
	if mode == "fake" {
		return globalFakeDNS
	}
	return realDNSFromEnv()
}

// detectServerIPFn is overridable in tests.
var detectServerIPFn = detectServerIP

// detectServerIP probes the primary outbound interface address, falling back to
// the first non-loopback IPv4 interface, then 127.0.0.1.
func detectServerIP() string {
	if ip := detectOutboundIP(); ip != "" {
		return ip
	}
	if ip := detectInterfaceIP(); ip != "" {
		return ip
	}
	return "127.0.0.1"
}

func detectOutboundIP() string {
	targets := []string{"1.1.1.1:53", "8.8.8.8:80"}
	for _, t := range targets {
		conn, err := net.DialTimeout("udp", t, 800*time.Millisecond)
		if err != nil {
			continue
		}
		addr, ok := conn.LocalAddr().(*net.UDPAddr)
		_ = conn.Close()
		if ok && addr.IP != nil && !addr.IP.IsLoopback() && addr.IP.To4() != nil {
			return addr.IP.String()
		}
	}
	return ""
}

func detectInterfaceIP() string {
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return ""
	}
	var candidates []string
	for _, a := range addrs {
		ipNet, ok := a.(*net.IPNet)
		if !ok || ipNet.IP == nil || ipNet.IP.IsLoopback() || ipNet.IP.IsLinkLocalUnicast() {
			continue
		}
		if v4 := ipNet.IP.To4(); v4 != nil {
			candidates = append(candidates, v4.String())
		}
	}
	sort.Strings(candidates)
	if len(candidates) > 0 {
		return candidates[0]
	}
	return ""
}

// serverIPSource reports where the effective serverIp came from.
func serverIPSource(settings *Settings) string {
	if strings.TrimSpace(os.Getenv("NEBULA_DEPLOY_SERVER_IP")) != "" {
		return "env"
	}
	if settings != nil && strings.TrimSpace(settings.ServerIP) != "" {
		return "setting"
	}
	return "auto"
}

func formatDNSError(domain string, ips []string, expected string) string {
	got := "无解析结果"
	if len(ips) > 0 {
		got = "[" + strings.Join(ips, ",") + "]"
	}
	return fmt.Sprintf("域名 %s 当前解析为 %s，未指向本服务器 IP %s", domain, got, expected)
}

var _ = strconv.Itoa
