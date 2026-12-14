package main

import (
	"embed"
	"io/fs"
	"strings"
)

//go:embed VERSION
var embeddedVersion string

var appVersion = strings.TrimSpace(embeddedVersion)

//go:embed all:webdist
var embeddedWebFS embed.FS

func embeddedWeb() fs.FS {
	sub, err := fs.Sub(embeddedWebFS, "webdist")
	if err != nil {
		return nil
	}
	return sub
}
