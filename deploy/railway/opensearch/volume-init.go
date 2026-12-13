// Linux-only root-to-nonroot initializer for the dedicated data mount.
package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"runtime"
	"syscall"
)

const (
	dataPath = "/usr/share/opensearch/data"
	upstream = "/usr/share/opensearch/opensearch-docker-entrypoint.sh"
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
	info, err := os.Lstat(dataPath)
	if err != nil { return err }
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return errors.New("invalid data directory")
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok { return errors.New("missing data directory ownership") }
	if st.Uid != uid || st.Gid != gid {
		f, err := os.Open(dataPath)
		if err != nil { return err }
		names, readErr := f.Readdirnames(1)
		closeErr := f.Close()
		if len(names) != 0 || !errors.Is(readErr, io.EOF) || closeErr != nil {
			return errors.New("nonempty or unreadable volume with unexpected ownership; operator review required")
		}
		if err := os.Chown(dataPath, uid, gid); err != nil { return err }
	}
	if err := os.Chmod(dataPath, 0750); err != nil { return err }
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
