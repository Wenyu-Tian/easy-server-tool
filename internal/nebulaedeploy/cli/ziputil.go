package cli

import "archive/zip"

func openZip(path string) (*zip.ReadCloser, error) {
	return zip.OpenReader(path)
}
