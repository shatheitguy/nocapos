package api

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"net/http"
	"sort"
	"sync"
	"time"

	"github.com/coder/websocket"

	"alfaos/alfad/internal/hostaccess"
)

// ---- the Screen app: the server's own screen, live ----
//
// Administrators watch (and, when they choose to, control) exactly what the
// monitor plugged into this machine shows: the sign-in screen, whoever is
// signed in, any of its monitors. The stream is the screen server's VNC
// stream inside alfad's signed-in WebSocket; nothing listens on the network
// for it. Whoever is watching shows on the screen itself (NoCap Desktop's
// top bar, from the screen.watchers topic) and in the activity log. The
// owner can turn it off (Settings → This Screen & Access); that also closes
// every stream open right now.

const (
	screenTicketTTL = 30 * time.Second
	// screenSettingKey: "0" while the Screen app is turned off.
	screenSettingKey = "screen.mirror"
)

type screenTicket struct {
	userID  string
	session string
	name    string
	control bool
	exp     time.Time
}

type screenTicketStore struct {
	mu sync.Mutex
	m  map[string]screenTicket
}

func (t *screenTicketStore) issue(tk screenTicket) string {
	b := make([]byte, 24)
	_, _ = rand.Read(b)
	id := base64.RawURLEncoding.EncodeToString(b)
	now := time.Now()
	tk.exp = now.Add(screenTicketTTL)
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.m == nil {
		t.m = map[string]screenTicket{}
	}
	for k, v := range t.m {
		if now.After(v.exp) {
			delete(t.m, k)
		}
	}
	t.m[id] = tk
	return id
}

func (t *screenTicketStore) redeem(id string) (screenTicket, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	tk, ok := t.m[id]
	if !ok {
		return screenTicket{}, false
	}
	delete(t.m, id)
	return tk, time.Now().Before(tk.exp)
}

// ScreenWatcher is someone watching the screen right now.
type ScreenWatcher struct {
	Name    string    `json:"name"`
	Control bool      `json:"control"`
	Since   time.Time `json:"since"`
}

type screenWatch struct {
	ScreenWatcher
	stop func()
}

// screenState: tickets, who's watching, and who wants to know.
type screenState struct {
	tickets screenTicketStore
	mu      sync.Mutex
	next    uint64
	watch   map[uint64]screenWatch
	subs    map[chan []ScreenWatcher]struct{}
}

func (st *screenState) listLocked() []ScreenWatcher {
	out := make([]ScreenWatcher, 0, len(st.watch))
	for _, w := range st.watch {
		out = append(out, w.ScreenWatcher)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Since.Before(out[j].Since) })
	return out
}

func (st *screenState) list() []ScreenWatcher {
	st.mu.Lock()
	defer st.mu.Unlock()
	return st.listLocked()
}

func (st *screenState) publishLocked() {
	l := st.listLocked()
	for ch := range st.subs {
		select {
		case ch <- l:
		default:
			// A slow reader: drop its stale list and give it this one.
			select {
			case <-ch:
			default:
			}
			select {
			case ch <- l:
			default:
			}
		}
	}
}

// add records a stream; the returned func removes it.
func (st *screenState) add(w ScreenWatcher, stop func()) func() {
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.watch == nil {
		st.watch = map[uint64]screenWatch{}
	}
	st.next++
	id := st.next
	st.watch[id] = screenWatch{ScreenWatcher: w, stop: stop}
	st.publishLocked()
	return func() {
		st.mu.Lock()
		defer st.mu.Unlock()
		delete(st.watch, id)
		st.publishLocked()
	}
}

// stopAll ends every open stream (the Screen app was turned off).
func (st *screenState) stopAll() {
	st.mu.Lock()
	var fns []func()
	for _, w := range st.watch {
		fns = append(fns, w.stop)
	}
	st.mu.Unlock()
	for _, fn := range fns {
		go fn()
	}
}

func (st *screenState) subscribe() (<-chan []ScreenWatcher, func()) {
	ch := make(chan []ScreenWatcher, 1)
	st.mu.Lock()
	if st.subs == nil {
		st.subs = map[chan []ScreenWatcher]struct{}{}
	}
	st.subs[ch] = struct{}{}
	ch <- st.listLocked()
	st.mu.Unlock()
	return ch, func() {
		st.mu.Lock()
		delete(st.subs, ch)
		st.mu.Unlock()
	}
}

// screenWatchersSource is the screen.watchers topic: anyone signed in
// (NoCap Desktop's top bar shows it to whoever sits at the screen).
func (s *Server) screenWatchersSource(ctx context.Context, emit func(any)) error {
	ch, cancel := s.screen.subscribe()
	defer cancel()
	for {
		select {
		case <-ctx.Done():
			return nil
		case l := <-ch:
			emit(map[string]any{"watchers": l})
		}
	}
}

func (s *Server) screenRoutes(mux *http.ServeMux) {
	mux.Handle("GET /api/v1/screen", s.admin(s.screenStatus))
	mux.Handle("PUT /api/v1/screen/settings", s.admin(s.screenSettingsSet))
	mux.Handle("POST /api/v1/screen/ticket", s.admin(s.screenTicket))
	mux.Handle("GET /api/v1/screen/outputs", s.admin(s.screenOutputs))
	mux.Handle("POST /api/v1/screen/output", s.admin(s.screenOutputSet))
	mux.HandleFunc("GET /ws/screen", s.screenStream)
}

// screenEnabled: the owner hasn't turned the Screen app off.
func (s *Server) screenEnabled(ctx context.Context) bool {
	v, err := s.Store.Setting(ctx, screenSettingKey)
	return err != nil || v != "0" // can't read it: the default (on)
}

// screenStatusBody is what the Screen app shows before it connects.
type screenStatusBody struct {
	// Enabled: the owner allows the Screen app (Settings).
	Enabled bool `json:"enabled"`
	// State: ready | off (turned off in Settings) | desktop_off (NoCap
	// Desktop isn't on the screen) | not_installed | unsupported.
	State  string `json:"state"`
	Reason string `json:"reason,omitempty"`
	// Display: a monitor is plugged in.
	Display     bool            `json:"display"`
	SignIn      bool            `json:"sign_in"`
	SessionUser string          `json:"session_user,omitempty"`
	Watchers    []ScreenWatcher `json:"watchers"`
}

func (s *Server) screenStatusFor(ctx context.Context) screenStatusBody {
	b := screenStatusBody{Enabled: s.screenEnabled(ctx), Watchers: s.screen.list()}
	d := s.desktop.State(ctx)
	b.Display, b.SignIn, b.SessionUser = d.Display, d.SignInScreen, d.SessionUser
	switch {
	case !b.Enabled:
		b.State = "off"
	case !d.Available:
		b.State, b.Reason = "unsupported", d.Reason
	case d.Mode != hostaccess.ModeFull || !d.Active:
		b.State = "desktop_off"
	case !d.Remote:
		b.State = "not_installed"
	default:
		b.State = "ready"
	}
	return b
}

func (s *Server) screenStatus(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, s.screenStatusFor(r.Context()))
}

func (s *Server) screenSettingsSet(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Enabled *bool `json:"enabled"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	if req.Enabled == nil {
		writeError(w, http.StatusBadRequest, "bad_request", "say enabled: true or false")
		return
	}
	err := s.Store.SetSetting(r.Context(), screenSettingKey, boolSetting(*req.Enabled))
	what := "off"
	if *req.Enabled {
		what = "on"
	}
	s.audit(r, userFrom(r.Context()).ID, "screen.settings", what, err == nil, errText(err))
	if err != nil {
		s.internalError(w, r, err)
		return
	}
	if !*req.Enabled {
		s.screen.stopAll()
		s.desktop.StopScreen(r.Context())
	}
	writeJSON(w, http.StatusOK, s.screenStatusFor(r.Context()))
}

// screenTicket hands out a single-use ticket for one stream. control: keys
// and the pointer reach the screen (view only otherwise).
func (s *Server) screenTicket(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Control bool `json:"control"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	if !s.screenEnabled(r.Context()) {
		writeError(w, http.StatusForbidden, "screen_off", "The Screen app is turned off in Settings → This Screen & Access.")
		return
	}
	u := userFrom(r.Context())
	id := s.screen.tickets.issue(screenTicket{userID: u.ID, session: sessionFrom(r.Context()), name: u.Username, control: req.Control})
	writeJSON(w, http.StatusOK, map[string]any{"ticket": id, "expires_in": int(screenTicketTTL.Seconds())})
}

func (s *Server) screenOutputs(w http.ResponseWriter, r *http.Request) {
	l, err := s.desktop.ScreenOutputs(r.Context())
	if err != nil {
		// Nothing to pick from (X11, or not showing yet): just one screen.
		writeJSON(w, http.StatusOK, map[string]any{"outputs": []hostaccess.ScreenOutput{}})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"outputs": l})
}

func (s *Server) screenOutputSet(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Name string `json:"name"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	if !hostaccess.ValidOutputName(req.Name) {
		writeError(w, http.StatusBadRequest, "bad_request", "That isn't one of the screen's monitors.")
		return
	}
	if !s.screenEnabled(r.Context()) {
		writeError(w, http.StatusForbidden, "screen_off", "The Screen app is turned off in Settings → This Screen & Access.")
		return
	}
	err := s.desktop.ShowOutput(r.Context(), req.Name)
	s.audit(r, userFrom(r.Context()).ID, "screen.output", req.Name, err == nil, errText(err))
	if err != nil {
		writeError(w, http.StatusConflict, "output_failed", err.Error())
		return
	}
	l, _ := s.desktop.ScreenOutputs(r.Context())
	writeJSON(w, http.StatusOK, map[string]any{"outputs": l})
}

// screenStream is the stream itself: the browser's VNC client over a
// WebSocket, opened with a ticket (browsers can't set headers on one).
func (s *Server) screenStream(w http.ResponseWriter, r *http.Request) {
	tk, ok := s.screen.tickets.redeem(r.URL.Query().Get("ticket"))
	if !ok {
		writeError(w, http.StatusUnauthorized, "invalid_ticket", "invalid or expired screen ticket")
		return
	}
	// Still an administrator, still signed in, still allowed.
	u, err := s.currentUser(r.Context(), tk.userID, tk.session, true)
	if err != nil {
		refuseTicket(w, "invalid or expired screen ticket")
		return
	}
	if !s.screenEnabled(r.Context()) {
		writeError(w, http.StatusForbidden, "screen_off", "The Screen app is turned off in Settings → This Screen & Access.")
		return
	}
	action := "screen.watch"
	if tk.control {
		action = "screen.control"
	}
	ip := clientIP(r, s.Config.TrustedProxies)
	link, err := s.desktop.ScreenLink(r.Context())
	if err != nil {
		s.auditCtx(r.Context(), u.ID, action, "", ip, false, errText(err))
		switch {
		case errors.Is(err, hostaccess.ErrScreenStarting):
			writeError(w, http.StatusServiceUnavailable, "screen_switching", err.Error())
		case errors.Is(err, hostaccess.ErrDesktopUnavailable), errors.Is(err, hostaccess.ErrRemoteOff):
			writeError(w, http.StatusConflict, "desktop_off", err.Error())
		default:
			writeError(w, http.StatusConflict, "screen_failed", err.Error())
		}
		return
	}
	upstream, err := link.Dial()
	if err != nil {
		s.auditCtx(r.Context(), u.ID, action, "", ip, false, errText(err))
		writeError(w, http.StatusServiceUnavailable, "screen_switching", "The screen server isn't answering yet; trying again in a moment.")
		return
	}
	defer upstream.Close()
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		Subprotocols:   []string{"binary"},
		OriginPatterns: s.Config.AllowedOrigins,
	})
	if err != nil {
		return
	}
	conn.SetReadLimit(32 << 20)
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	stop := func() {
		cancel()
		conn.Close(websocket.StatusPolicyViolation, "screen stream ended")
	}
	defer s.live.add(u.ID, tk.session, stop)()
	target := "the sign-in screen"
	if !link.SignIn {
		if su := s.desktop.State(ctx).SessionUser; su != "" {
			target = su + "'s desktop"
		} else {
			target = "the desktop"
		}
	}
	s.auditCtx(ctx, u.ID, action, target, ip, true, "")
	started := time.Now()
	defer s.screen.add(ScreenWatcher{Name: u.Username, Control: tk.control, Since: started}, stop)()

	nc := websocket.NetConn(ctx, conn, websocket.MessageBinary)
	defer nc.Close()
	err = hostaccess.BridgeScreen(ctx, nc, upstream, link.Password, !tk.control)
	if err != nil && ctx.Err() == nil && !errors.Is(err, context.Canceled) {
		s.Log.Debug("screen stream ended", "user", u.Username, "err", err)
	}
	s.auditCtx(context.Background(), u.ID, action+"_end", target, ip, true, "for "+time.Since(started).Round(time.Second).String())
}
