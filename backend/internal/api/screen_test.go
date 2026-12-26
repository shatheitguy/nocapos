package api

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"alfaos/alfad/internal/hostaccess"
)

// screenWorld: the auth world with the Screen app's routes on a mux and a
// machine without a screen (the stream can't attach, so every auth check
// before that is what's tested).
func screenWorld(t *testing.T) (*authWorld, *http.ServeMux) {
	t.Helper()
	w := newAuthWorld(t)
	w.s.desktop = &hostaccess.Desktop{DRMDir: t.TempDir()}
	mux := http.NewServeMux()
	w.s.screenRoutes(mux)
	return w, mux
}

func screenReq(t *testing.T, mux http.Handler, token, method, target string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		_ = json.NewEncoder(&buf).Encode(body)
	}
	r := httptest.NewRequest(method, target, &buf)
	r.Header.Set("Content-Type", "application/json")
	if token != "" {
		r.Header.Set("Authorization", "Bearer "+token)
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, r)
	return rec
}

func TestScreenRoutesAreAdminOnly(t *testing.T) {
	w, mux := screenWorld(t)
	boss := signInAs(t, w, w.users["boss"], "test", "192.168.1.20")
	alex := signInAs(t, w, w.users["alex"], "test", "192.168.1.21")

	routes := []struct {
		method, path string
		body         any
	}{
		{"GET", "/api/v1/screen", nil},
		{"PUT", "/api/v1/screen/settings", map[string]bool{"enabled": true}},
		{"POST", "/api/v1/screen/ticket", map[string]bool{"control": true}},
		{"GET", "/api/v1/screen/outputs", nil},
		{"POST", "/api/v1/screen/output", map[string]string{"name": "HDMI-A-1"}},
	}
	for _, rt := range routes {
		if rec := screenReq(t, mux, "", rt.method, rt.path, rt.body); rec.Code != http.StatusUnauthorized {
			t.Errorf("%s %s signed out: %d", rt.method, rt.path, rec.Code)
		}
		if rec := screenReq(t, mux, alex.token, rt.method, rt.path, rt.body); rec.Code != http.StatusForbidden {
			t.Errorf("%s %s as a non-admin: %d", rt.method, rt.path, rec.Code)
		}
	}
	rec := screenReq(t, mux, boss.token, "GET", "/api/v1/screen", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("admin status: %d %s", rec.Code, rec.Body)
	}
	var st screenStatusBody
	_ = json.Unmarshal(rec.Body.Bytes(), &st)
	if !st.Enabled || st.State != "unsupported" {
		t.Fatalf("status = %+v", st)
	}
}

func TestScreenStreamNeedsAFreshTicket(t *testing.T) {
	w, mux := screenWorld(t)
	boss := signInAs(t, w, w.users["boss"], "test", "192.168.1.20")

	if rec := screenReq(t, mux, "", "GET", "/ws/screen", nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("no ticket: %d", rec.Code)
	}
	if rec := screenReq(t, mux, "", "GET", "/ws/screen?ticket=made-up", nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("made-up ticket: %d", rec.Code)
	}
	ticket := func() string {
		rec := screenReq(t, mux, boss.token, "POST", "/api/v1/screen/ticket", map[string]bool{"control": false})
		if rec.Code != http.StatusOK {
			t.Fatalf("ticket: %d %s", rec.Code, rec.Body)
		}
		var b struct{ Ticket string }
		_ = json.Unmarshal(rec.Body.Bytes(), &b)
		return b.Ticket
	}
	tk := ticket()
	// A good ticket gets past every check; this machine has no screen.
	if rec := screenReq(t, mux, "", "GET", "/ws/screen?ticket="+tk, nil); rec.Code != http.StatusConflict {
		t.Fatalf("good ticket: %d %s", rec.Code, rec.Body)
	}
	// Single use.
	if rec := screenReq(t, mux, "", "GET", "/ws/screen?ticket="+tk, nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("reused ticket: %d", rec.Code)
	}
	// Expired.
	tk = ticket()
	w.s.screen.tickets.mu.Lock()
	e := w.s.screen.tickets.m[tk]
	e.exp = time.Now().Add(-time.Second)
	w.s.screen.tickets.m[tk] = e
	w.s.screen.tickets.mu.Unlock()
	if rec := screenReq(t, mux, "", "GET", "/ws/screen?ticket="+tk, nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("expired ticket: %d", rec.Code)
	}
	// An administrator who was demoted after getting the ticket.
	tk = ticket()
	if err := w.st.SetRole(context.Background(), w.users["boss"].ID, "user"); err != nil {
		t.Fatal(err)
	}
	if rec := screenReq(t, mux, "", "GET", "/ws/screen?ticket="+tk, nil); rec.Code == http.StatusConflict || rec.Code < 400 {
		t.Fatalf("demoted admin's ticket: %d", rec.Code)
	}
}

func TestScreenTurnedOffInSettings(t *testing.T) {
	w, mux := screenWorld(t)
	boss := signInAs(t, w, w.users["boss"], "test", "192.168.1.20")
	tk := screenReq(t, mux, boss.token, "POST", "/api/v1/screen/ticket", map[string]bool{})
	var b struct{ Ticket string }
	_ = json.Unmarshal(tk.Body.Bytes(), &b)

	stopped := make(chan struct{})
	remove := w.s.screen.add(ScreenWatcher{Name: "boss"}, func() { close(stopped) })
	defer remove()

	if rec := screenReq(t, mux, boss.token, "PUT", "/api/v1/screen/settings", map[string]bool{"enabled": false}); rec.Code != http.StatusOK {
		t.Fatalf("turn off: %d %s", rec.Code, rec.Body)
	}
	select {
	case <-stopped:
	case <-time.After(2 * time.Second):
		t.Fatal("open streams should end when the Screen app is turned off")
	}
	if rec := screenReq(t, mux, boss.token, "POST", "/api/v1/screen/ticket", map[string]bool{}); rec.Code != http.StatusForbidden {
		t.Fatalf("ticket while off: %d", rec.Code)
	}
	// A ticket from before it was turned off doesn't open a stream either.
	if rec := screenReq(t, mux, "", "GET", "/ws/screen?ticket="+b.Ticket, nil); rec.Code != http.StatusForbidden {
		t.Fatalf("old ticket while off: %d", rec.Code)
	}
	rec := screenReq(t, mux, boss.token, "GET", "/api/v1/screen", nil)
	var st screenStatusBody
	_ = json.Unmarshal(rec.Body.Bytes(), &st)
	if st.Enabled || st.State != "off" {
		t.Fatalf("status = %+v", st)
	}
	// The old NoCap Desktop window path is off too.
	if rec := w.do(t, w.s.desktopView, w.users["boss"], "POST", "/api/v1/system/desktop/view", map[string]int{}); rec.Code != http.StatusForbidden {
		t.Fatalf("desktop view while off: %d", rec.Code)
	}
}

func TestScreenWatchersFeed(t *testing.T) {
	var st screenState
	ch, cancel := st.subscribe()
	defer cancel()
	if l := <-ch; len(l) != 0 {
		t.Fatalf("first list = %v", l)
	}
	remove := st.add(ScreenWatcher{Name: "boss", Control: true, Since: time.Now()}, func() {})
	if l := <-ch; len(l) != 1 || l[0].Name != "boss" || !l[0].Control {
		t.Fatalf("after add = %v", l)
	}
	remove()
	if l := <-ch; len(l) != 0 {
		t.Fatalf("after remove = %v", l)
	}
}
