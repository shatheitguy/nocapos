// Package fsutil has small file helpers shared across alfad.
package fsutil

import (
	"os"
	"path/filepath"
	"runtime"
)

// WriteFile replaces path with data so that a power cut or crash leaves
// either the old file or the new one, never a truncated mix: the data goes
// to a temporary file in the same folder, is flushed to disk, gets perm,
// and is renamed over path; then the folder itself is flushed so the rename
// survives too.
func WriteFile(path string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(path)
	f, err := os.CreateTemp(dir, "."+filepath.Base(path)+".tmp-*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	defer os.Remove(tmp) // a no-op once renamed
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Chmod(tmp, perm); err != nil && runtime.GOOS != "windows" {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	SyncDir(dir)
	return nil
}

// SyncDir flushes a folder's entries (a rename or a new file in it) to
// disk. Best effort: not every system or file system supports it.
func SyncDir(dir string) {
	if runtime.GOOS == "windows" {
		return
	}
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync()
		_ = d.Close()
	}
}
