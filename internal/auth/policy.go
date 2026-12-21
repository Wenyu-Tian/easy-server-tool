package auth

import "time"

// PasswordPolicy controls password complexity, expiry and session idle timeout.
// Zero values preserve the legacy behaviour (length >= 8 only, no expiry, no idle timeout).
type PasswordPolicy struct {
	ComplexityEnabled bool
	MinLength         int
	MinClasses        int
	ExpireDays        int
	IdleTimeout       time.Duration
}
