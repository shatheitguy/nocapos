package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"alfaos/alfad/internal/installer"
)

// Unattended install, for automated tests of the installer disc: a file of
// answers (the same fields as the setup screens send, plus what to do when
// finished) installs without anyone at the screen. The disc's start-up only
// copies that file when a separate drive labelled NOCAPAUTO holds it, and
// the answers must name the target drive, so nothing is erased by accident.
type answerFile struct {
	installer.Request
	// BootArgs: extra kernel arguments for the installed drive (a serial
	// console, so the test can read its start).
	BootArgs string `json:"boot_args"`
	// Then: "poweroff" (default), "reboot" or "stay".
	Then string `json:"then"`
}

// say writes a line to the kernel log, so it shows on the console (and the
// serial port the tests read), and to the service log.
func (s *server) say(format string, a ...any) {
	msg := fmt.Sprintf(format, a...)
	s.log.Info(msg)
	if f, err := os.OpenFile("/dev/kmsg", os.O_WRONLY, 0); err == nil {
		_, _ = fmt.Fprintf(f, "<5>nocap-installer: %s\n", msg)
		_ = f.Close()
	}
}

func (s *server) autoInstall(ctx context.Context, path string) {
	if err := s.runAnswers(ctx, path); err != nil {
		s.say("unattended install FAILED: %v", err)
		return
	}
}

func (s *server) runAnswers(ctx context.Context, path string) error {
	b, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	var a answerFile
	if err := json.Unmarshal(b, &a); err != nil {
		return fmt.Errorf("answers: %w", err)
	}
	if a.Disk == "" {
		return errors.New("answers: no target drive")
	}
	if p, err := filepath.EvalSymlinks(a.Disk); err == nil {
		a.Disk = p
	}
	s.say("unattended install onto %s", a.Disk)
	// The disks can take a moment to show up after the start.
	var disks []installer.Disk
	for i := 0; i < 30; i++ {
		disks, err = s.list(ctx)
		if err == nil && installer.Validate(&a.Request, disks) == nil {
			break
		}
		time.Sleep(2 * time.Second)
	}
	if err != nil {
		return err
	}
	if err := installer.Validate(&a.Request, disks); err != nil {
		return err
	}
	for _, d := range disks {
		if d.Boot {
			s.inst.Src.Disk = d.Path
		}
	}
	if s.inst.Src.Disk == "" && s.inst.Src.Media == "" {
		return errors.New("couldn't find the drive the installer runs from")
	}
	if err := s.inst.Start(a.Request); err != nil {
		return err
	}
	last := ""
	for {
		p := s.inst.Progress()
		if cur := fmt.Sprintf("%s %d%%", p.Step, p.Percent); cur != last {
			s.say("progress: %s", cur)
			last = cur
		}
		if p.Error != "" {
			return errors.New(p.Error)
		}
		if p.Done {
			break
		}
		time.Sleep(3 * time.Second)
	}
	if a.BootArgs != "" {
		if err := s.inst.AddBootArgs(ctx, a.Disk, a.BootArgs); err != nil {
			return fmt.Errorf("boot arguments: %w", err)
		}
	}
	s.say("unattended install done")
	switch a.Then {
	case "stay":
	case "reboot":
		_ = exec.Command("systemctl", "reboot").Run()
	default:
		time.Sleep(2 * time.Second)
		_ = exec.Command("systemctl", "poweroff").Run()
	}
	return nil
}
