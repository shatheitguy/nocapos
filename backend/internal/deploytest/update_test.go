package deploytest

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// shellFunc returns one function's definition from a script.
func shellFunc(t *testing.T, src, name string) string {
	t.Helper()
	i := strings.Index(src, "\n"+name+"() {\n")
	if i < 0 {
		t.Fatalf("%s() not found", name)
	}
	j := strings.Index(src[i:], "\n}\n")
	if j < 0 {
		t.Fatalf("%s() has no end", name)
	}
	return src[i+1 : i+j+3]
}

// The binaries and the unit are replaced with a rename, never deleted and
// copied in place: a power cut halfway through an update leaves the old
// binary or the new one, and either can start and heal through Glow Up.
func TestUpdateReplacesBinariesAtomically(t *testing.T) {
	src := readRepo(t, "deploy/install.sh")
	for _, bad := range []string{`install -m 0755 "$BUNDLE_DIR/alfad" "$BIN"`, `install -m 0755 "$PREV_BIN" "$BIN"`, `install -m 0644 "$BUNDLE_DIR/nocapos.service" "$UNIT"`} {
		if strings.Contains(src, bad) {
			t.Errorf("install.sh still replaces in place: %s", bad)
		}
	}
	for _, want := range []string{`install_atomic 0755 "$BUNDLE_DIR/alfad" "$BIN"`, `install_atomic 0755 "$PREV_BIN" "$BIN"`} {
		if !strings.Contains(src, want) {
			t.Errorf("install.sh lacks %s", want)
		}
	}
	if runtime.GOOS == "windows" {
		t.Skip("runs the shell function on Linux (CI)")
	}
	bash, err := exec.LookPath("bash")
	if err != nil {
		t.Skip("no bash")
	}
	dir := t.TempDir()
	newBin, dest := filepath.Join(dir, "alfad"), filepath.Join(dir, "bin", "nocapos")
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(newBin, []byte("new"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dest, []byte("old"), 0o755); err != nil {
		t.Fatal(err)
	}
	script := "set -euo pipefail\n" + shellFunc(t, src, "install_atomic") +
		`install_atomic 0755 "$1" "$2"; install_atomic 0755 /nonexistent "$2" && echo WRONG || echo KEPT`
	out, err := exec.Command(bash, "-c", script, "_", newBin, dest).CombinedOutput()
	if err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	if !strings.Contains(string(out), "KEPT") {
		t.Errorf("a failed copy wasn't reported: %s", out)
	}
	b, _ := os.ReadFile(dest)
	st, _ := os.Stat(dest)
	if string(b) != "new" || st.Mode().Perm() != 0o755 {
		t.Errorf("dest = %q %v", b, st.Mode().Perm())
	}
	if ents, _ := os.ReadDir(filepath.Dir(dest)); len(ents) != 1 {
		t.Errorf("leftovers: %v", ents)
	}
}
