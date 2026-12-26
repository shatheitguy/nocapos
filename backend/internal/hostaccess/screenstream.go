package hostaccess

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"regexp"
	"strconv"
	"time"
)

// ---- the Screen app: the screen straight in the browser ----
//
// The Screen app streams the screen's own screen server (wayvnc, or x11vnc
// on X11) to the browser over alfad's signed-in WebSocket: no Remote
// Desktop engine in between, and no port on the network. alfad speaks to
// the screen server itself (wayvnc's socket only the session's owner and
// root can open; x11vnc on 127.0.0.1 with its one-time password) and offers
// the browser a plain VNC stream with no password of its own, since the
// WebSocket is already signed in. View-only streams never reach the screen
// with a key, a click or a clipboard: alfad drops those messages itself.

// ScreenLink is how to reach the screen server for one stream.
type ScreenLink struct {
	// Dial opens a connection to the screen server.
	Dial func() (net.Conn, error)
	// Password: the screen server's VNC password ("" = none, wayvnc).
	Password string
	// SignIn: the screen shows the sign-in screen. Session: its session ID.
	SignIn  bool
	Session string
}

// ScreenLink attaches the screen server to whatever the screen shows (as
// RemoteView does) and says how to reach it.
func (d *Desktop) ScreenLink(ctx context.Context) (ScreenLink, error) {
	t, err := d.RemoteView(ctx)
	if err != nil {
		return ScreenLink{}, err
	}
	l := ScreenLink{SignIn: t.SignIn, Session: t.Session}
	if t.Socket != "" {
		sock := t.Socket
		l.Dial = func() (net.Conn, error) { return net.DialTimeout("unix", sock, 5*time.Second) }
		return l, nil
	}
	addr := "127.0.0.1:" + strconv.Itoa(t.Port)
	l.Dial = func() (net.Conn, error) { return net.DialTimeout("tcp", addr, 5*time.Second) }
	l.Password = t.Password
	return l, nil
}

// ScreenOutput is one of the screen's monitors.
type ScreenOutput struct {
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	Width       int    `json:"width"`
	Height      int    `json:"height"`
	// Shown: this is the monitor the Screen app shows now.
	Shown bool `json:"shown"`
}

// ErrNoOutputs: the screen server running now can't list monitors (X11,
// or nothing is being shown yet).
var ErrNoOutputs = errors.New("the screen's monitors can't be listed right now")

var outputNameRe = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)

// ValidOutputName: a monitor's connector name (HDMI-A-1, eDP-1, ...).
func ValidOutputName(s string) bool { return outputNameRe.MatchString(s) }

// controlSocket is wayvnc's control socket while it shows a Wayland
// session ("" otherwise).
func (d *Desktop) controlSocket() string {
	d.mirror.mu.Lock()
	defer d.mirror.mu.Unlock()
	if d.mirror.key == "" {
		return ""
	}
	return d.mirror.target.Control
}

// ScreenOutputs lists the screen's monitors (wayvnc only).
func (d *Desktop) ScreenOutputs(ctx context.Context) ([]ScreenOutput, error) {
	sock := d.controlSocket()
	if sock == "" {
		return nil, ErrNoOutputs
	}
	var raw []struct {
		Name        string `json:"name"`
		Description string `json:"description"`
		Width       int    `json:"width"`
		Height      int    `json:"height"`
		Captured    bool   `json:"captured"`
	}
	if err := WayvncCall(ctx, sock, "output-list", nil, &raw); err != nil {
		return nil, err
	}
	out := make([]ScreenOutput, 0, len(raw))
	for _, o := range raw {
		if !ValidOutputName(o.Name) {
			continue
		}
		out = append(out, ScreenOutput{Name: o.Name, Description: o.Description, Width: o.Width, Height: o.Height, Shown: o.Captured})
	}
	return out, nil
}

// ShowOutput switches the Screen app to another monitor (for everyone
// watching: there's one screen server).
func (d *Desktop) ShowOutput(ctx context.Context, name string) error {
	if !ValidOutputName(name) {
		return errors.New("that isn't a monitor's name")
	}
	sock := d.controlSocket()
	if sock == "" {
		return ErrNoOutputs
	}
	return WayvncCall(ctx, sock, "output-set", map[string]string{"output-name": name}, nil)
}

// WayvncCall runs one command on wayvnc's control socket. The protocol is
// one JSON object each way: {"method","params","id"} → {"code","id","data"};
// code 0 is success.
func WayvncCall(ctx context.Context, sock, method string, params any, data any) error {
	var dl net.Dialer
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	c, err := dl.DialContext(ctx, "unix", sock)
	if err != nil {
		return fmt.Errorf("the screen server's controls: %w", err)
	}
	defer c.Close()
	if t, ok := ctx.Deadline(); ok {
		_ = c.SetDeadline(t)
	}
	req := map[string]any{"method": method, "id": 1}
	if params != nil {
		req["params"] = params
	}
	if err := json.NewEncoder(c).Encode(req); err != nil {
		return err
	}
	var resp struct {
		Code int             `json:"code"`
		Data json.RawMessage `json:"data"`
	}
	dec := json.NewDecoder(io.LimitReader(c, 1<<20))
	if err := dec.Decode(&resp); err != nil {
		return fmt.Errorf("the screen server's controls: %w", err)
	}
	if resp.Code != 0 {
		var msg struct {
			Error string `json:"error"`
		}
		_ = json.Unmarshal(resp.Data, &msg)
		if msg.Error == "" {
			msg.Error = "code " + strconv.Itoa(resp.Code)
		}
		return fmt.Errorf("the screen server said no: %s", msg.Error)
	}
	if data != nil && len(resp.Data) > 0 {
		return json.Unmarshal(resp.Data, data)
	}
	return nil
}

// ---- the stream ----

// ErrScreenRefused: the screen server didn't let alfad in.
var ErrScreenRefused = errors.New("the screen server refused the connection")

// upstreamHandshake takes the screen server through RFB 3.8: no password
// (wayvnc) or the classic VNC password check (x11vnc).
func upstreamHandshake(server net.Conn, password string) error {
	ver := make([]byte, 12)
	if _, err := io.ReadFull(server, ver); err != nil {
		return err
	}
	if !bytes.HasPrefix(ver, []byte("RFB 003.")) {
		return fmt.Errorf("not a VNC server: %q", ver)
	}
	if _, err := server.Write([]byte("RFB 003.008\n")); err != nil {
		return err
	}
	n := make([]byte, 1)
	if _, err := io.ReadFull(server, n); err != nil {
		return err
	}
	if n[0] == 0 {
		return ErrScreenRefused
	}
	types := make([]byte, n[0])
	if _, err := io.ReadFull(server, types); err != nil {
		return err
	}
	switch {
	case password == "" && bytes.IndexByte(types, 1) >= 0:
		if _, err := server.Write([]byte{1}); err != nil {
			return err
		}
	case password != "" && bytes.IndexByte(types, 2) >= 0:
		if _, err := server.Write([]byte{2}); err != nil {
			return err
		}
		challenge := make([]byte, 16)
		if _, err := io.ReadFull(server, challenge); err != nil {
			return err
		}
		resp, err := VNCResponse(password, challenge)
		if err != nil {
			return err
		}
		if _, err := server.Write(resp); err != nil {
			return err
		}
	default:
		return errors.New("the screen server wants a sign-in alfad can't give")
	}
	res := make([]byte, 4)
	if _, err := io.ReadFull(server, res); err != nil {
		return err
	}
	if binary.BigEndian.Uint32(res) != 0 {
		return ErrScreenRefused
	}
	return nil
}

// refuseClient ends the browser's handshake with a reason it shows.
func refuseClient(client io.Writer, reason string) {
	msg := make([]byte, 8+len(reason))
	binary.BigEndian.PutUint32(msg[0:], 1)
	binary.BigEndian.PutUint32(msg[4:], uint32(len(reason)))
	copy(msg[8:], reason)
	_, _ = client.Write(msg)
}

// BridgeScreen connects a browser's VNC client (over the signed-in
// WebSocket) to the screen server. The browser is offered no password (the
// WebSocket is signed in already); the screen server gets its own. The
// stream is always shared, so viewers never push each other off. viewOnly:
// keys, the pointer, the clipboard and resizing never reach the screen.
func BridgeScreen(ctx context.Context, client io.ReadWriter, server net.Conn, password string, viewOnly bool) error {
	_ = server.SetDeadline(time.Now().Add(20 * time.Second))
	upErr := upstreamHandshake(server, password)

	// The browser's side: RFB 3.8, one security type (None).
	if _, err := client.Write([]byte("RFB 003.008\n")); err != nil {
		return err
	}
	ver := make([]byte, 12)
	if _, err := io.ReadFull(client, ver); err != nil {
		return err
	}
	if !bytes.Equal(ver, []byte("RFB 003.008\n")) {
		return fmt.Errorf("unsupported client version %q", ver)
	}
	if upErr != nil {
		// No security types: the reason follows.
		_, _ = client.Write([]byte{0})
		reason := "The screen isn't available right now"
		msg := make([]byte, 4+len(reason))
		binary.BigEndian.PutUint32(msg, uint32(len(reason)))
		copy(msg[4:], reason)
		_, _ = client.Write(msg)
		return upErr
	}
	if _, err := client.Write([]byte{1, 1}); err != nil {
		return err
	}
	pick := make([]byte, 1)
	if _, err := io.ReadFull(client, pick); err != nil {
		return err
	}
	if pick[0] != 1 {
		refuseClient(client, "unsupported security type")
		return errors.New("the browser picked a security type it wasn't offered")
	}
	if _, err := client.Write([]byte{0, 0, 0, 0}); err != nil {
		return err
	}
	// ClientInit: always shared.
	if _, err := io.ReadFull(client, pick); err != nil {
		return err
	}
	if _, err := server.Write([]byte{1}); err != nil {
		return err
	}
	_ = server.SetDeadline(time.Time{})

	errc := make(chan error, 2)
	go func() {
		_, err := io.Copy(client, server)
		errc <- err
	}()
	go func() {
		if viewOnly {
			errc <- FilterViewOnly(client, server)
			return
		}
		_, err := io.Copy(server, client)
		errc <- err
	}()
	select {
	case err := <-errc:
		return err
	case <-ctx.Done():
		return ctx.Err()
	}
}

// ErrUnknownMessage: a client message a view-only stream doesn't know.
var ErrUnknownMessage = errors.New("unknown VNC client message")

// maxCutText bounds one clipboard message (dropped anyway in view-only).
const maxCutText = 16 << 20

// FilterViewOnly passes a VNC client's messages to the server, except the
// ones that would change anything on the screen: key presses, the pointer,
// the clipboard, resizing and power requests. Messages it doesn't know end
// the stream (it can't tell where they end).
func FilterViewOnly(client io.Reader, server io.Writer) error {
	r := bufio.NewReaderSize(client, 64<<10)
	head := make([]byte, 1)
	for {
		if _, err := io.ReadFull(r, head); err != nil {
			return err
		}
		var size int // the whole message, its type byte included
		forward := true
		switch head[0] {
		case 0: // SetPixelFormat
			size = 20
		case 2: // SetEncodings: 1 pad, u16 count, then 4 bytes each
			b, err := r.Peek(3)
			if err != nil {
				return err
			}
			size = 4 + 4*int(binary.BigEndian.Uint16(b[1:3]))
		case 3: // FramebufferUpdateRequest
			size = 10
		case 4: // KeyEvent
			size, forward = 8, false
		case 5: // PointerEvent (7 bytes with the extended-buttons marker)
			b, err := r.Peek(1)
			if err != nil {
				return err
			}
			size, forward = 6, false
			if b[0]&0x80 != 0 {
				size = 7
			}
		case 6: // ClientCutText: 3 pad, s32 length (negative: extended)
			b, err := r.Peek(7)
			if err != nil {
				return err
			}
			n := int64(int32(binary.BigEndian.Uint32(b[3:7])))
			if n < 0 {
				n = -n
			}
			if n > maxCutText {
				return errors.New("clipboard message too large")
			}
			size, forward = 8+int(n), false
		case 150: // EnableContinuousUpdates
			size = 10
		case 248: // Fence: 3 pad, u32 flags, u8 length, payload
			b, err := r.Peek(8)
			if err != nil {
				return err
			}
			size = 9 + int(b[7])
		case 250: // xvp (power: shut down, restart)
			size, forward = 4, false
		case 251: // SetDesktopSize: pad, w, h, count, pad, 16 bytes each
			b, err := r.Peek(6)
			if err != nil {
				return err
			}
			size, forward = 8+16*int(b[5]), false
		case 255: // QEMU: only the extended key event (12 bytes)
			b, err := r.Peek(1)
			if err != nil {
				return err
			}
			if b[0] != 0 {
				return ErrUnknownMessage
			}
			size, forward = 12, false
		default:
			return ErrUnknownMessage
		}
		if !forward {
			if _, err := r.Discard(size - 1); err != nil {
				return err
			}
			continue
		}
		msg := make([]byte, size)
		msg[0] = head[0]
		if _, err := io.ReadFull(r, msg[1:]); err != nil {
			return err
		}
		if _, err := server.Write(msg); err != nil {
			return err
		}
	}
}
