package ws

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"alfaos/alfad/internal/store"
)

// A feed whose source panics ends with an error for its subscribers; the
// hub (and alfad) keep running and other topics still work.
func TestPanickingFeedEndsOnlyItself(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	hub := NewHub(ctx, func(topic string, _ *store.User) (Subscription, error) {
		if topic == "boom" {
			return Subscription{Source: func(context.Context, func(any)) error {
				var m map[string]int
				m["x"]++ // nil map write: panics
				return nil
			}}, nil
		}
		return Subscription{Source: func(ctx context.Context, emit func(any)) error {
			emit("hello")
			<-ctx.Done()
			return nil
		}}, nil
	}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		hub.Serve(c, &store.User{})
	}))
	defer srv.Close()

	dctx, dcancel := context.WithTimeout(ctx, 10*time.Second)
	defer dcancel()
	conn, _, err := websocket.Dial(dctx, "ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.CloseNow()
	send := func(op, topic string) {
		b, _ := json.Marshal(clientMsg{ID: topic, Op: op, Topic: topic})
		if err := conn.Write(dctx, websocket.MessageText, b); err != nil {
			t.Fatal(err)
		}
	}
	send("subscribe", "boom")
	var gotEnd bool
	for !gotEnd {
		_, b, err := conn.Read(dctx)
		if err != nil {
			t.Fatalf("no end for the panicking feed: %v", err)
		}
		var m Message
		_ = json.Unmarshal(b, &m)
		if m.Type == "end" && m.Topic == "boom" {
			if m.Error == "" {
				t.Error("end without an error")
			}
			gotEnd = true
		}
	}
	send("subscribe", "ok")
	for {
		_, b, err := conn.Read(dctx)
		if err != nil {
			t.Fatalf("other topic stopped working: %v", err)
		}
		var m Message
		_ = json.Unmarshal(b, &m)
		if m.Type == "event" && m.Topic == "ok" {
			return
		}
	}
}
