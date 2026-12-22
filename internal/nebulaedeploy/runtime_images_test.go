package nebulaedeploy

import (
	"context"
	"testing"
)

func TestImageResolutionPrecedence(t *testing.T) {
	s := &Settings{Images: map[string]string{"node": "registry.local/node:22", "static": "nginx:1.27-alpine"}}
	if img, src := resolveImageForStack(s, "node"); img != "registry.local/node:22" || src != "settings" {
		t.Errorf("settings override not applied: %s %s", img, src)
	}
	if img, src := resolveImageForStack(s, "next"); img != "node:24-alpine" || src != "default" {
		t.Errorf("next default wrong: %s %s", img, src)
	}
	if img, src := resolveImageForStack(s, "static"); img != "nginx:1.27-alpine" || src != "settings" {
		t.Errorf("static settings override wrong: %s %s", img, src)
	}
	t.Setenv("NEBULA_DEPLOY_IMAGE_GO", "gcr.io/distroless/static-debian12")
	if img, src := resolveImageForStack(s, "go"); img != "gcr.io/distroless/static-debian12" || src != "env" {
		t.Errorf("env override must win: %s %s", img, src)
	}
	// Unknown/invalid settings values are ignored (fall back to default).
	bad := &Settings{Images: map[string]string{"java": "bad image name!"}}
	if img, _ := resolveImageForStack(bad, "java"); img != "eclipse-temurin:21-jre" {
		t.Errorf("invalid image ref must not be used: %s", img)
	}
	if img, _ := resolveImageForStack(s, "unknown-stack"); img != "" {
		t.Errorf("unknown stack must have no image: %s", img)
	}
	// Default table covers all 6 stacks.
	for _, stack := range stackImageOrder {
		if stackImageDefaults[stack] == "" {
			t.Errorf("missing default image for %s", stack)
		}
	}
}

func TestValidImageRef(t *testing.T) {
	for _, ok := range []string{"nginx:alpine", "node:24-alpine", "eclipse-temurin:21-jre", "mcr.microsoft.com/dotnet/aspnet:8.0", "gcr.io/distroless/static-debian12", "registry.local:5000/team/app@sha256:abcdef"} {
		if !validImageRef(ok) {
			t.Errorf("valid ref rejected: %s", ok)
		}
	}
	for _, bad := range []string{"", "nginx alpine", "nginx;rm -rf /", "-bad", "a\nb"} {
		if validImageRef(bad) {
			t.Errorf("invalid ref accepted: %q", bad)
		}
	}
}

func TestEnsureImageNoPullReturnsStructuredError(t *testing.T) {
	t.Setenv("NEBULA_DEPLOY_IMAGE_PULL", "0")
	_, err := ensureImage(context.Background(), "definitely-not-docker-bin", "example/missing:1", "node")
	re, ok := err.(*RuntimeError)
	if !ok || re.Code != "ND_E_IMAGE_PULL" {
		t.Fatalf("expected ND_E_IMAGE_PULL, got %v", err)
	}
	if re.Details["image"] != "example/missing:1" || re.Details["hint"] == "" || re.Details["pullEnabled"] != false {
		t.Errorf("details incomplete: %v", re.Details)
	}
	t.Setenv("NEBULA_DEPLOY_IMAGE_PULL", "1")
	_, err = ensureImage(context.Background(), "definitely-not-docker-bin", "example/missing:1", "node")
	re, ok = err.(*RuntimeError)
	if !ok || re.Code != "ND_E_IMAGE_PULL" || re.Details["reason"] != "pull_failed" {
		t.Fatalf("pull failure should be ND_E_IMAGE_PULL/pull_failed, got %v", err)
	}
}
