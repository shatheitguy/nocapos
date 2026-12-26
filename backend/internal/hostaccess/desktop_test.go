package hostaccess

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"
)

// fakeHost is a machine for Desktop: files in a map, systemctl/loginctl
// answers from tables, every command recorded with its stdin.
type fakeHost struct {
	files   map[string]string
	enabled map[string]bool
	active  map[string]bool
	tools   map[string]bool
	session string // loginctl show-session output ("" = nobody)
	// sessions: every session (loginctl list-sessions), id -> show-session output
	sessions map[string]string
	failRun  map[string]bool
	calls    []string
	stdins   []string
	open     map[int]bool
	linked   string // what display-manager.service points at
	target   string // systemctl get-default
	removed  []string
	proxies  []string // the screen proxy's "password socket" per start
}

type closerFunc func() error

func (c closerFunc) Close() error { return c() }

func newFakeHost() *fakeHost {
	return &fakeHost{files: map[string]string{}, enabled: map[string]bool{}, active: map[string]bool{}, tools: map[string]bool{}, failRun: map[string]bool{}, open: map[int]bool{}}
}

func (f *fakeHost) run(_ context.Context, name string, args ...string) ([]byte, error) {
	line := name + " " + strings.Join(args, " ")
	f.calls = append(f.calls, line)
	for k := range f.failRun {
		if strings.Contains(line, k) {
			return []byte("failed: " + k), errors.New("exit 1")
		}
	}
	switch {
	case name == "systemctl" && len(args) > 1 && args[0] == "show" && args[1] == "display-manager.service":
		if f.linked == "" {
			return []byte("display-manager.service\n"), nil
		}
		return []byte(f.linked + "\n"), nil
	case name == "systemctl" && len(args) > 4 && args[0] == "show" && args[2] == "FragmentPath":
		return []byte("/lib/systemd/system/" + args[4] + "\n"), nil
	case name == "systemctl" && args[0] == "get-default":
		return []byte(f.target + "\n"), nil
	case name == "systemctl" && args[0] == "set-default":
		f.target = args[1]
	case name == "systemctl" && args[0] == "is-enabled":
		if f.enabled[args[1]] {
			return []byte("enabled\n"), nil
		}
		return []byte("disabled\n"), errors.New("exit 1")
	case name == "systemctl" && args[0] == "is-active":
		var out strings.Builder
		all := true
		for _, u := range args[1:] {
			if f.active[u] {
				out.WriteString("active\n")
			} else {
				out.WriteString("inactive\n")
				all = false
			}
		}
		if !all {
			return []byte(out.String()), errors.New("exit 3")
		}
		return []byte(out.String()), nil
	case name == "systemctl" && (args[0] == "stop" || args[0] == "start" || args[0] == "restart") && len(args) == 2 && args[1] != ScreenUnit:
		f.active[args[1]] = args[0] != "stop"
	case name == "loginctl" && args[0] == "list-sessions":
		ids := make([]string, 0, len(f.sessions))
		for id := range f.sessions {
			ids = append(ids, id)
		}
		sort.Strings(ids)
		var out strings.Builder
		for _, id := range ids {
			out.WriteString(" " + id + " 1000 someone seat0 tty2\n")
		}
		return []byte(out.String()), nil
	case name == "loginctl" && args[0] == "show-session" && f.sessions[args[1]] != "":
		return []byte(f.sessions[args[1]]), nil
	case name == "loginctl" && args[0] == "show-seat":
		if f.session == "" {
			return []byte("\n"), nil
		}
		if strings.Contains(f.session, "Class=greeter") {
			return []byte("c1\n"), nil
		}
		return []byte("7\n"), nil
	case name == "loginctl" && args[0] == "show-session":
		return []byte(f.session), nil
	case name == "systemctl" && args[0] == "stop" && args[1] == ScreenUnit:
		f.open[ScreenVNCPort] = false
	case name == "systemd-run" && strings.Contains(line, "--unit=nocapos-screen ") && strings.Contains(line, " x11vnc "):
		f.open[ScreenVNCPort] = true
	}
	return nil, nil
}

func (f *fakeHost) runInput(ctx context.Context, stdin []byte, name string, args ...string) ([]byte, error) {
	f.stdins = append(f.stdins, string(stdin))
	return f.run(ctx, name, args...)
}

func (f *fakeHost) desktop() *Desktop {
	return &Desktop{
		Native: true, DataDir: "/var/lib/nocapos", DRMDir: "/nonexistent", RuntimeRoot: "/run/user",
		Run: f.run, RunInput: f.runInput,
		Exists: func(p string) bool { _, ok := f.files[p]; return ok },
		ReadFile: func(p string) ([]byte, error) {
			if s, ok := f.files[p]; ok {
				return []byte(s), nil
			}
			return nil, os.ErrNotExist
		},
		WriteFile: func(p string, b []byte, _ os.FileMode) error { f.files[p] = string(b); return nil },
		LookPath:  func(n string) bool { return f.tools[n] },
		LookupAccount: func(n string) (Account, error) {
			return Account{UID: 1000, GID: 1000, Home: "/home/" + n}, nil
		},
		Chown: func(string, int, int) error { return nil },
		Symlink: func(target, link string) error {
			if link == DisplayManagerLink {
				f.linked = filepath.Base(target)
			}
			return nil
		},
		Remove: func(p string) error {
			f.removed = append(f.removed, p)
			if p == DisplayManagerLink {
				f.linked = ""
			}
			if _, ok := f.files[p]; !ok && p != DisplayManagerLink {
				return os.ErrNotExist
			}
			delete(f.files, p)
			return nil
		},
		WaitSocket: func(p string, _ time.Duration) error {
			if !strings.HasPrefix(p, ScreenDir+"/") || !strings.HasSuffix(p, "/vnc.sock") {
				return errors.New("unexpected socket " + p)
			}
			return nil
		},
		ServeScreen: func(addr, password, socket string) (io.Closer, error) {
			if addr != "127.0.0.1:5906" {
				return nil, errors.New("not loopback: " + addr)
			}
			f.open[ScreenVNCPort] = true
			f.proxies = append(f.proxies, password+" "+socket)
			return closerFunc(func() error { f.open[ScreenVNCPort] = false; return nil }), nil
		},
		Dial: func(addr string, _ time.Duration) error {
			for p, ok := range f.open {
				if ok && strings.HasSuffix(addr, ":"+strconv.Itoa(p)) {
					return nil
				}
			}
			return errors.New("refused")
		},
	}
}

const fullConf = "# NoCap Desktop\nFULL=1\nDM_UNIT=greetd.service\nGREETD_CONF=/etc/greetd/config.toml\nSHELL=nocap\n"

func TestParseDesktopConf(t *testing.T) {
	c := ParseDesktopConf(fullConf)
	if !c.Full || c.DMUnit != "greetd.service" || c.GreetdConf != "/etc/greetd/config.toml" {
		t.Fatalf("conf = %+v", c)
	}
	// Anything that doesn't look like a unit or a file under /etc is dropped.
	c = ParseDesktopConf("FULL=1\nDM_UNIT=gdm; rm -rf /\nGREETD_CONF=/tmp/../etc/shadow\n")
	if c.DMUnit != "greetd.service" || c.GreetdConf != "" {
		t.Fatalf("unsafe values kept: %+v", c)
	}
	if ParseDesktopConf("").Full {
		t.Fatal("empty conf is not full")
	}
}

func TestModeCommands(t *testing.T) {
	c := ParseDesktopConf(fullConf)
	join := func(cmds [][]string) string {
		var s []string
		for _, c := range cmds {
			s = append(s, strings.Join(c, " "))
		}
		return strings.Join(s, " | ")
	}
	for _, tc := range []struct {
		mode string
		conf DesktopConf
		want string
	}{
		{ModeFull, c, "set-default graphical.target | enable --force greetd.service | restart greetd.service"},
		{ModeOff, c, "disable --now greetd.service | set-default multi-user.target | --no-block start getty@tty1.service"},
		// There is no web full screen mode any more.
		{"kiosk", c, ""},
	} {
		if got := join(ModeCommands(tc.mode, tc.conf)); got != tc.want {
			t.Errorf("%s: got  %s\nwant %s", tc.mode, got, tc.want)
		}
	}
}

func TestDesktopStateAndSetMode(t *testing.T) {
	f := newFakeHost()
	d := f.desktop()
	if st := d.State(context.Background()); st.Available || st.Reason == "" {
		t.Fatalf("nothing set up: %+v", st)
	}
	if err := d.SetMode(context.Background(), ModeFull); !errors.Is(err, ErrDesktopUnavailable) {
		t.Fatalf("SetMode without a desktop = %v", err)
	}

	f.files[DesktopConfPath] = fullConf
	f.files["/etc/greetd/config.toml"] = GreetdConfig("_greetd", "sam")
	f.enabled["greetd.service"], f.active["greetd.service"] = true, true
	f.session = "Name=sam\nUser=1000\nType=wayland\nClass=user\nRemote=no\nState=active\n"
	st := d.State(context.Background())
	if !st.Available || st.Mode != ModeFull || !st.Active || !st.Enabled || st.SessionUser != "sam" {
		t.Fatalf("state = %+v", st)
	}
	if strings.Join(st.Modes, ",") != "full,off" {
		t.Fatalf("modes = %v", st.Modes)
	}
	if !st.AutologinSupported || !st.Autologin || st.AutologinUser != "sam" {
		t.Fatalf("autologin = %+v", st)
	}

	f.calls = nil
	if err := d.SetMode(context.Background(), ModeOff); err != nil {
		t.Fatal(err)
	}
	want := "systemctl disable --now greetd.service|systemctl show display-manager.service -p Id --value|systemctl set-default multi-user.target|systemctl --no-block start getty@tty1.service"
	if got := strings.Join(f.calls, "|"); got != want {
		t.Fatalf("calls = %s", got)
	}
	if f.files[DesktopModePath] != "user-off\n" {
		t.Fatalf("mode file = %q", f.files[DesktopModePath])
	}
	for _, bad := range []string{"party", "kiosk"} {
		if err := d.SetMode(context.Background(), bad); !errors.Is(err, ErrBadMode) {
			t.Fatalf("%s mode = %v", bad, err)
		}
	}

	// The on/off switch: on is the native desktop.
	f.calls = nil
	if err := d.Set(context.Background(), true); err != nil || !strings.Contains(strings.Join(f.calls, "|"), "enable --force greetd.service") {
		t.Fatalf("Set(true) = %v, %v", err, f.calls)
	}

	// A failing step stops the switch and says which.
	f.failRun["enable --force"] = true
	if err := d.SetMode(context.Background(), ModeFull); err == nil || !strings.Contains(err.Error(), "enable --force greetd.service") {
		t.Fatalf("failure = %v", err)
	}

	d.Native = false
	if st := d.State(context.Background()); st.Available {
		t.Fatal("not native: unavailable")
	}
}

func TestSessionFromProps(t *testing.T) {
	ok := map[string]string{"Name": "sam", "User": "1000", "Type": "wayland", "Class": "user", "Remote": "no", "State": "active"}
	if s, good := SessionFromProps("3", ok); !good || s.User != "sam" || s.UID != 1000 {
		t.Fatalf("session = %+v %v", s, good)
	}
	for name, change := range map[string][2]string{
		"greeter": {"Class", "greeter"},
		"tty":     {"Type", "tty"},
		"remote":  {"Remote", "yes"},
		"root":    {"User", "0"},
		"kiosk":   {"Name", "nocap-desktop"},
		"bad":     {"Name", "../x"},
		"closing": {"State", "closing"},
	} {
		p := map[string]string{}
		for k, v := range ok {
			p[k] = v
		}
		p[change[0]] = change[1]
		if _, good := SessionFromProps("3", p); good {
			t.Errorf("%s session accepted", name)
		}
	}
}

func TestSyncSessionEnv(t *testing.T) {
	dir := t.TempDir()
	rt := filepath.Join(dir, "1000")
	_ = os.MkdirAll(rt, 0o755)
	_ = os.WriteFile(filepath.Join(rt, "wayland-0"), nil, 0o600)
	_ = os.WriteFile(filepath.Join(rt, "wayland-0.lock"), nil, 0o600)
	f := newFakeHost()
	d := f.desktop()
	d.RuntimeRoot = dir
	f.files[DesktopConfPath] = fullConf
	f.session = "Name=sam\nUser=1000\nType=wayland\nClass=user\nRemote=no\nState=active\n"
	env := "/run/nocapos/desktop.env"
	d.SyncSessionEnv(context.Background(), env)
	got := f.files[env]
	if !strings.HasPrefix(got, envMarker) || !strings.Contains(got, "USER=sam\n") || !strings.Contains(got, "WAYLAND_DISPLAY=wayland-0\n") ||
		!strings.Contains(got, "XDG_RUNTIME_DIR="+rt+"\n") {
		t.Fatalf("env = %q", got)
	}
	// A file alfad didn't write is never touched.
	f.files[env] = "USER=nocap-desktop\nWAYLAND_DISPLAY=wayland-0\n"
	d.SyncSessionEnv(context.Background(), env)
	if f.files[env] != "USER=nocap-desktop\nWAYLAND_DISPLAY=wayland-0\n" {
		t.Fatal("someone else's file overwritten")
	}
}

func TestSetINIKey(t *testing.T) {
	conf := "# settings\n[daemon]\n#Key=old\n\n[security]\n"
	got := SetINIKey(conf, "daemon", "Key", "new")
	if !strings.Contains(got, "[daemon]\nKey=new\n") || !strings.Contains(got, "[security]") || strings.Count(got, "Key=") != 1 {
		t.Fatalf("set:\n%s", got)
	}
	if got := SetINIKey("", "daemon", "Key", "x"); got != "[daemon]\nKey=x\n" {
		t.Fatalf("empty: %q", got)
	}
}

func TestGreetdAutologin(t *testing.T) {
	on := GreetdConfig("_greetd", "sam")
	if GreetdAutologin(on) != "sam" || GreetdGreeterUser(on) != "_greetd" || !strings.Contains(on, "command = \""+greeterCmd+"\"") ||
		!strings.Contains(on, "[initial_session]\ncommand = \""+sessionCmd+"\"") {
		t.Fatalf("on:\n%s", on)
	}
	off := GreetdConfig("greeter", "")
	if GreetdAutologin(off) != "" || strings.Contains(off, "initial_session") || GreetdGreeterUser(off) != "greeter" {
		t.Fatalf("off:\n%s", off)
	}
	// The user line of another section doesn't count; odd names don't either.
	if GreetdAutologin("[default_session]\nuser = \"sam\"\n") != "" || GreetdAutologin("[initial_session]\nuser = \"../x\"\n") != "" {
		t.Fatal("wrong section or name counted")
	}

	f := newFakeHost()
	d := f.desktop()
	f.files[DesktopConfPath] = fullConf
	f.files["/etc/greetd/config.toml"] = GreetdConfig("_greetd", "")
	old := LookupUID
	defer func() { LookupUID = old }()
	LookupUID = func(n string) (int, error) {
		if n == "sam" {
			return 1000, nil
		}
		return 0, errors.New("unknown user")
	}
	if err := d.SetAutologin("sam", true); err != nil {
		t.Fatal(err)
	}
	if GreetdAutologin(f.files["/etc/greetd/config.toml"]) != "sam" {
		t.Fatal("autologin not written")
	}
	if err := d.SetAutologin("admin", true); !errors.Is(err, ErrNotLinuxUser) {
		t.Fatalf("NoCapOS-only account = %v", err)
	}
	if err := d.SetAutologin("sam", false); err != nil {
		t.Fatal(err)
	}
	if g := f.files["/etc/greetd/config.toml"]; GreetdAutologin(g) != "" || GreetdGreeterUser(g) != "_greetd" {
		t.Fatalf("autologin still on: %q", g)
	}
}

const (
	samSession     = "Name=sam\nUser=1000\nType=wayland\nClass=user\nRemote=no\nState=active\n"
	greeterSession = "Name=_greetd\nUser=116\nType=tty\nClass=greeter\nRemote=no\nState=active\n"
)

func fullHost() (*fakeHost, *Desktop) {
	f := newFakeHost()
	d := f.desktop()
	f.files[DesktopConfPath] = fullConf
	f.enabled["greetd.service"], f.active["greetd.service"] = true, true
	f.tools["wayvnc"], f.tools["x11vnc"], f.tools["labwc"], f.tools["Xwayland"] = true, true, true, true
	for _, p := range []string{ShellLibDir + "/nocap-shell", ShellLibDir + "/nocap-lock", sessionCmd, greeterCmd, ShellUIDir + "/shell.html"} {
		f.files[p] = ""
	}
	f.files[sessionFilePath] = SessionDesktop()
	f.files[GreetdConfPath] = GreetdConfig("_greetd", "")
	d.SessionWait = time.Millisecond
	d.ProcRoot = "/nonexistent"
	return f, d
}

func TestScreenSessionFromProps(t *testing.T) {
	g := ParseLoginctlProps(greeterSession)
	s, ok := ScreenSessionFromProps("c1", g)
	// greetd's greeter session says "tty": it's the Wayland sign-in screen.
	if !ok || !s.Greeter || s.User != "_greetd" || s.UID != 116 || s.Type != "wayland" {
		t.Fatalf("greeter = %+v %v", s, ok)
	}
	if _, ok := SessionFromProps("c1", g); ok {
		t.Fatal("the sign-in screen isn't a person's session")
	}
	for name, change := range map[string][2]string{"root": {"User", "0"}, "mir": {"Type", "mir"}, "remote": {"Remote", "yes"}, "bad": {"Name", "../x"}} {
		p := ParseLoginctlProps(greeterSession)
		p[change[0]] = change[1]
		if _, ok := ScreenSessionFromProps("c1", p); ok {
			t.Errorf("%s greeter accepted", name)
		}
	}
	if s, ok := ScreenSessionFromProps("3", ParseLoginctlProps(samSession)); !ok || s.Greeter || s.User != "sam" {
		t.Fatalf("user = %+v", s)
	}
}

func TestFindSessionEnv(t *testing.T) {
	root := t.TempDir()
	proc := func(pid, comm string, uid int, env ...string) {
		dir := filepath.Join(root, pid)
		_ = os.MkdirAll(dir, 0o755)
		_ = os.WriteFile(filepath.Join(dir, "comm"), []byte(comm+"\n"), 0o644)
		_ = os.WriteFile(filepath.Join(dir, "status"), []byte("Name:\t"+comm+"\nUid:\t"+strconv.Itoa(uid)+"\t"+strconv.Itoa(uid)+"\t0\t0\n"), 0o644)
		_ = os.WriteFile(filepath.Join(dir, "environ"), []byte(strings.Join(env, "\x00")+"\x00"), 0o644)
	}
	proc("10", "bash", 1000, "XDG_SESSION_ID=3", "WAYLAND_DISPLAY=wayland-9")
	proc("11", "nocap-shell", 1001, "XDG_SESSION_ID=3", "WAYLAND_DISPLAY=wayland-1")
	proc("12", "labwc", 1000, "XDG_SESSION_ID=2")
	proc("13", "nocap-shell", 1000, "XDG_SESSION_ID=3", "WAYLAND_DISPLAY=wayland-0", "XDG_RUNTIME_DIR=/run/user/1000")
	_ = os.MkdirAll(filepath.Join(root, "self"), 0o755)
	env := FindSessionEnv(root, 1000, "3")
	if env["WAYLAND_DISPLAY"] != "wayland-0" || env["XDG_RUNTIME_DIR"] != "/run/user/1000" {
		t.Fatalf("env = %v", env)
	}
	// No session matches: NoCap Shell's environment before the compositor's.
	if env := FindSessionEnv(root, 1000, "9"); env["WAYLAND_DISPLAY"] != "wayland-0" {
		t.Fatalf("any session program of the account when no session matches: %v", env)
	}
	if env := FindSessionEnv(root, 1002, "3"); env != nil {
		t.Fatalf("other account: %v", env)
	}
}

// The browser window always shows the real screen: the sign-in screen when
// nobody is signed in, the person's session after. Passwords only ever
// reach programs in files, never in their arguments (which anyone on the
// machine can read in ps).
func TestRemoteViewFollowsTheScreen(t *testing.T) {
	f, d := fullHost()
	noArgv := func(pw string) {
		t.Helper()
		for _, c := range f.calls {
			if strings.Contains(c, pw) {
				t.Fatalf("password in argv: %s", c)
			}
		}
	}

	// Nobody signed in: the sign-in screen, as greetd's account.
	rt := t.TempDir()
	_ = os.MkdirAll(filepath.Join(rt, "116"), 0o755)
	_ = os.WriteFile(filepath.Join(rt, "116", "wayland-1"), nil, 0o600)
	_ = os.MkdirAll(filepath.Join(rt, "1000"), 0o755)
	_ = os.WriteFile(filepath.Join(rt, "1000", "wayland-0"), nil, 0o600)
	d.RuntimeRoot = rt
	f.session = greeterSession
	tgt, err := d.RemoteView(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if tgt.Protocol != "vnc" || tgt.Port != ScreenVNCPort || !tgt.SignIn || len(tgt.Password) != 8 {
		t.Fatalf("target = %+v", tgt)
	}
	noArgv(tgt.Password)
	joined := strings.Join(f.calls, "\n")
	for _, want := range []string{
		"systemd-run --unit=nocapos-screen --collect --quiet --property=KillMode=mixed --uid=_greetd --setenv=XDG_RUNTIME_DIR=" + filepath.ToSlash(filepath.Join(rt, "116")) + " --setenv=WAYLAND_DISPLAY=wayland-1",
		"wayvnc --config=/run/nocapos/screen/116/config --socket=/run/nocapos/screen/116/ctl.sock --max-fps=60 --unix-socket /run/nocapos/screen/116/vnc.sock",
	} {
		if !strings.Contains(joined, want) {
			t.Errorf("missing %q in:\n%s", want, joined)
		}
	}
	if len(f.proxies) != 1 || f.proxies[0] != tgt.Password+" /run/nocapos/screen/116/vnc.sock" {
		t.Fatalf("proxy = %v", f.proxies)
	}

	// Still the sign-in screen: the same server.
	f.calls = nil
	if again, err := d.RemoteView(context.Background()); err != nil || again.Password != tgt.Password {
		t.Fatalf("again = %+v, %v", again, err)
	}
	if strings.Contains(strings.Join(f.calls, "\n"), "systemd-run") {
		t.Fatal("restarted for the same session")
	}

	// Someone signs in (on the screen or through the window): the old
	// server stops, so the window reconnects to the new session.
	f.session = samSession
	f.calls = nil
	d.FollowScreen(context.Background())
	if !strings.Contains(strings.Join(f.calls, "\n"), "systemctl stop nocapos-screen.service") {
		t.Fatalf("not stopped: %v", f.calls)
	}
	tgt2, err := d.RemoteView(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if tgt2.SignIn || tgt2.Password == tgt.Password {
		t.Fatalf("new session target = %+v", tgt2)
	}
	noArgv(tgt2.Password)
	if !strings.Contains(strings.Join(f.calls, "\n"), "--uid=sam") {
		t.Fatalf("calls = %v", f.calls)
	}
	// Following a session that didn't change does nothing.
	f.calls = nil
	d.FollowScreen(context.Background())
	if strings.Contains(strings.Join(f.calls, "\n"), "stop") {
		t.Fatalf("stopped the current session's server: %v", f.calls)
	}

	// An Xorg session: x11vnc on its display, password in a file.
	f.session = "Name=sam\nUser=1000\nType=x11\nClass=user\nRemote=no\nState=active\nDisplay=:1\n"
	f.calls = nil
	tgt3, err := d.RemoteView(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if tgt3.Protocol != "vnc" || tgt3.Port != ScreenVNCPort || len(tgt3.Password) != 8 {
		t.Fatalf("x11 target = %+v", tgt3)
	}
	noArgv(tgt3.Password)
	if !strings.Contains(strings.Join(f.calls, "\n"), "x11vnc -display :1 -auth "+filepath.ToSlash(filepath.Join(rt, "1000", "Xauthority"))+" -localhost -rfbport 5906") {
		t.Fatalf("calls = %v", f.calls)
	}
	if f.files["/run/nocapos/screen/vnc.pass"] != tgt3.Password+"\n" {
		t.Fatal("vnc password file")
	}

	// Nobody on the screen for a moment (between sign-in and desktop).
	f.session = ""
	d.FollowScreen(context.Background())
	if _, err := d.RemoteView(context.Background()); !errors.Is(err, ErrScreenStarting) {
		t.Fatalf("no session = %v", err)
	}

	// Switching to another mode stops the screen server.
	f.session = samSession
	if _, err := d.RemoteView(context.Background()); err != nil {
		t.Fatal(err)
	}
	f.calls = nil
	if err := d.SetMode(context.Background(), ModeOff); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(strings.Join(f.calls, "\n"), "systemctl stop nocapos-screen.service") {
		t.Fatalf("calls = %v", f.calls)
	}
}

func TestStateShowsSignInScreen(t *testing.T) {
	f, d := fullHost()
	f.session = greeterSession
	st := d.State(context.Background())
	if !st.SignInScreen || st.SessionUser != "" || !st.Remote {
		t.Fatalf("state = %+v", st)
	}
}

// An old web full screen unit left on a machine (before the update that
// removes it) is no mode at all: the screen view needs the native desktop.
func TestKioskIsNoMode(t *testing.T) {
	f := newFakeHost()
	d := f.desktop()
	f.files["/etc/systemd/system/nocapos-desktop.service"] = "[Unit]"
	f.enabled["nocapos-desktop.service"], f.active["nocapos-desktop.service"] = true, true
	if st := d.State(context.Background()); st.Available || st.Mode != ModeOff || len(st.Modes) != 0 {
		t.Fatalf("state = %+v", st)
	}
	if _, err := d.RemoteView(context.Background()); !errors.Is(err, ErrDesktopUnavailable) {
		t.Fatalf("view = %v", err)
	}
}
