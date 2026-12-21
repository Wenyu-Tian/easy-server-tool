package dbmgr

import "fmt"

func fmtSscan(s string, dst *float64) (int, error) {
	return fmt.Sscan(s, dst)
}
