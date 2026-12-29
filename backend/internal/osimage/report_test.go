package osimage

import (
	"context"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestFailedFromJournal(t *testing.T) {
	j := []byte(`[    5.1] host systemd[1]: docker.service: Main process exited, code=exited, status=1/FAILURE
[    5.2] host systemd[1]: docker.service: Failed with result 'exit-code'.
[    6.0] host systemd[1]: Dependency failed for nocapos.service - NoCapOS.
[    7.0] host systemd[1]: zfs-import-cache.service: Start operation timed out. Terminating.
[    8.0] host systemd[1]: nocapos.service: Main process exited, code=exited, status=0/SUCCESS
`)
	got := FailedFromJournal(j)
	want := []string{"docker.service", "zfs-import-cache.service"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func TestSaveTrialReport(t *testing.T) {
	dir := t.TempDir()
	restarted := time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC)
	u := &Updater{DataDir: dir, Info: Info{Version: "0.15.0", Target: "pc"}, Ctrl: fakeSlots{}}
	if err := u.save(&State{Phase: PhaseRestarting, From: "0.15.0", To: "0.16.0", Restarted: restarted}); err != nil {
		t.Fatal(err)
	}
	oldJ, oldID := Journal, currentBootID
	defer func() { Journal, currentBootID = oldJ, oldID }()
	currentBootID = func() string { return "cur" }
	trialStart := restarted.Add(40 * time.Second).UnixMicro()
	Journal = func(_ context.Context, args ...string) ([]byte, error) {
		if args[0] == "--list-boots" {
			return []byte(`[{"index":-2,"boot_id":"old","first_entry":1,"last_entry":2},
{"index":-1,"boot_id":"trial","first_entry":` + itoa(trialStart) + `,"last_entry":` + itoa(trialStart+90e6) + `},
{"index":0,"boot_id":"cur","first_entry":` + itoa(trialStart+200e6) + `,"last_entry":` + itoa(trialStart+300e6) + `}]`), nil
		}
		if args[1] != "trial" {
			t.Fatalf("read the wrong start: %v", args)
		}
		return []byte("x systemd[1]: docker.service: Failed with result 'timeout'.\n"), nil
	}
	u.SaveTrialReport(context.Background())
	c := u.BootCheck()
	if c == nil || c.OK || c.Version != "0.16.0" || c.Reason != "did_not_start" || c.Report != ReportName ||
		!reflect.DeepEqual(c.FailedUnits, []string{"docker.service"}) {
		t.Fatalf("boot check %+v", c)
	}
	b, _ := os.ReadFile(filepath.Join(dir, ReportName))
	if !strings.Contains(string(b), "docker.service") || !strings.Contains(string(b), "boot trial") {
		t.Fatalf("report:\n%s", b)
	}
	if o, r := Outcome(u.State(), "0.15.0", Slots{Active: "a", Default: "a"}, c); o != OutcomeRolledBack || r != "did_not_start" {
		t.Fatalf("outcome %s %s", o, r)
	}
	if !strings.Contains(string(u.Report(context.Background())), "docker.service") {
		t.Fatal("the downloadable report misses the start report")
	}

	// On the new system (kept or on trial) nothing is written.
	_ = os.Remove(filepath.Join(dir, ReportName))
	_ = os.Remove(u.bootCheckPath())
	u.Info.Version = "0.16.0"
	u.SaveTrialReport(context.Background())
	if u.HasReport() || u.BootCheck() != nil {
		t.Fatal("wrote a report while running the new system")
	}
}

type fakeSlots struct{ Ctrl }

func (fakeSlots) Slots(context.Context) (Slots, error) { return Slots{Active: "a", Default: "a"}, nil }

func itoa(n int64) string { return strconv.FormatInt(n, 10) }
