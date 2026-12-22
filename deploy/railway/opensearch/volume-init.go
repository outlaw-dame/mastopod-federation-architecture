// Linux-only root-to-nonroot initializer for the dedicated data mount.
package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"runtime"
	"syscall"
)

const (
	dataPath = "/usr/share/opensearch/data"
	stagingPath = "/usr/share/opensearch/data/papel-staging-v1"
	stagingOptIn = "PAPEL_OPENSEARCH_FRESH_STAGING_DATA"
	// Managed security (a no-op unless enabled) then the upstream entrypoint.
	upstream = "/usr/local/bin/papel-opensearch-security"
	uid = 1000
	gid = 1000
	prSetNoNewPrivs = 38
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "OpenSearch volume initialization:", err)
		os.Exit(1)
	}
}

func run() error {
	// Keep the prctl and exec on the same OS thread.
	runtime.LockOSThread()
	if os.Geteuid() != 0 {
		return errors.New("initializer requires uid 0")
	}
	selected, err := selectDataPath()
	if err != nil { return err }
	if err := initialize(selected); err != nil { return err }
	if err := syscall.Setgroups([]int{}); err != nil { return err }
	if err := syscall.Setgid(gid); err != nil { return err }
	if err := syscall.Setuid(uid); err != nil { return err }
	if os.Getuid() != uid || os.Geteuid() != uid || os.Getgid() != gid || os.Getegid() != gid {
		return errors.New("privilege drop did not take effect")
	}
	_, _, errno := syscall.Syscall6(syscall.SYS_PRCTL, prSetNoNewPrivs, 1, 0, 0, 0, 0)
	if errno != 0 { return errno }
	return syscall.Exec(upstream, append([]string{upstream}, os.Args[1:]...), os.Environ())
}

// The old default remains unchanged. A new staging generation is an explicit
// operator choice, never an automatic fallback after an ownership error.
func selectDataPath() (string, error) {
	mode := os.Getenv(stagingOptIn)
	if mode == "" {
		if v := os.Getenv("path.data"); v != "" && v != dataPath { return "", errors.New("unsupported data path") }
		return dataPath, nil
	}
	if mode != "confirmed" || os.Getenv("cluster.name") != "papel-staging-search" {
		return "", errors.New("fresh staging path requires explicit staging cluster selection")
	}
	if v := os.Getenv("path.data"); v != "" && v != stagingPath { return "", errors.New("conflicting data path") }
	for _, arg := range os.Args[1:] {
		if strings.Contains(arg, "path.data") { return "", errors.New("conflicting data path argument") }
	}
	info, err := os.Lstat(dataPath)
	if err != nil { return "", err }
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 { return "", errors.New("invalid staging mount") }
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || !((st.Uid == 0 && (st.Gid == 0 || st.Gid == gid)) || (st.Uid == uid && st.Gid == gid)) {
		return "", errors.New("unexpected staging mount owner")
	}
	entries, err := os.ReadDir(dataPath)
	if err != nil { return "", err }
	for _, entry := range entries {
		// A legacy OpenSearch layout needs an explicit migration, not a new empty cluster.
		switch entry.Name() {
		case "nodes", "indices", "_state", "node.lock", "snapshot_cache":
			return "", errors.New("legacy OpenSearch storage detected; migration review required")
		}
	}
	// Only the named child is initialized. Sibling files and directories are
	// retained; the mount root remains owned by its current owner.
	if err := os.Mkdir(filepath.Clean(stagingPath), 0700); err != nil && !errors.Is(err, os.ErrExist) { return "", err }
	if err := initialize(stagingPath); err != nil { return "", err }
	if st.Uid == 0 {
		// Give the database group traversal, not list or write access to the root.
		if st.Gid != gid { if err := os.Chown(dataPath, -1, gid); err != nil { return "", err } }
		if err := os.Chmod(dataPath, info.Mode().Perm()&0700|0010); err != nil { return "", err }
	}
	if err := os.Setenv("path.data", stagingPath); err != nil { return "", err }
	fmt.Fprintln(os.Stdout, "OpenSearch selected explicit staging data subdirectory; sibling entries preserved")
	return stagingPath, nil
}

func initialize(path string) error {
	info, err := os.Lstat(path)
	if err != nil { return err }
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return errors.New("invalid data directory")
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok { return errors.New("missing data directory ownership") }
	if st.Uid != uid || st.Gid != gid {
		f, err := os.Open(path)
		if err != nil { return err }
		names, readErr := f.Readdirnames(1)
		closeErr := f.Close()
		if len(names) != 0 || !errors.Is(readErr, io.EOF) || closeErr != nil {
			return errors.New("nonempty or unreadable volume with unexpected ownership; operator review required")
		}
		if err := os.Chown(path, uid, gid); err != nil { return err }
	}
	return os.Chmod(path, 0750)
}
