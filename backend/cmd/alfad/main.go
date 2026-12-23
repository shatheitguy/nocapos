// Command alfad is the Alfa OS system daemon: the only process with access to
// the Docker socket. It serves the REST/WebSocket API used by the Web OS.
package main

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"

	"alfaos/alfad/internal/accounts"
	"alfaos/alfad/internal/ai"
	"alfaos/alfad/internal/api"
	"alfaos/alfad/internal/appstore"
	"alfaos/alfad/internal/auth"
	"alfaos/alfad/internal/backup"
	"alfaos/alfad/internal/cloudimport"
	"alfaos/alfad/internal/config"
	"alfaos/alfad/internal/docker"
	"alfaos/alfad/internal/files"
	"alfaos/alfad/internal/hardware"
	"alfaos/alfad/internal/nativeapps"
	"alfaos/alfad/internal/netdrive"
	"alfaos/alfad/internal/osimage"
	"alfaos/alfad/internal/photos"
	"alfaos/alfad/internal/rdp"
	"alfaos/alfad/internal/removable"
	"alfaos/alfad/internal/scripts"
	"alfaos/alfad/internal/spaces"
	"alfaos/alfad/internal/stacks"
	"alfaos/alfad/internal/storage"
	"alfaos/alfad/internal/store"
	"alfaos/alfad/internal/syspkg"
	"alfaos/alfad/internal/terminal"
	"alfaos/alfad/internal/tlsutil"
	"alfaos/alfad/internal/virt"
	"alfaos/alfad/internal/vm"
	"alfaos/alfad/internal/webapps"
)

var version = "dev" // set via -ldflags "-X main.version=..."

func main() {
	cmd := "serve"
	if len(os.Args) > 1 {
		cmd = os.Args[1]
	}
	var err error
	switch cmd {
	case "serve":
		err = serve()
	case "healthcheck":
		err = healthcheck()
	case "reset-password":
		err = resetPassword(os.Args[2:])
	case "version":
		fmt.Println(version)
	case "install-brave":
		// Installers from earlier versions call this; what it installed is
		// gone, so there's nothing to do.
	default:
		fmt.Fprintf(os.Stderr, "usage: alfad [serve|healthcheck|version|reset-password <user>]\n")
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "alfad:", err)
		os.Exit(1)
	}
}

func serve() error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	log := newLogger(cfg.LogLevel)
	slog.SetDefault(log)
	log.Info("starting alfad", "version", version, "listen", cfg.ListenAddr, "data", cfg.DataDir,
		"host_proc", cfg.HostProc, "host_sys", cfg.HostSys)
	if k := virt.Kind(); k != "" {
		// Disks, the screen and the network belong to the host here.
		log.Info("running in a system container", "container", k)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if err := os.MkdirAll(cfg.DataDir, 0o750); err != nil {
		return fmt.Errorf("data dir: %w", err)
	}
	// A backup restored from Settings goes in before the database opens.
	restored, err := store.ApplyStagedRestore(cfg.DataDir)
	if err != nil {
		log.Error("restoring the backup failed; starting with the current data", "err", err)
	}
	st, err := store.Open(ctx, cfg.DataDir)
	if err != nil {
		return err
	}
	defer st.Close()
	if restored {
		// Sign-ins saved in the backup don't carry over.
		if _, err := st.RevokeAllSessions(ctx, time.Now()); err != nil {
			return fmt.Errorf("sessions after restore: %w", err)
		}
		log.Info("restored the backup chosen in Settings; everyone signs in again")
	}

	// Sessions don't survive a reboot: everyone signs in again.
	if n, err := auth.EndSessionsAfterReboot(ctx, st, auth.BootID()); err != nil {
		return fmt.Errorf("sessions: %w", err)
	} else if n > 0 {
		log.Info("machine restarted since last run; signed everyone out", "sessions", n)
	}

	secret := cfg.JWTSecret
	if secret == nil {
		if secret, err = auth.LoadOrCreateSecret(filepath.Join(cfg.DataDir, "secrets", "jwt.key")); err != nil {
			return fmt.Errorf("jwt secret: %w", err)
		}
	}

	setupToken := cfg.SetupToken
	users, err := st.CountUsers(ctx)
	if err != nil {
		return err
	}
	if users == 0 {
		if setupToken == "" {
			setupToken = randomToken()
		}
		// From this machine or its local network, setup is just a name and a
		// password; the token is only asked for from anywhere else.
		log.Warn("first-run setup required: open NoCapOS from this machine or your local network to create the administrator; from anywhere else, enter this setup token",
			"setup_token", setupToken)
	}
	svc := auth.NewService(st, auth.NewIssuer(secret, cfg.AccessTTL), auth.Options{
		RefreshTTL: cfg.RefreshTTL, SessionMaxAge: cfg.SessionMaxAge, SetupToken: setupToken,
	})

	dc, err := docker.New(cfg.DockerHost)
	if err != nil {
		return err
	}
	go func() {
		pingCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		if err := dc.Ping(pingCtx); err != nil {
			log.Warn("docker engine not reachable; container features stay disabled until it is",
				"host", cfg.DockerHost, "err", err)
			return
		}
		log.Info("connected to docker", "host", cfg.DockerHost, "api_version", dc.APIVersion())
	}()

	sampler := hardware.NewSampler(hardware.Options{
		Proc: cfg.HostProc, Sys: cfg.HostSys, Etc: cfg.HostEtc,
		DiskPaths: cfg.DiskPaths, Interval: cfg.MetricsInterval,
	}, log)
	go sampler.Run(ctx)
	go purgeTokens(ctx, st, log)

	roots := make([]files.Root, 0, len(cfg.FileRoots))
	for _, r := range cfg.FileRoots {
		roots = append(roots, files.Root{ID: r.ID, Name: r.Name, Path: r.Path})
		log.Info("storage location", "id", r.ID, "name", r.Name, "path", r.Path)
	}
	fsvc, err := files.New(roots)
	if err != nil {
		return err
	}
	// Files must never delete, move or rename NoCapOS itself: its data, the
	// folder it runs from, and (when run from a checkout) the source tree.
	fsvc.Protect(cfg.DataDir)
	if cfg.SystemRoot {
		fsvc.Protect(files.SystemTrees...)
		fsvc.ProtectPoints(files.SystemPoints...)
	}
	if exe, err := os.Executable(); err == nil {
		fsvc.Protect(filepath.Dir(exe))
	}
	if wd, err := os.Getwd(); err == nil {
		if _, err := os.Stat(filepath.Join(wd, "go.mod")); err == nil {
			fsvc.Protect(filepath.Dir(wd)) // running from backend/ in a source checkout
		}
	}

	// AI provider API keys are sealed with a key kept beside the JWT secret.
	aiKey, err := auth.LoadOrCreateSecret(filepath.Join(cfg.DataDir, "secrets", "ai.key"))
	if err != nil {
		return fmt.Errorf("ai secret: %w", err)
	}
	box, err := ai.NewSecretBox(aiKey)
	if err != nil {
		return err
	}
	aiSvc := ai.NewService(st, box, log)
	svc.SetSealer(box) // encrypt TOTP secrets with the same box

	// Who can sign in: this machine's Linux users when NoCapOS runs natively
	// as root, otherwise NoCapOS's own accounts (Docker, Windows).
	var dir accounts.Directory = accounts.NewApp(st)
	if cfg.AuthMode != "app" {
		sys, err := accounts.NewSystem()
		switch {
		case err == nil:
			svc.SetSystemAccounts(sys)
			// A fresh NoCapOS image has nobody on it: the first-run setup
			// makes the owner's account.
			svc.SetFirstAccountOnSystem(osimage.IsImage())
			dir = sys
			log.Info("accounts: signing in with this machine's Linux users")
		case cfg.AuthMode == "system":
			return fmt.Errorf("ALFA_AUTH=system: %w", err)
		default:
			log.Info("accounts: using NoCapOS accounts", "reason", err.Error())
		}
	}

	// Host terminal is offered on Linux native/host-mounted runs; off by default
	// in a container (where "host" would just be the container).
	termSvc := terminal.NewService(dc, cfg.AllowHostTerminal)
	appStreams := webapps.NewStreams(log, cfg.DataDir)
	defer appStreams.Close()
	go appStreams.Run(ctx)
	// Earlier versions' streamed web browser: removed once, where NoCapOS set it up.
	go webapps.OldBrowserCleanup(ctx, log, cfg.DataDir, func(ctx context.Context, name string) error {
		if err := dc.Ping(ctx); err != nil {
			return err
		}
		return dc.RemoveContainer(ctx, name)
	})
	// BIOS PCs: make sure the boot loader knows its boot disk before any
	// update needs it (installs that never recorded it block every update
	// once grub-pc itself is updated).
	if os.Geteuid() == 0 {
		go func() {
			var b strings.Builder
			if err := syspkg.GrubBootDiskStep().Fn(ctx, &b); err != nil {
				log.Warn("boot loader disk check", "err", err)
			} else if msg := strings.TrimSpace(b.String()); msg != "" {
				log.Info(msg)
			}
		}()
	}
	nativeApps := nativeapps.New(cfg.DataDir, appStreams)
	guacd := rdp.NewGuacd(log, dc, cfg.GuacdAddr)

	catalog, err := appstore.LoadCatalog()
	if err != nil {
		return err
	}
	appMgr := appstore.NewManager(catalog, dc, st)

	fileIndex := files.NewIndex(fsvc, ctx.Done())
	photoLib := photos.New(fsvc, fileIndex, st, cfg.DataDir, log)
	if _, err := photoLib.EnsureFolder(); err != nil {
		log.Warn("photos: no library folder", "err", err)
	}

	backups := backup.NewManager(st, box, fsvc, cfg.DataDir, log)
	go backups.RunScheduler(ctx)
	netDrives := netdrive.NewManager(st, box, fsvc, cfg.DataDir, log)
	go netDrives.Run(ctx) // reconnect saved network drives

	// Per-person spaces: homes, shared folders with permissions, app access.
	userSpaces, err := spaces.New(ctx, st, fsvc, log)
	if err != nil {
		return err
	}
	if dir.Mode() == accounts.ModeSystem {
		// Every person is a Linux user: their home is their Linux home.
		userSpaces.SetHomes(spaces.LinuxHomes{Dir: "/home", Lookup: func(name string) (string, bool) {
			a, err := dir.Lookup(context.Background(), name)
			if err != nil {
				return "", false
			}
			return a.Home, true
		}})
	}
	userSpaces.SetPeople(func(ctx context.Context) ([]spaces.Person, error) {
		list, err := dir.List(ctx)
		if err != nil {
			return nil, err
		}
		out := make([]spaces.Person, 0, len(list))
		for _, a := range list {
			out = append(out, spaces.Person{Name: a.Username, Admin: a.Role == store.RoleAdmin, Disabled: a.Disabled})
		}
		return out, nil
	})
	netDrives.UseSpaces(userSpaces, svc.CheckPassword)
	go func() {
		if err := netDrives.ApplySamba(ctx); err != nil {
			log.Warn("sharing: update samba", "err", err)
		}
	}()
	cloud := cloudimport.NewManager(st, box, fsvc, cfg.DataDir, log)
	go cloud.RunScheduler(ctx)

	// Disks and RAID. ALFA_STORAGE_DEMO=1 swaps in an in-memory machine for
	// trying the Storage app anywhere; it never touches a real disk.
	var storageBackend storage.Backend = storage.NewHost()
	storageDemo := os.Getenv("ALFA_STORAGE_DEMO") == "1"
	if storageDemo {
		storageBackend = storage.NewDemo(cfg.DataDir)
		log.Warn("storage: demo mode, showing made-up disks and pools")
	}
	storageMgr := storage.NewManager(storage.Options{Backend: storageBackend, Store: st, Files: fsvc, DataDir: cfg.DataDir, Log: log, Demo: storageDemo})
	go storageMgr.Run(ctx)

	// Virtual Desk. ALFA_VM_DEMO=1 swaps in sample machines kept in memory
	// for trying the app anywhere; it never runs a real machine.
	vmDemo := os.Getenv("ALFA_VM_DEMO") == "1"
	vmDir := vm.Dir(cfg.DataDir, vmDemo)
	var vmBackend vm.Backend = vm.NewHost(vmDir)
	if vmDemo {
		vmBackend = vm.NewDemo(vmDir)
		log.Warn("virtual desk: demo mode, showing sample virtual machines")
	}
	vms := vm.NewManager(vm.Options{Backend: vmBackend, Dir: vmDir, Log: log, Demo: vmDemo, Roots: func() []string {
		var out []string
		for _, r := range fsvc.Roots() {
			out = append(out, r.Path)
		}
		return out
	}})

	// USB drives: opened under /media/nocapos when plugged in (they show in
	// Files through the System location, so only when that's on).
	var drives *removable.Watcher
	if cfg.SystemRoot && removable.Supported() {
		drives = removable.New(log)
	}

	srv := api.New(ctx, api.Deps{
		Config: cfg, Log: log, Store: st, Auth: svc, Docker: dc, Sampler: sampler,
		Files: fsvc, AI: aiSvc, Terminal: termSvc, Streams: appStreams, Native: nativeApps, Guacd: guacd, Secrets: box, Accounts: dir, Version: version,
		Scripts: scripts.NewRunner(cfg.AllowHostTerminal), AppStore: appMgr,
		FileIndex: fileIndex,
		Photos:    photoLib,
		Backup:    backups,
		NetDrives: netDrives,
		Spaces:    userSpaces,
		Cloud:     cloud,
		Storage:   storageMgr,
		VMs:       vms,
		Removable: drives,
		Stacks:    stacks.NewManager(cfg.DataDir, cfg.DockerHost, log),
		FileJobs:  files.NewJobs(fsvc),
	})
	srv.RunNotifications(ctx)
	if dir.Mode() == accounts.ModeSystem {
		// NoCap Desktop's clipboard agent: only when the accounts are this
		// machine's Linux users, so a Linux account is the same person.
		go func() {
			if err := srv.ServeClipSocket(ctx, api.ClipSocketPath); err != nil {
				log.Warn("desktop clipboard socket not started", "path", api.ClipSocketPath, "err", err)
			}
		}()
		// NoCap Shell: the web session for whoever is signed in on the screen.
		go func() {
			if err := srv.ServeShellSocket(ctx, api.ShellSocketPath); err != nil {
				log.Warn("NoCap Shell socket not started", "path", api.ShellSocketPath, "err", err)
			}
		}()
	}
	if drives != nil {
		go drives.Run(ctx) // after api.New, which subscribes to its changes
	}
	handler := srv.Handler()
	httpSrv := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    64 << 10,
		ErrorLog:          slog.NewLogLogger(log.Handler(), slog.LevelWarn),
	}

	certFile, keyFile := cfg.TLSCert, cfg.TLSKey
	if cfg.TLSAuto {
		if certFile, keyFile, err = tlsutil.EnsureSelfSigned(filepath.Join(cfg.DataDir, "tls")); err != nil {
			return fmt.Errorf("self-signed certificate: %w", err)
		}
	}
	// Bind before announcing readiness so a busy port fails loudly and early.
	ln, err := listen(cfg, log)
	if err != nil {
		return err
	}
	// "Desktop only": other devices' connections are closed on arrival.
	ln = srv.GateListener(ln)
	errCh := make(chan error, 1)
	if certFile != "" {
		httpSrv.TLSConfig = tlsutil.ServerConfig()
		// Containers' local addresses get certificates from NoCapOS's own CA.
		httpSrv.TLSConfig.GetCertificate = srv.LocalAddressCert
		go func() { errCh <- httpSrv.ServeTLS(ln, certFile, keyFile) }()
	} else {
		go func() { errCh <- httpSrv.Serve(ln) }()
	}
	if certFile != "" && cfg.HTTPRedirectAddr != "" {
		redirect := startHTTPRedirect(cfg.HTTPRedirectAddr, ln.Addr(), srv, log)
		defer redirect.Close()
	}
	if certFile != "" && cfg.DesktopAddr != "" {
		desk := startDesktopListener(cfg.DesktopAddr, handler, log)
		defer desk.Close()
	}
	log.Info("alfad ready", "addr", ln.Addr().String(), "tls", certFile != "")

	select {
	case <-ctx.Done():
	case err := <-errCh:
		if !errors.Is(err, http.ErrServerClosed) {
			return err
		}
	}
	log.Info("shutting down")
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return httpSrv.Shutdown(shutdownCtx)
}

// startHTTPRedirect serves a plain-HTTP listener that only redirects to the
// HTTPS address, so http://nocap.local and http://<ip> open NoCapOS. A busy
// port (another web server) is logged and skipped.
func startHTTPRedirect(addr string, httpsAddr net.Addr, srv *api.Server, log *slog.Logger) *http.Server {
	port := ""
	if tcp, ok := httpsAddr.(*net.TCPAddr); ok {
		port = strconv.Itoa(tcp.Port)
	}
	rs := &http.Server{
		Addr:              addr,
		Handler:           srv.LocalOnly(srv.LocalAddresses(tlsutil.RedirectHandler(port))),
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       30 * time.Second,
		MaxHeaderBytes:    16 << 10,
		ErrorLog:          slog.NewLogLogger(log.Handler(), slog.LevelWarn),
	}
	ln, err := net.Listen("tcp", addr)
	if err == nil {
		ln = srv.GateListener(ln)
	}
	if err != nil {
		log.Warn("http redirect not started (is another web server using the port?)", "addr", addr, "err", err)
		return rs
	}
	go func() { _ = rs.Serve(ln) }()
	log.Info("redirecting http to https", "addr", addr)
	return rs
}

// startDesktopListener serves NoCapOS over plain HTTP on a loopback address
// for NoCap Desktop's browser on this machine's own screen: no certificate
// warning, and since only this machine can connect, TLS isn't weakened for
// any other device. A busy port is logged and skipped.
func startDesktopListener(addr string, handler http.Handler, log *slog.Logger) *http.Server {
	srv := &http.Server{
		Addr:              addr,
		Handler:           api.ShellCORS(api.MarkLocalDesktop(handler)),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    64 << 10,
		ErrorLog:          slog.NewLogLogger(log.Handler(), slog.LevelWarn),
	}
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		log.Warn("local desktop listener not started (is another program using the port?)", "addr", addr, "err", err)
		return srv
	}
	if tcp, ok := ln.Addr().(*net.TCPAddr); !ok || !tcp.IP.IsLoopback() {
		_ = ln.Close()
		log.Error("local desktop listener must be loopback-only; not started", "addr", ln.Addr().String())
		return srv
	}
	go func() { _ = srv.Serve(ln) }()
	log.Info("local desktop listener (this machine only)", "addr", addr)
	return srv
}

// listen binds the configured address. When the address is the built-in
// default and already taken, it tries the next 10 ports instead of failing;
// an explicit ALFA_LISTEN_ADDR is always honored exactly.
func listen(cfg *config.Config, log *slog.Logger) (net.Listener, error) {
	ln, err := net.Listen("tcp", cfg.ListenAddr)
	// On Linux the port is fixed (Traefik routes to it), so never wander there.
	if err == nil || cfg.ListenAddrExplicit || runtime.GOOS == "linux" {
		if err != nil {
			return nil, fmt.Errorf("listen on %s: %w (is another program using this port? change ALFA_LISTEN_ADDR)", cfg.ListenAddr, err)
		}
		return ln, nil
	}
	host, portStr, splitErr := net.SplitHostPort(cfg.ListenAddr)
	port, convErr := strconv.Atoi(portStr)
	if splitErr != nil || convErr != nil {
		return nil, fmt.Errorf("listen on %s: %w", cfg.ListenAddr, err)
	}
	for p := port + 1; p <= port+10; p++ {
		addr := net.JoinHostPort(host, strconv.Itoa(p))
		if l, e := net.Listen("tcp", addr); e == nil {
			log.Warn("default port is busy; using the next free port", "busy", cfg.ListenAddr, "addr", addr)
			cfg.ListenAddr = addr
			return l, nil
		}
	}
	return nil, fmt.Errorf("listen on %s: %w (ports %d-%d are busy too; set ALFA_LISTEN_ADDR)", cfg.ListenAddr, err, port+1, port+10)
}

func purgeTokens(ctx context.Context, st *store.Store, log *slog.Logger) {
	t := time.NewTicker(time.Hour)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			if n, err := st.PurgeExpiredTokens(ctx, time.Now()); err != nil {
				log.Error("purge expired tokens", "err", err)
			} else if n > 0 {
				log.Debug("purged expired refresh tokens", "count", n)
			}
			if n, err := st.PurgeAudit(ctx, time.Now().Add(-store.AuditRetention)); err != nil {
				log.Error("purge old audit entries", "err", err)
			} else if n > 0 {
				log.Debug("purged old audit entries", "count", n)
			}
			if _, err := st.PurgeSessionInfo(ctx, time.Now().Add(-store.SessionInfoRetention), time.Now()); err != nil {
				log.Error("purge old session details", "err", err)
			}
		}
	}
}

// healthcheck is used by the container HEALTHCHECK; distroless images have no curl.
func healthcheck() error {
	addr := os.Getenv("ALFA_LISTEN_ADDR")
	if addr == "" {
		addr = ":8080"
	}
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return err
	}
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
	}
	scheme := "http"
	client := &http.Client{Timeout: 3 * time.Second}
	if os.Getenv("ALFA_TLS") == "auto" || os.Getenv("ALFA_TLS_CERT") != "" {
		// Loopback probe of our own (possibly self-signed) certificate.
		scheme = "https"
		client.Transport = &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}} //nolint:gosec
	}
	resp, err := client.Get(scheme + "://" + net.JoinHostPort(host, port) + "/healthz")
	if err != nil {
		return err
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("unhealthy: HTTP %d", resp.StatusCode)
	}
	return nil
}

func newLogger(level string) *slog.Logger {
	var l slog.Level
	switch strings.ToLower(level) {
	case "debug":
		l = slog.LevelDebug
	case "warn":
		l = slog.LevelWarn
	case "error":
		l = slog.LevelError
	default:
		l = slog.LevelInfo
	}
	return slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: l}))
}

func randomToken() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	h := hex.EncodeToString(b)
	return h[0:8] + "-" + h[8:16] + "-" + h[16:24] + "-" + h[24:32]
}
