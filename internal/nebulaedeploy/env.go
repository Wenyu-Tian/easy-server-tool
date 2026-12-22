package nebulaedeploy

import "os"

func envVar(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}
