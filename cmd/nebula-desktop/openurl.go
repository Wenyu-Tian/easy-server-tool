package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
)

// browserCandidates returns installed Chromium-family browsers that support
// `--app=<url>` (chrome-less application window), used for a desktop-like feel
// when no native webview is active.
func browserCandidates() []string {
	var names []string
	switch runtime.GOOS {
	case "windows":
		names = []string{"msedge", "chrome", "chromium", "brave"}
	case "darwin":
		names = []string{"Google Chrome", "Microsoft Edge", "Chromium", "Brave Browser"}
	default:
		names = []string{"google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"}
	}
	// NEBULA_BROWSER overrides with an explicit executable path/name.
	if b := os.Getenv("NEBULA_BROWSER"); b != "" {
		names = append([]string{b}, names...)
	}
	return names
}

func findBrowser(name string) string {
	if filepath.IsAbs(name) || (runtime.GOOS == "windows" && filepath.Ext(name) != "") {
		if st, err := os.Stat(name); err == nil && !st.IsDir() {
			return name
		}
		return ""
	}
	if p, err := exec.LookPath(name); err == nil {
		return p
	}
	return ""
}

// openAppURL opens url in an installed Chromium-family browser using `--app=`
// (application window), falling back to the OS default handler. The child is
// detached and its errors are not fatal: headless environments simply skip it.
func openAppURL(url string) error {
	if os.Getenv("NEBULA_NO_BROWSER") != "" {
		return nil
	}
	for _, name := range browserCandidates() {
		p := findBrowser(name)
		if p == "" {
			continue
		}
		args := []string{"--app=" + url}
		// Use a dedicated profile dir so --app does not attach to an existing
		// browser session and exit immediately.
		if dir, err := os.UserConfigDir(); err == nil {
			args = append(args, "--user-data-dir="+filepath.Join(dir, "nebula-console", "browser-profile"))
		}
		args = append(args, "--no-first-run", "--no-default-browser-check")
		cmd := exec.Command(p, args...)
		if err := cmd.Start(); err == nil {
			go func() { _ = cmd.Wait() }()
			return nil
		}
	}
	return openSystemBrowser(url)
}

func openSystemBrowser(url string) error {
	switch runtime.GOOS {
	case "darwin":
		return exec.Command("open", url).Start()
	case "windows":
		return exec.Command("rundll32", "url.dll,FileProtocolHandler", url).Start()
	default:
		cmd := exec.Command("xdg-open", url)
		if err := cmd.Start(); err != nil {
			return err
		}
		go func() { _ = cmd.Wait() }()
		return nil
	}
}
