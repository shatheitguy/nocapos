package hostaccess

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// clientMsgs: one of each message a browser VNC client sends.
func clientMsgs() (keep, drop [][]byte) {
	setPF := append([]byte{0, 0, 0, 0}, make([]byte, 16)...)
	setEnc := []byte{2, 0, 0, 2, 0, 0, 0, 7, 0xff, 0xff, 0xff, 0x21}
	fbur := []byte{3, 1, 0, 0, 0, 0, 0x07, 0x80, 0x04, 0x38}
	cont := []byte{150, 1, 0, 0, 0, 0, 0x07, 0x80, 0x04, 0x38}
	fence := []byte{248, 0, 0, 0, 0, 0, 0, 3, 2, 'h', 'i'}
	key := []byte{4, 1, 0, 0, 0, 0, 0, 'a'}
	ptr := []byte{5, 1, 0, 10, 0, 20}
	ptrX := []byte{5, 0x81, 0, 10, 0, 20, 1}
	cut := append([]byte{6, 0, 0, 0, 0, 0, 0, 5}, []byte("hello")...)
	cutX := append([]byte{6, 0, 0, 0, 0xff, 0xff, 0xff, 0xfc}, 1, 2, 3, 4)
	xvp := []byte{250, 0, 1, 2}
	size := append([]byte{251, 0, 0x07, 0x80, 0x04, 0x38, 1, 0}, make([]byte, 16)...)
	qkey := []byte{255, 0, 0, 1, 0, 0, 0, 'a', 0, 0, 0, 30}
	return [][]byte{setPF, setEnc, fbur, cont, fence}, [][]byte{key, ptr, ptrX, cut, cutX, xvp, size, qkey}
}

func TestFilterViewOnlyDropsInput(t *testing.T) {
	keep, drop := clientMsgs()
	var in, want bytes.Buffer
	for i := range drop {
		in.Write(drop[i])
		if i < len(keep) {
			in.Write(keep[i])
			want.Write(keep[i])
		}
	}
	var out bytes.Buffer
	if err := FilterViewOnly(&in, &out); !errors.Is(err, io.EOF) {
		t.Fatalf("err = %v", err)
	}
	if !bytes.Equal(out.Bytes(), want.Bytes()) {
		t.Fatalf("forwarded\n%v\nwant\n%v", out.Bytes(), want.Bytes())
	}
}

func TestFilterViewOnlyStopsOnUnknown(t *testing.T) {
	in := bytes.NewReader([]byte{3, 1, 0, 0, 0, 0, 0, 1, 0, 1, 99, 4, 1, 0, 0, 0, 0, 0, 'a'})
	var out bytes.Buffer
	if err := FilterViewOnly(in, &out); !errors.Is(err, ErrUnknownMessage) {
		t.Fatalf("err = %v", err)
	}
	if out.Len() != 10 {
		t.Fatalf("forwarded %d bytes", out.Len())
	}
	// QEMU messages other than the key event aren't known either.
	if err := FilterViewOnly(bytes.NewReader([]byte{255, 1, 0, 0}), io.Discard); !errors.Is(err, ErrUnknownMessage) {
		t.Fatalf("qemu audio: %v", err)
	}
}

// fakeVNCServer plays a VNC server on c (no password, or VNC auth with
// password) and records what the client sends after the handshake.
func fakeVNCServer(t *testing.T, c net.Conn, password string, got chan<- []byte) {
	t.Helper()
	defer c.Close()
	_, _ = c.Write([]byte("RFB 003.008\n"))
	ver := make([]byte, 12)
	if _, err := io.ReadFull(c, ver); err != nil {
		return
	}
	if password == "" {
		_, _ = c.Write([]byte{1, 1})
	} else {
		_, _ = c.Write([]byte{1, 2})
	}
	pick := make([]byte, 1)
	if _, err := io.ReadFull(c, pick); err != nil {
		return
	}
	if password != "" {
		ch := bytes.Repeat([]byte{7}, 16)
		_, _ = c.Write(ch)
		resp := make([]byte, 16)
		if _, err := io.ReadFull(c, resp); err != nil {
			return
		}
		want, _ := VNCResponse(password, ch)
		if !bytes.Equal(resp, want) {
			_, _ = c.Write([]byte{0, 0, 0, 1})
			return
		}
	}
	_, _ = c.Write([]byte{0, 0, 0, 0})
	// ServerInit right after ClientInit; then echo nothing, just record.
	all, _ := io.ReadAll(c)
	got <- all
}

func bridgeOnce(t *testing.T, password string, viewOnly bool, send []byte) []byte {
	t.Helper()
	srvA, srvB := net.Pipe()
	cliA, cliB := net.Pipe()
	got := make(chan []byte, 1)
	go fakeVNCServer(t, srvB, password, got)
	done := make(chan error, 1)
	go func() { done <- BridgeScreen(context.Background(), cliA, srvA, password, viewOnly) }()

	// The browser's side of the handshake.
	ver := make([]byte, 12)
	if _, err := io.ReadFull(cliB, ver); err != nil || string(ver) != "RFB 003.008\n" {
		t.Fatalf("version %q %v", ver, err)
	}
	_, _ = cliB.Write([]byte("RFB 003.008\n"))
	types := make([]byte, 2)
	if _, err := io.ReadFull(cliB, types); err != nil || !bytes.Equal(types, []byte{1, 1}) {
		t.Fatalf("security types %v %v (the browser is offered no password)", types, err)
	}
	_, _ = cliB.Write([]byte{1})
	res := make([]byte, 4)
	if _, err := io.ReadFull(cliB, res); err != nil || binary.BigEndian.Uint32(res) != 0 {
		t.Fatalf("security result %v %v", res, err)
	}
	_, _ = cliB.Write([]byte{0}) // ClientInit: not shared (the bridge shares anyway)
	_, _ = cliB.Write(send)
	time.Sleep(50 * time.Millisecond)
	cliB.Close()
	<-done
	srvA.Close()
	select {
	case b := <-got:
		return b
	case <-time.After(2 * time.Second):
		t.Fatal("the fake screen server got nothing")
	}
	return nil
}

func TestBridgeScreen(t *testing.T) {
	keep, drop := clientMsgs()
	var send, kept []byte
	for _, m := range keep {
		send = append(send, m...)
		kept = append(kept, m...)
	}
	for _, m := range drop {
		send = append(send, m...)
	}
	for _, pw := range []string{"", "Ab3dEf7h"} {
		got := bridgeOnce(t, pw, true, send)
		if len(got) == 0 || got[0] != 1 {
			t.Fatalf("pw %q: ClientInit should always be shared: %v", pw, got)
		}
		if !bytes.Equal(got[1:], kept) {
			t.Fatalf("pw %q view-only forwarded %v", pw, got[1:])
		}
		got = bridgeOnce(t, pw, false, send)
		if !bytes.Equal(got[1:], send) {
			t.Fatalf("pw %q control should pass everything", pw)
		}
	}
}

func TestBridgeScreenRefusedUpstream(t *testing.T) {
	srvA, srvB := net.Pipe()
	cliA, cliB := net.Pipe()
	go func() {
		_, _ = srvB.Write([]byte("RFB 003.008\n"))
		ver := make([]byte, 12)
		_, _ = io.ReadFull(srvB, ver)
		_, _ = srvB.Write([]byte{0, 0, 0, 0, 2, 'n', 'o'})
		srvB.Close()
	}()
	done := make(chan error, 1)
	go func() { done <- BridgeScreen(context.Background(), cliA, srvA, "", true) }()
	ver := make([]byte, 12)
	_, _ = io.ReadFull(cliB, ver)
	_, _ = cliB.Write([]byte("RFB 003.008\n"))
	n := make([]byte, 1)
	if _, err := io.ReadFull(cliB, n); err != nil || n[0] != 0 {
		t.Fatalf("the browser should get no security types: %v %v", n, err)
	}
	go func() { _, _ = io.Copy(io.Discard, cliB) }() // the reason
	go func() { _, _ = io.Copy(io.Discard, srvB) }()
	if err := <-done; err == nil {
		t.Fatal("want an error")
	}
}

func TestWayvncCall(t *testing.T) {
	dir, err := os.MkdirTemp("", "wv")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	sock := filepath.Join(dir, "ctl.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Skip("no unix sockets here:", err)
	}
	defer ln.Close()
	var seen []map[string]any
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			var req map[string]any
			_ = json.NewDecoder(c).Decode(&req)
			seen = append(seen, req)
			switch req["method"] {
			case "output-list":
				_, _ = c.Write([]byte(`{"code":0,"id":1,"data":[{"name":"HDMI-A-1","description":"Monitor","height":1080,"width":1920,"captured":true},{"name":"bad name;","width":1,"height":1},{"name":"DP-2","height":720,"width":1280,"captured":false}]}`))
			case "output-set":
				_, _ = c.Write([]byte(`{"code":0,"id":1}`))
			default:
				_, _ = c.Write([]byte(`{"code":1,"id":1,"data":{"error":"Unknown command"}}`))
			}
			c.Close()
		}
	}()
	d := &Desktop{}
	if _, err := d.ScreenOutputs(context.Background()); !errors.Is(err, ErrNoOutputs) {
		t.Fatalf("nothing shown yet: %v", err)
	}
	d.mirror.key, d.mirror.target.Control = "1/wayland", sock
	outs, err := d.ScreenOutputs(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(outs) != 2 || outs[0].Name != "HDMI-A-1" || !outs[0].Shown || outs[1].Name != "DP-2" || outs[1].Shown || outs[0].Width != 1920 {
		t.Fatalf("outputs = %+v", outs)
	}
	if err := d.ShowOutput(context.Background(), "DP-2"); err != nil {
		t.Fatal(err)
	}
	if err := d.ShowOutput(context.Background(), "../x"); err == nil {
		t.Fatal("a bad name should be refused before wayvnc sees it")
	}
	if err := WayvncCall(context.Background(), sock, "nope", nil, nil); err == nil || err.Error() != "the screen server said no: Unknown command" {
		t.Fatalf("err = %v", err)
	}
	if len(seen) < 2 || seen[1]["method"] != "output-set" {
		t.Fatalf("requests = %v", seen)
	}
	if p, _ := seen[1]["params"].(map[string]any); p["output-name"] != "DP-2" {
		t.Fatalf("output-set params = %v", seen[1]["params"])
	}
}
