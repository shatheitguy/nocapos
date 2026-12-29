package osimage

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"alfaos/alfad/internal/fsutil"
)

// Journal runs journalctl. Replaced in tests.
var Journal = func(ctx context.Context, args ...string) ([]byte, error) {
	return exec.CommandContext(ctx, "journalctl", args...).Output()
}

// currentBootID is this start's boot ID as the journal writes it.
var currentBootID = func() string {
	b, _ := os.ReadFile("/proc/sys/kernel/random/boot_id")
	return strings.ReplaceAll(strings.TrimSpace(string(b)), "-", "")
}

func (u *Updater) reportPath() string { return filepath.Join(u.DataDir, ReportName) }

type journalBoot struct {
	ID    string `json:"boot_id"`
	First int64  `json:"first_entry"` // µs since the epoch
	Last  int64  `json:"last_entry"`
}

// trialBoot finds the start of the new system: the first start after
// "Restart to finish" that isn't this one. "" when it left no journal.
func trialBoot(ctx context.Context, restarted time.Time) (journalBoot, bool) {
	out, err := Journal(ctx, "--list-boots", "-o", "json", "--no-pager")
	if err != nil {
		return journalBoot{}, false
	}
	var boots []journalBoot
	if json.Unmarshal(out, &boots) != nil {
		return journalBoot{}, false
	}
	cur := currentBootID()
	since := restarted.Add(-time.Minute).UnixMicro()
	sort.Slice(boots, func(i, j int) bool { return boots[i].First < boots[j].First })
	for _, b := range boots {
		if b.ID != cur && b.First >= since {
			return b, true
		}
	}
	return journalBoot{}, false
}

var (
	failedUnitRe = regexp.MustCompile(`([A-Za-z0-9@_.\\:-]+\.(?:service|mount|socket|device|swap|path|timer)): (?:Failed with result|Main process exited, code=(?:exited|killed|dumped), status=[1-9]|Job .* timed out|Start operation timed out)`)
	depFailedRe  = regexp.MustCompile(`Dependency failed for (.+)\.$`)
)

// FailedFromJournal picks the services a start's journal says failed.
func FailedFromJournal(journal []byte) []string {
	seen := map[string]bool{}
	var out []string
	for _, line := range strings.Split(string(journal), "\n") {
		if m := failedUnitRe.FindStringSubmatch(line); m != nil && !seen[m[1]] {
			seen[m[1]] = true
			out = append(out, m[1])
		}
		if len(out) >= 8 {
			break
		}
	}
	return out
}

// SaveTrialReport: after going back from a new system that never got as far
// as its check (so it left no record), write what its journal says into
// ReportName and a BootCheck naming the services that failed. Does nothing
// when the check left its own record of this try.
func (u *Updater) SaveTrialReport(ctx context.Context) {
	st := u.State()
	if st == nil || st.Phase != PhaseRestarting || st.Restarted.IsZero() {
		return
	}
	if !Newer(st.To, u.Info.Version) && !Newer(u.Info.Version, st.To) {
		return // running the new system: it's kept or still on trial
	}
	if c := u.BootCheck(); c != nil && c.Version == st.To {
		return // the check ran on the new system and said how it went
	}
	if fi, err := os.Stat(u.reportPath()); err == nil && fi.ModTime().After(st.Restarted) {
		return // done already
	}
	var buf bytes.Buffer
	fmt.Fprintf(&buf, "NoCapOS %s didn't finish starting, so the machine went back to %s.\n", st.To, u.Info.Version)
	fmt.Fprintf(&buf, "Restart to finish: %s. Report written: %s.\n\n", st.Restarted.Format(time.RFC3339), time.Now().UTC().Format(time.RFC3339))
	check := BootCheck{OK: false, Version: st.To, Reason: "did_not_start", Report: ReportName, CheckedAt: time.Now().UTC().Format(time.RFC3339)}
	b, ok := trialBoot(ctx, st.Restarted)
	if !ok {
		buf.WriteString("The new system left no log: it stopped before start-up got going (the boot loader, the kernel or the very first steps), or the machine was switched off during it.\n")
	} else {
		first, last := time.UnixMicro(b.First).UTC(), time.UnixMicro(b.Last).UTC()
		fmt.Fprintf(&buf, "Its start: %s to %s (%s), boot %s.\n\n", first.Format(time.RFC3339), last.Format(time.RFC3339), last.Sub(first).Round(time.Second), b.ID)
		full, _ := Journal(ctx, "-b", b.ID, "--no-pager", "-o", "short-monotonic")
		check.FailedUnits = FailedFromJournal(full)
		if len(check.FailedUnits) > 0 {
			fmt.Fprintf(&buf, "== Failed services\n%s\n\n", strings.Join(check.FailedUnits, "\n"))
		}
		warn, _ := Journal(ctx, "-b", b.ID, "-p", "warning", "--no-pager", "-o", "short-monotonic")
		buf.WriteString("== Warnings and errors\n")
		buf.Write(tailLines(warn, 300))
		buf.WriteString("\n== Journal (last 1500 lines)\n")
		buf.Write(tailLines(full, 1500))
	}
	if err := fsutil.WriteFile(u.reportPath(), buf.Bytes(), 0o600); err != nil {
		return
	}
	if cb, err := json.Marshal(check); err == nil {
		_ = fsutil.WriteFile(u.bootCheckPath(), append(cb, '\n'), 0o600)
	}
}

// Report is everything about the last system update in one text file, for
// the owner to keep or pass on (nothing is sent anywhere).
func (u *Updater) Report(ctx context.Context) []byte {
	var buf bytes.Buffer
	fmt.Fprintf(&buf, "NoCapOS system update report\nWritten: %s\nThis system: NoCapOS %s (%s, channel %s, built %s)\n",
		time.Now().UTC().Format(time.RFC3339), u.Info.Version, u.Info.Target, u.Info.Channel, u.Info.Built)
	if sl, err := u.Ctrl.Slots(ctx); err == nil {
		fmt.Fprintf(&buf, "Systems: running %s, default %s\n", sl.Active, sl.Default)
	}
	for _, f := range []string{u.statePath(), u.bootCheckPath()} {
		if b, err := os.ReadFile(f); err == nil {
			fmt.Fprintf(&buf, "\n== %s\n%s\n", filepath.Base(f), bytes.TrimSpace(b))
		}
	}
	if b, err := os.ReadFile(u.reportPath()); err == nil {
		if len(b) > 4<<20 {
			b = b[len(b)-4<<20:]
		}
		fmt.Fprintf(&buf, "\n== %s\n", ReportName)
		buf.Write(b)
	} else {
		buf.WriteString("\nNo report of a failed start was saved.\n")
	}
	return buf.Bytes()
}

// HasReport reports whether a start report is saved.
func (u *Updater) HasReport() bool {
	fi, err := os.Stat(u.reportPath())
	return err == nil && fi.Size() > 0
}

func tailLines(b []byte, n int) []byte {
	b = bytes.TrimRight(b, "\n")
	i := len(b)
	for k := 0; k < n && i > 0; k++ {
		j := bytes.LastIndexByte(b[:i], '\n')
		if j < 0 {
			i = 0
			break
		}
		i = j
	}
	if i > 0 {
		i++
	}
	return append(append([]byte{}, b[i:]...), '\n')
}
