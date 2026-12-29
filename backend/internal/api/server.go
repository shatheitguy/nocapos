// Package api exposes alfad's REST and WebSocket endpoints.
package api

import (
	"alfaos/alfad/internal/appdata"
	"context"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"alfaos/alfad/internal/accounts"
	"alfaos/alfad/internal/ai"
	"alfaos/alfad/internal/appstore"
	"alfaos/alfad/internal/auth"
	"alfaos/alfad/internal/backup"
	"alfaos/alfad/internal/cloudimport"
	"alfaos/alfad/internal/config"
	"alfaos/alfad/internal/docker"
	"alfaos/alfad/internal/files"
	"alfaos/alfad/internal/hardware"
	"alfaos/alfad/internal/hostaccess"
	"alfaos/alfad/internal/imageupdates"
	"alfaos/alfad/internal/nativeapps"
	"alfaos/alfad/internal/netdrive"
	"alfaos/alfad/internal/notify"
	"alfaos/alfad/internal/photos"
	"alfaos/alfad/internal/rdp"
	"alfaos/alfad/internal/removable"
	"alfaos/alfad/internal/scripts"
	"alfaos/alfad/internal/spaces"
	"alfaos/alfad/internal/sshd"
	"alfaos/alfad/internal/stacks"
	"alfaos/alfad/internal/storage"
	"alfaos/alfad/internal/store"
	"alfaos/alfad/internal/syspkg"
	"alfaos/alfad/internal/terminal"
	"alfaos/alfad/internal/vm"
	"alfaos/alfad/internal/webaddr"
	"alfaos/alfad/internal/webapps"
	"alfaos/alfad/internal/ws"
	"alfaos/alfad/web"
)

type Deps struct {
	Config    *config.Config
	Log       *slog.Logger
	Store     *store.Store
	Auth      *auth.Service
	Docker    *docker.Client
	Sampler   *hardware.Sampler
	Files     *files.Service
	FileIndex *files.Index
	FileJobs  *files.Jobs
	AI        *ai.Service
	Terminal  *terminal.Service
	Streams   *webapps.Streams    // native Linux apps streamed into windows
	Native    *nativeapps.Service // Linux apps from Flathub
	Guacd     *rdp.Guacd
	Secrets   Sealer // seals saved passwords (nil: none are kept)
	Accounts  accounts.Directory
	Scripts   *scripts.Runner
	AppStore  *appstore.Manager
	Photos    *photos.Library
	Backup    *backup.Manager
	NetDrives *netdrive.Manager
	Spaces    *spaces.Manager
	Cloud     *cloudimport.Manager
	Stacks    *stacks.Manager
	Storage   *storage.Manager
	VMs       *vm.Manager
	Removable *removable.Watcher // USB drives (nil where they can't be followed)
	Version   string
}

type Server struct {
	Deps
	appData         *appdata.Manager      // each Docker app's data folders in Files
	imageUpdates    *imageupdates.Checker // newer images for the App Store's apps
	appMover        *appdata.Mover        // the App data folder: moving apps into it, and it
	hub             *ws.Hub
	tickets         *auth.TicketStore
	fileTickets     fileTicketStore
	terminalTickets terminalTicketStore
	rdpTickets      rdpTicketStore
	loginLimiter    *auth.Limiter
	// sensitiveLimiter: password checks by signed-in people, per account.
	sensitiveLimiter *auth.Limiter
	live             liveConns
	streamKey        []byte // signs streamed apps' cookies
	notify           *notify.Service
	crashes          *notify.CrashWatch
	ctStats          *docker.StatsSampler // Containers app's live cards
	webBook          *webaddr.Book        // admins' own web addresses for apps/containers
	pkgJobs          *syspkg.Jobs         // Packages app's background jobs
	pkgAdmin         *syspkg.Admin
	pairing          pairingState        // device pairing codes and the NoCap ID
	discovery        discoveryState      // what mDNS and Bluetooth tell phones nearby
	localGate        *hostaccess.Gate    // "Let other devices open NoCapOS" switch
	desktop          *hostaccess.Desktop // NoCap Desktop on this machine's screen
	agents           agentsState         // NoCap MCP: approvals and the screen
	linkOnce         sync.Once
	linkSync         *linkHub           // NoCap Link: phone notifications, clipboard, events
	sessions         sessionFeed        // sign-in alerts and session list changes, live
	linkFeed         linkFeed           // the person's phones changed, or handed a link over
	mirror           mirrorState        // phone mirroring: rooms and viewer tickets
	shield           *shieldState       // Shield: firewall (ufw) and DNS blocker
	ssh              *sshd.Manager      // remote login (SSH): the switch and people's keys
	localAddr        *localAddrState    // containers' local addresses (*.nocap.local)
	dockerUsageCache usageCache         // Docker's disk usage, briefly cached
	pulls            pullJobs           // image downloads in progress
	dohS             dohState           // Shield on the phone: DNS-over-HTTPS for linked devices
	osImg            *osState           // image install: whole-system updates (nil on a script install)
	noteFeed         noteFeed           // Sticky Notes changes and reminders, live
	prefsFeed        prefsFeed          // a person's preferences changed in one of their windows
	squad            squadState         // Your Squad: link requests between servers, and from phones
	failover         failoverState      // failover pair: keeping a linked server in sync
	failoverFiles    failoverFilesState // and its files (failover_files.go)
	failoverTake     takeoverState      // and taking over (failover_takeover.go)
	screen           screenState        // the Screen app: streams and who's watching
}

// New builds the API server. ctx bounds the lifetime of WebSocket feeds.
func New(ctx context.Context, d Deps) *Server {
	s := &Server{
		Deps:    d,
		tickets: auth.NewTicketStore(30 * time.Second),
		// 5 attempts burst, then one every 12s per client IP.
		loginLimiter:     auth.NewLimiter(12*time.Second, 5),
		sensitiveLimiter: auth.NewLimiter(12*time.Second, 5),
		streamKey:        randomKey(32),
	}
	s.hub = ws.NewHub(ctx, s.resolveTopic, d.Log)
	s.notify = notify.New(d.Store, d.Log)
	s.notify.OnAdd(s.link().noticeAdded) // wakes phones' long-polls
	s.crashes = notify.NewCrashWatch()
	s.ctStats = docker.NewStatsSampler(d.Docker)
	if d.Docker != nil && d.Files != nil {
		s.appData = appdata.New(d.Docker, d.Files.Protected)
		d.Files.AddResolver(s.appData.Resolve)
	}
	s.setupAppData()
	s.webBook = webaddr.NewBook(d.Store)
	s.pkgJobs = syspkg.NewJobs()
	s.pkgAdmin = syspkg.NewAdmin()
	s.localGate = hostaccess.NewGate(d.Config.DataDir)
	s.desktop = hostaccess.NewDesktop(hostSwitchesNative(), d.Config.DataDir)
	if s.desktop.Native {
		// The full desktop: tell native apps who is signed in on the screen.
		go s.desktop.WatchSession(ctx, hostaccess.DesktopEnvFile)
	}
	if d.AppStore != nil {
		s.crashes.Busy = d.AppStore.Busy
	}
	if d.Storage != nil {
		d.Storage.InUse = s.storageInUse
		d.Storage.OnTestDone = s.notifyTestDone
	}
	if d.Removable != nil {
		d.Removable.SetOnChange(s.notifyDrives)
	}
	s.shield = newShield(ctx, d.Config.DataDir, d.Log, s.shieldReverted)
	s.ssh = sshd.New(d.Config.DataDir, hostSwitchesNative())
	s.initLocalAddresses(ctx)
	// NoCap Link: phones find this server nearby (_nocap._tcp).
	go s.advertiseLink(ctx)
	go s.advertiseBLE(ctx) // and over Bluetooth (link_discovery.go)
	s.versionSince()       // note when this version first ran (stale update results go by it)
	s.initOSImage(ctx)     // image install: Glow Up updates the whole system (os_update_handlers.go)
	if d.Store != nil {
		go s.notesLoop(ctx)         // Sticky Notes reminders and old trash
		go s.failoverLoop(ctx)      // a failover pair's sync (failover.go)
		go s.failoverFilesLoop(ctx) // and its files (failover_files.go)
	}
	return s
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()

	mux.HandleFunc("GET /healthz", s.healthz)

	// Auth
	mux.HandleFunc("GET /api/v1/auth/status", s.authStatus)
	mux.HandleFunc("POST /api/v1/auth/setup", s.authSetup)
	mux.HandleFunc("POST /api/v1/auth/login", s.authLogin)
	mux.HandleFunc("POST /api/v1/auth/login/totp", s.authLoginTOTP)
	mux.HandleFunc("POST /api/v1/auth/refresh", s.authRefresh)
	mux.HandleFunc("POST /api/v1/auth/logout", s.authLogout)
	mux.Handle("GET /api/v1/auth/me", s.authed(s.authMe))
	mux.HandleFunc("POST /api/v1/auth/reset", s.authReset) // removed: answers 410
	mux.Handle("POST /api/v1/auth/password", s.authed(s.changePassword))
	mux.Handle("GET /api/v1/auth/totp", s.authed(s.totpStatus))
	mux.Handle("POST /api/v1/auth/totp/setup", s.authed(s.totpSetup))
	mux.Handle("POST /api/v1/auth/totp/enable", s.authed(s.totpEnable))
	mux.Handle("POST /api/v1/auth/totp/disable", s.authed(s.totpDisable))
	mux.Handle("GET /api/v1/auth/avatar", s.authed(s.avatarGet))
	mux.Handle("PUT /api/v1/auth/avatar", s.authed(s.avatarPut))
	mux.Handle("DELETE /api/v1/auth/avatar", s.authed(s.avatarDelete))

	// Devices: phones link with a 6-digit code, then use their own token.
	mux.HandleFunc("GET /api/v1/pair/info", s.pairInfo)
	mux.HandleFunc("POST /api/v1/pair/claim", s.pairClaim) // rate-limited per client
	mux.Handle("POST /api/v1/devices/pair-code", s.authed(s.devicesPairCode))
	mux.Handle("POST /api/v1/devices/link-self", s.authed(s.devicesLinkSelf)) // the phone that just signed in (setting up a new server)
	// Finding NoCap servers: other ones on this network; this one over Bluetooth.
	mux.Handle("GET /api/v1/link/discover", s.authed(s.linkDiscover))
	mux.Handle("GET /api/v1/link/bluetooth", s.admin(s.linkBluetoothGet))
	mux.Handle("PUT /api/v1/link/bluetooth", s.admin(s.linkBluetoothPut))
	// Your Squad: linking with other NoCap servers; phones asking to link.
	s.squadRoutes(mux)
	s.failoverRoutes(mux) // and keeping one in sync as a failover pair
	mux.Handle("GET /api/v1/devices", s.authed(s.devicesList))
	mux.Handle("DELETE /api/v1/devices/{id}", s.authed(s.devicesRevoke))
	mux.Handle("PATCH /api/v1/devices/{id}", s.authed(s.devicesRename))
	mux.Handle("GET /api/v1/devices/limits", s.authed(s.devicesLimits))
	mux.Handle("PUT /api/v1/devices/limits", s.admin(s.devicesSetDefaultLimit))
	mux.Handle("PUT /api/v1/devices/limits/{user}", s.admin(s.devicesSetUserLimit))
	mux.Handle("GET /api/v1/device/me", s.device(s.deviceMe))
	mux.Handle("GET /api/v1/device/apps", s.device(s.deviceApps))
	mux.Handle("POST /api/v1/device/heartbeat", s.device(s.deviceHeartbeat))
	mux.Handle("POST /api/v1/device/session", s.device(s.deviceSession))
	mux.HandleFunc("POST /api/v1/auth/link", s.authLink) // NoCap Link web sign-in ticket, rate-limited
	// More for the NoCap OS app: summary, look, Files, Send to NoCap,
	// home-screen backup, notifications, unlink, NoCap AI.
	s.deviceRoutes(mux)
	s.mirrorRoutes(mux)
	s.receivedRoutes(mux)
	s.linkRoutes(mux)  // NoCap Link sync, NoCap OS's side
	s.notesRoutes(mux) // Sticky Notes, on the web and the phone
	// Where each account is signed in; sign-in alerts; ending sessions.
	s.sessionRoutes(mux)

	// Real-time
	mux.Handle("POST /api/v1/ws/ticket", s.authed(s.wsTicket))
	mux.HandleFunc("GET /ws", s.wsConnect)

	// System
	mux.Handle("GET /api/v1/system/info", s.authed(s.systemInfo))
	mux.Handle("GET /api/v1/system/metrics", s.authed(s.systemMetrics))
	mux.Handle("GET /api/v1/system/backup", s.admin(s.systemBackup))
	mux.Handle("GET /api/v1/system/restore", s.admin(s.systemRestoreStatus))
	mux.Handle("POST /api/v1/system/restore", s.admin(s.systemRestore))
	mux.Handle("DELETE /api/v1/system/restore", s.admin(s.systemRestoreCancel))
	mux.Handle("GET /api/v1/system/logs", s.admin(s.systemLogs))
	mux.Handle("GET /api/v1/system/update", s.admin(s.systemUpdate))
	mux.Handle("GET /api/v1/system/update/run", s.admin(s.systemUpdateRunStatus))
	mux.Handle("POST /api/v1/system/update/run", s.admin(s.systemUpdateRun))
	mux.Handle("GET /api/v1/system/update/packages", s.admin(s.sysPkgUpdates))
	mux.Handle("POST /api/v1/system/update/packages/refresh", s.admin(s.sysPkgRefresh))
	mux.Handle("POST /api/v1/system/update/packages/install", s.admin(s.sysPkgInstall))
	mux.Handle("POST /api/v1/system/update/packages/repair", s.admin(s.sysPkgRepair))
	mux.Handle("GET /api/v1/system/update/all", s.admin(s.systemUpdateAllStatus))
	mux.Handle("POST /api/v1/system/update/all", s.admin(s.systemUpdateAll))
	// Image installs: the whole system updates as one image (A/B).
	mux.Handle("GET /api/v1/system/os", s.admin(s.osGet))
	mux.Handle("POST /api/v1/system/os/install", s.admin(s.osInstall))
	mux.Handle("POST /api/v1/system/os/restart", s.admin(s.osRestart))
	mux.Handle("POST /api/v1/system/os/dismiss", s.admin(s.osDismiss))
	mux.Handle("GET /api/v1/system/os/report", s.admin(s.osReport))
	mux.Handle("PUT /api/v1/system/os/settings", s.admin(s.osSettingsSet))
	// Host control: network radios and power (admin only, audited).
	mux.Handle("GET /api/v1/system/network", s.admin(s.networkState))
	mux.Handle("POST /api/v1/system/network", s.admin(s.networkSet))
	mux.Handle("GET /api/v1/system/wifi", s.admin(s.wifiList))
	mux.Handle("POST /api/v1/system/wifi/connect", s.admin(s.wifiConnect))
	mux.Handle("POST /api/v1/system/wifi/disconnect", s.admin(s.wifiDisconnect))
	s.wifiRoutes(mux)
	mux.Handle("POST /api/v1/system/network/ipv4", s.admin(s.ipv4Set))
	mux.Handle("POST /api/v1/system/network/ipv4/keep", s.admin(s.ipv4Keep))
	mux.Handle("POST /api/v1/system/network/ipv4/revert", s.admin(s.ipv4Revert))
	mux.Handle("POST /api/v1/system/network/ip", s.admin(s.ipSet))
	mux.HandleFunc("POST /api/v1/system/network/confirm", s.ipConfirm) // authorized by the change's token
	mux.Handle("GET /api/v1/system/timezone", s.admin(s.timezoneGet))
	mux.Handle("PUT /api/v1/system/timezone", s.admin(s.timezoneSet))
	mux.Handle("GET /api/v1/setup/machine", s.admin(s.setupMachineGet))
	mux.Handle("POST /api/v1/setup/machine/done", s.admin(s.setupMachineDone))
	mux.Handle("GET /api/v1/system/power", s.authed(s.powerInfo))
	mux.Handle("PUT /api/v1/system/hostname", s.admin(s.hostnameSet))
	// This machine itself: NoCap Desktop on its screen, and whether other
	// devices may open NoCapOS (admin only, audited).
	mux.Handle("GET /api/v1/system/host-access", s.admin(s.hostAccessGet))
	mux.Handle("PUT /api/v1/system/remote-access", s.admin(s.remoteAccessSet))
	// Remote login (SSH): the switch (admin) and each person's keys.
	s.sshRoutes(mux)
	mux.Handle("PUT /api/v1/system/usage", s.admin(s.usageSet))
	mux.Handle("PUT /api/v1/system/desktop", s.admin(s.desktopSet))
	mux.Handle("PUT /api/v1/system/desktop/autologin", s.admin(s.desktopAutologinSet))
	mux.Handle("PUT /api/v1/system/boot-details", s.admin(s.bootDetailsSet))
	// The NoCap Desktop window: the screen itself, through the Remote Desktop engine.
	mux.Handle("POST /api/v1/system/desktop/view", s.admin(s.desktopView))
	// The Screen app: the screen live in the browser (screen_handlers.go).
	s.screenRoutes(mux)
	// Is NoCap Desktop really on the screen: repair it, read its diagnostics.
	mux.Handle("POST /api/v1/system/desktop/repair", s.admin(s.desktopRepair))
	mux.Handle("GET /api/v1/system/desktop/diagnostics", s.admin(s.desktopDiagnostics))
	mux.Handle("GET /api/v1/system/desktop/old-desktop", s.admin(s.oldDesktopGet))
	mux.Handle("POST /api/v1/system/desktop/old-desktop", s.admin(s.oldDesktopSet))

	// Users & roles (admin). Real Linux accounts on native Linux installs.
	mux.Handle("GET /api/v1/users", s.admin(s.usersList))
	mux.Handle("POST /api/v1/users", s.admin(s.usersCreate))
	mux.Handle("PATCH /api/v1/users/{name}", s.admin(s.usersUpdate))
	mux.Handle("DELETE /api/v1/users/{name}", s.admin(s.usersDelete))
	mux.Handle("GET /api/v1/users/{name}/avatar", s.admin(s.userAvatarGet))
	// Groups of people (admin, audited).
	mux.Handle("GET /api/v1/groups", s.admin(s.groupsList))
	mux.Handle("POST /api/v1/groups", s.admin(s.groupsCreate))
	mux.Handle("PUT /api/v1/groups/{id}", s.admin(s.groupsUpdate))
	mux.Handle("DELETE /api/v1/groups/{id}", s.admin(s.groupsDelete))
	// Each person's shared folders and apps (admin, audited).
	mux.Handle("GET /api/v1/users/{name}/spaces", s.admin(s.userSpaces))
	mux.Handle("PUT /api/v1/users/{name}/folders/{id}", s.admin(s.userFolderPerm))
	mux.Handle("PUT /api/v1/users/{name}/apps/{app}", s.admin(s.userAppAccess))
	// Your own desktop preferences, so they follow you between browsers.
	mux.Handle("GET /api/v1/me/prefs", s.authed(s.prefsGet))
	mux.Handle("PUT /api/v1/me/prefs", s.authed(s.prefsPut))
	mux.Handle("POST /api/v1/system/power", s.admin(s.powerAction))

	// Containers (admin only: controlling containers is root-equivalent)
	mux.Handle("GET /api/v1/containers", s.admin(s.listContainers))
	mux.Handle("GET /api/v1/containers/stats", s.admin(s.containerStats))
	mux.Handle("PUT /api/v1/containers/{id}/web-address", s.admin(s.containerWebAddress))
	mux.Handle("PUT /api/v1/appstore/{id}/web-address", s.admin(s.appWebAddress))
	mux.Handle("GET /api/v1/containers/{id}", s.admin(s.inspectContainer))
	mux.Handle("POST /api/v1/containers/{id}/{action}", s.admin(s.containerAction))
	mux.Handle("POST /api/v1/containers", s.admin(s.containerCreate))
	mux.Handle("GET /api/v1/containers/{id}/spec", s.admin(s.containerSpec))
	mux.Handle("PUT /api/v1/containers/{id}/spec", s.admin(s.containerEdit))
	mux.Handle("DELETE /api/v1/containers/{id}", s.admin(s.containerRemove))
	mux.Handle("GET /api/v1/docker/networks", s.admin(s.dockerNetworks))
	mux.Handle("POST /api/v1/docker/networks", s.admin(s.dockerNetworkCreate))
	mux.Handle("DELETE /api/v1/docker/networks/{name}", s.admin(s.dockerNetworkDelete))
	mux.Handle("GET /api/v1/docker/volumes", s.admin(s.dockerVolumes))
	mux.Handle("GET /api/v1/docker/hostpath", s.admin(s.dockerHostPath))
	mux.Handle("POST /api/v1/docker/compose/install", s.admin(s.installCompose))
	mux.Handle("GET /api/v1/stacks", s.admin(s.listStacks))
	mux.Handle("POST /api/v1/stacks", s.admin(s.createStack))
	mux.Handle("GET /api/v1/stacks/{name}", s.admin(s.getStack))
	mux.Handle("PUT /api/v1/stacks/{name}", s.admin(s.updateStack))
	mux.Handle("DELETE /api/v1/stacks/{name}", s.admin(s.deleteStack))
	mux.Handle("GET /api/v1/stacks/{name}/logs", s.admin(s.stackLogs))
	mux.Handle("POST /api/v1/stacks/{name}/{action}", s.admin(s.stackAction))
	mux.Handle("GET /api/v1/images", s.admin(s.listImages))
	s.containerExtraRoutes(mux)

	// App Store: one-click installs (admin, audited).
	// Everyone may list the installed apps they're allowed to use (filtered).
	mux.Handle("GET /api/v1/appstore", s.authed(s.appstoreList))
	mux.Handle("GET /api/v1/appstore/access", s.admin(s.appAccessList))
	mux.Handle("PUT /api/v1/appstore/{id}/access", s.admin(s.appAccessSet))
	mux.Handle("GET /api/v1/appstore/jobs/{job}", s.admin(s.appstoreJob))
	mux.Handle("GET /api/v1/appstore/templates/{id}", s.admin(s.appstoreTemplate))
	mux.Handle("POST /api/v1/appstore/{id}/{action}", s.admin(s.appstoreAction))
	mux.Handle("GET /api/v1/appstore/updates", s.admin(s.appImageUpdatesGet))
	mux.Handle("PUT /api/v1/appstore/updates", s.admin(s.appImageUpdatesSet))
	mux.Handle("POST /api/v1/appstore/updates/check", s.admin(s.appImageUpdatesCheck))

	// Quick Script Launcher: saved scripts run on the host (admin, audited).
	mux.Handle("GET /api/v1/scripts", s.admin(s.scriptsList))
	mux.Handle("POST /api/v1/scripts", s.admin(s.scriptsCreate))
	mux.Handle("PUT /api/v1/scripts/{id}", s.admin(s.scriptsUpdate))
	mux.Handle("DELETE /api/v1/scripts/{id}", s.admin(s.scriptsDelete))
	mux.Handle("POST /api/v1/scripts/{id}/run", s.admin(s.scriptsRun))
	mux.Handle("GET /api/v1/scripts/runs/{run}", s.admin(s.scriptsRunGet))
	mux.Handle("POST /api/v1/scripts/runs/{run}/cancel", s.admin(s.scriptsRunCancel))

	// Terminal: PTY shells into containers / the host (admin only). The WS is
	// authorized by a single-use ticket since it can't carry a bearer header.
	mux.Handle("GET /api/v1/terminal/info", s.admin(s.terminalInfo))
	mux.Handle("POST /api/v1/terminal/ticket", s.admin(s.terminalTicket))
	mux.HandleFunc("GET /ws/terminal", s.terminalConnect)

	// Remote Desktop: real RDP through guacd. Credentials ride in a single-use
	// ticket; the WebSocket speaks the Guacamole protocol (admin only).
	mux.Handle("GET /api/v1/rdp/status", s.admin(s.rdpStatus))
	mux.Handle("POST /api/v1/rdp/ticket", s.admin(s.rdpTicket))
	mux.HandleFunc("GET /ws/rdp", s.rdpConnect)
	s.rdpSavedRoutes(mux)

	// Files: everyone with the desktop. Admins see every location; others
	// their home and the shared folders they may use (checked per request).
	mux.Handle("GET /api/v1/files/roots", s.authed(s.filesRoots))
	mux.Handle("GET /api/v1/files/list", s.authed(s.filesList))
	mux.Handle("GET /api/v1/files/search", s.authed(s.filesSearch))
	mux.Handle("POST /api/v1/files/conflicts", s.authed(s.filesConflicts))
	mux.Handle("GET /api/v1/files/jobs", s.authed(s.filesJobs))
	mux.Handle("GET /api/v1/files/jobs/{id}", s.authed(s.filesJob))
	mux.Handle("POST /api/v1/files/jobs/{id}/cancel", s.authed(s.filesJobCancel))
	mux.Handle("GET /api/v1/files/text", s.authed(s.filesReadText))
	// Save, mkdir, rename and delete update the search index in place.
	mux.Handle("PUT /api/v1/files/text", s.authed(s.filesWriteText))
	mux.Handle("POST /api/v1/files/mkdir", s.authed(s.filesMkdir))
	mux.Handle("POST /api/v1/files/rename", s.authed(s.filesRename))
	mux.Handle("POST /api/v1/files/delete", s.authed(s.filesDelete))
	mux.Handle("POST /api/v1/files/transfer", s.authed(s.touchIndex(s.filesTransfer)))
	mux.Handle("POST /api/v1/files/upload", s.authed(s.touchIndex(s.filesUpload)))
	mux.Handle("POST /api/v1/files/ticket", s.authed(s.filesTicket))
	mux.Handle("POST /api/v1/files/local", s.authed(s.filesLocal))
	mux.Handle("GET /api/v1/files/recent", s.authed(s.filesRecent))
	mux.Handle("GET /api/v1/files/favorites", s.authed(s.filesFavorites))
	mux.Handle("PUT /api/v1/files/favorites", s.authed(s.filesSetFavorites))
	mux.Handle("GET /api/v1/files/external", s.authed(s.filesExternal))
	mux.Handle("GET /api/v1/files/appdata", s.admin(s.filesAppData))
	mux.Handle("GET /api/v1/appdata", s.admin(s.appDataOverview))
	mux.Handle("POST /api/v1/appdata/move", s.admin(s.appDataMove))
	mux.Handle("GET /api/v1/appdata/job", s.admin(s.appDataJob))
	mux.Handle("POST /api/v1/appdata/root", s.admin(s.appDataSetRoot))
	mux.Handle("POST /api/v1/appdata/root/old", s.admin(s.appDataOldRoot))
	mux.Handle("GET /api/v1/appdata/old-volumes", s.admin(s.appDataOldVolumes))
	mux.Handle("POST /api/v1/appdata/old-volumes/remove", s.admin(s.appDataRemoveOldVolumes))
	mux.Handle("PUT /api/v1/appdata/share", s.admin(s.appDataShare))
	mux.Handle("GET /api/v1/appdata/suggest", s.admin(s.appDataSuggest))
	mux.Handle("POST /api/v1/files/external/eject", s.admin(s.filesEject))
	mux.Handle("POST /api/v1/files/compress", s.authed(s.filesCompress))
	mux.Handle("POST /api/v1/files/extract", s.authed(s.filesExtract))
	mux.HandleFunc("GET /api/v1/files/raw", s.filesRaw) // authorized by a scoped ticket

	mux.Handle("GET /api/v1/cloud", s.admin(s.cloudOverview))
	mux.Handle("POST /api/v1/cloud/install", s.admin(s.cloudInstall))
	mux.Handle("POST /api/v1/cloud/accounts", s.admin(s.cloudAddAccount))
	mux.Handle("POST /api/v1/cloud/signin/start", s.admin(s.cloudSignInStart))
	mux.Handle("POST /api/v1/cloud/signin/finish", s.admin(s.cloudSignInFinish))
	mux.Handle("DELETE /api/v1/cloud/accounts/{id}", s.admin(s.cloudDeleteAccount))
	mux.Handle("GET /api/v1/cloud/accounts/{id}/folders", s.admin(s.cloudFolders))
	mux.Handle("POST /api/v1/cloud/imports", s.admin(s.cloudSaveImport))
	mux.Handle("PUT /api/v1/cloud/imports/{id}", s.admin(s.cloudSaveImport))
	mux.Handle("DELETE /api/v1/cloud/imports/{id}", s.admin(s.cloudDeleteImport))
	mux.Handle("POST /api/v1/cloud/imports/{id}/run", s.admin(s.cloudRunImport))
	mux.Handle("GET /api/v1/cloud/jobs/{job}", s.admin(s.cloudJob))
	mux.Handle("POST /api/v1/cloud/jobs/{job}/cancel", s.admin(s.cloudCancel))
	s.cloudMountRoutes(mux)

	mux.Handle("GET /api/v1/netdrives", s.admin(s.netOverview))
	mux.Handle("POST /api/v1/netdrives", s.admin(s.netAdd))
	mux.Handle("POST /api/v1/netdrives/install", s.admin(s.netInstall))
	mux.Handle("GET /api/v1/netdrives/exports", s.admin(s.netExports))
	mux.Handle("GET /api/v1/netdrives/discover", s.admin(s.netDiscover))
	mux.Handle("GET /api/v1/netdrives/shares", s.admin(s.netServerShares))
	mux.Handle("POST /api/v1/netdrives/{id}/{action}", s.admin(s.netConnect))
	mux.Handle("PATCH /api/v1/netdrives/{id}", s.admin(s.netUpdate))
	mux.Handle("DELETE /api/v1/netdrives/{id}", s.admin(s.netDelete))
	// Shared folders with per-person permissions (admin, audited).
	mux.Handle("GET /api/v1/shares", s.admin(s.sharesList))
	mux.Handle("POST /api/v1/shares", s.admin(s.sharesCreate))
	mux.Handle("PUT /api/v1/shares/settings", s.admin(s.sharesSettings))
	mux.Handle("PATCH /api/v1/shares/{id}", s.admin(s.sharesUpdate))
	mux.Handle("DELETE /api/v1/shares/{id}", s.admin(s.sharesDelete))
	mux.Handle("PUT /api/v1/shares/{id}/permissions", s.admin(s.sharesPermissions))
	mux.Handle("PUT /api/v1/sharing/password", s.admin(s.sharePassword))
	mux.Handle("PUT /api/v1/sharing", s.admin(s.shareProtocols))
	mux.Handle("GET /api/v1/sharing/health", s.admin(s.shareHealth))
	mux.Handle("POST /api/v1/sharing/health/fix", s.admin(s.shareFix))
	mux.Handle("GET /api/v1/sharing/me", s.authed(s.mySMB))
	mux.Handle("POST /api/v1/sharing/me", s.authed(s.mySMBEnable))
	mux.Handle("POST /api/v1/sharing/shares", s.admin(s.shareAdd))
	mux.Handle("PATCH /api/v1/sharing/shares/{id}", s.admin(s.shareUpdate))
	mux.Handle("DELETE /api/v1/sharing/shares/{id}", s.admin(s.shareDelete))
	// WebDAV for other devices: its own Basic-auth sharing account (any method).
	dav := s.NetDrives.DAVHandler(func(r *http.Request) string { return clientIP(r, s.Config.TrustedProxies) })
	mux.Handle(netdrive.DAVPrefix+"/", dav)
	mux.Handle(netdrive.DAVPrefix, http.RedirectHandler(netdrive.DAVPrefix+"/", http.StatusMovedPermanently))

	mux.Handle("GET /api/v1/backup", s.admin(s.backupOverview))
	mux.Handle("POST /api/v1/backup/install", s.admin(s.backupInstall))
	mux.Handle("POST /api/v1/backup/repos", s.admin(s.backupAddRepo))
	mux.Handle("DELETE /api/v1/backup/repos/{id}", s.admin(s.backupDeleteRepo))
	mux.Handle("POST /api/v1/backup/repos/{id}/key", s.admin(s.backupRepoKey))
	mux.Handle("POST /api/v1/backup/plans", s.admin(s.backupSavePlan))
	mux.Handle("PUT /api/v1/backup/plans/{id}", s.admin(s.backupSavePlan))
	mux.Handle("DELETE /api/v1/backup/plans/{id}", s.admin(s.backupDeletePlan))
	mux.Handle("POST /api/v1/backup/plans/{id}/run", s.admin(s.backupRunPlan))
	mux.Handle("GET /api/v1/backup/plans/{id}/snapshots", s.admin(s.backupSnapshots))
	mux.Handle("GET /api/v1/backup/plans/{id}/snapshots/{snap}/ls", s.admin(s.backupBrowse))
	mux.Handle("GET /api/v1/backup/plans/{id}/snapshots/{snap}/dump", s.admin(s.backupDump))
	mux.Handle("POST /api/v1/backup/restore", s.admin(s.touchIndex(s.backupRestore)))
	mux.Handle("GET /api/v1/backup/jobs/{job}", s.admin(s.backupJob))
	mux.Handle("POST /api/v1/backup/jobs/{job}/cancel", s.admin(s.backupCancel))

	mux.Handle("GET /api/v1/photos", s.authed(s.photosList))
	mux.Handle("POST /api/v1/photos/tickets", s.authed(s.photosTickets))
	mux.HandleFunc("GET /api/v1/photos/thumb", s.photosThumb) // authorized by a Photos ticket
	mux.Handle("POST /api/v1/photos/favorite", s.authed(s.photosFavorite))
	mux.Handle("POST /api/v1/photos/delete", s.authed(s.touchIndex(s.photosDelete)))
	mux.Handle("GET /api/v1/photos/albums", s.authed(s.photosAlbums))
	mux.Handle("POST /api/v1/photos/albums", s.authed(s.photosAlbumCreate))
	mux.Handle("PATCH /api/v1/photos/albums/{id}", s.authed(s.photosAlbumRename))
	mux.Handle("DELETE /api/v1/photos/albums/{id}", s.authed(s.photosAlbumDelete))
	mux.Handle("POST /api/v1/photos/albums/{id}/items", s.authed(s.photosAlbumItems))
	mux.Handle("PUT /api/v1/photos/albums/{id}/cover", s.authed(s.photosAlbumCover))
	mux.Handle("GET /api/v1/photos/info", s.authed(s.photosInfo))
	mux.Handle("POST /api/v1/photos/rotate", s.authed(s.touchIndex(s.photosRotate)))
	mux.Handle("GET /api/v1/photos/trash", s.authed(s.photosTrash))
	mux.Handle("POST /api/v1/photos/trash/restore", s.authed(s.touchIndex(s.photosRestore)))
	mux.Handle("POST /api/v1/photos/trash/purge", s.authed(s.touchIndex(s.photosPurge)))

	// AI Assistant. Providers hold API keys, so configuring them is admin-only;
	// chatting and personal memory are per-user.
	mux.Handle("GET /api/v1/ai/providers", s.authed(s.aiListProviders))
	mux.Handle("POST /api/v1/ai/providers", s.admin(s.aiCreateProvider))
	mux.Handle("PUT /api/v1/ai/providers/{id}", s.admin(s.aiUpdateProvider))
	mux.Handle("DELETE /api/v1/ai/providers/{id}", s.admin(s.aiDeleteProvider))
	mux.Handle("GET /api/v1/ai/models", s.authed(s.aiModels))
	mux.Handle("GET /api/v1/ai/running", s.authed(s.aiRunning))
	mux.Handle("POST /api/v1/ai/load", s.admin(s.aiLoadModel))
	mux.Handle("POST /api/v1/ai/unload", s.admin(s.aiUnloadModel))

	mux.Handle("GET /api/v1/ai/conversations", s.authed(s.aiListConversations))
	mux.Handle("POST /api/v1/ai/conversations", s.authed(s.aiCreateConversation))
	mux.Handle("GET /api/v1/ai/conversations/{id}", s.authed(s.aiGetConversation))
	mux.Handle("PATCH /api/v1/ai/conversations/{id}", s.authed(s.aiPatchConversation))
	mux.Handle("DELETE /api/v1/ai/conversations/{id}", s.authed(s.aiDeleteConversation))
	mux.Handle("POST /api/v1/ai/conversations/{id}/send", s.authed(s.aiSend))
	mux.Handle("DELETE /api/v1/ai/conversations/{id}/messages/{msg}", s.authed(s.aiDeleteMessagesFrom))

	mux.Handle("GET /api/v1/ai/memory", s.authed(s.aiListMemory))
	mux.Handle("POST /api/v1/ai/memory", s.authed(s.aiAddMemory))
	mux.Handle("PUT /api/v1/ai/memory/{id}", s.authed(s.aiUpdateMemory))
	mux.Handle("DELETE /api/v1/ai/memory/{id}", s.authed(s.aiDeleteMemory))
	mux.Handle("PUT /api/v1/ai/memory-enabled", s.authed(s.aiSetMemoryEnabled))

	// Storage: disks, SMART, ZFS pools, datasets and snapshots (admin, audited).
	s.storageRoutes(mux)

	// Virtual Desk: virtual machines (admin, audited).
	s.vmRoutes(mux)

	// Notification Center (admin).
	s.notifyRoutes(mux)

	// Packages: the host's system packages (admin, audited).
	s.packageRoutes(mux)

	// Linux apps from Flathub: install (admin, audited), open (everyone).
	s.nativeRoutes(mux)

	// NoCap MCP for AI agents (/mcp) and Settings → AI Agents.
	s.agentRoutes(mux)

	// Shield: firewall and DNS ad blocker (admin, audited).
	s.shieldRoutes(mux)
	s.dohRoutes(mux) // and DNS-over-HTTPS for linked phones (/dns-query)

	// Everything else: JSON 404 under /api, the embedded UI for GET/HEAD.
	// A single catch-all avoids "GET /" vs "/api/" pattern conflicts.
	ui := staticHandler(web.Assets())
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasPrefix(r.URL.Path, "/api/"):
			writeError(w, http.StatusNotFound, "not_found", "no such endpoint")
		case r.Method == http.MethodGet || r.Method == http.MethodHead:
			ui.ServeHTTP(w, r)
		default:
			writeError(w, http.StatusMethodNotAllowed, "method_not_allowed", "method not allowed")
		}
	})

	// localOnly comes first so a device that's kept out reaches nothing.
	// Local addresses (<container>.nocap.local) go to their containers,
	// past the UI's headers but still behind the local-only switch.
	return s.localOnly(s.recoverer(s.localAddrRouter(s.requestLogger(securityHeaders(mux)))))
}

func (s *Server) healthz(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	if err := s.Store.Ping(ctx); err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"status": "unhealthy", "database": "down"})
		return
	}
	dockerState := "up"
	if err := s.Docker.Ping(ctx); err != nil {
		dockerState = "down" // degraded, but restarting alfad would not fix it
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "docker": dockerState})
}

func (s *Server) audit(r *http.Request, userID, action, target string, ok bool, detail string) {
	s.auditCtx(r.Context(), userID, action, target, clientIP(r, s.Config.TrustedProxies), ok, detail)
}

// auditCtx records an entry outside a request (e.g. when a background job ends).
func (s *Server) auditCtx(ctx context.Context, userID, action, target, ip string, ok bool, detail string) {
	err := s.Store.Audit(ctx, store.AuditEntry{
		UserID: userID, Action: action, Target: target,
		IP: ip, Success: ok, Detail: detail,
	})
	if err != nil {
		s.Log.Error("audit write failed", "action", action, "err", err)
	}
}
