// Command nocap-vmtest drives a NoCapOS machine in the image tests the way
// its web UI does, over its HTTPS API (os/test/upgrade-test.sh):
//
//	nocap-vmtest -url URL -user U -pass P run 'COMMAND'
//	    runs COMMAND in a root terminal (the Terminal app's "root shell",
//	    which asks for the password), prints its output and exits with its
//	    exit code
//	nocap-vmtest -url URL -user U -pass P screen
//	    opens the Screen app's live stream and checks that the screen's
//	    pictures arrive (VNC frame updates)
//
// Test-only: it is never built into a package.
package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/coder/websocket"
)

var (
	baseURL = flag.String("url", "https://127.0.0.1:9443", "NoCapOS's address")
	user    = flag.String("user", "tester", "account")
	pass    = flag.String("pass", "", "password")
	timeout = flag.Duration("timeout", 20*time.Minute, "how long a command may take")
)

var client = &http.Client{
	Timeout:   60 * time.Second,
	Transport: &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}}, // the machine's own certificate
}

func main() {
	flag.Parse()
	if flag.NArg() < 1 {
		fmt.Fprintln(os.Stderr, "usage: nocap-vmtest [flags] run COMMAND | screen")
		os.Exit(2)
	}
	ctx, cancel := context.WithTimeout(context.Background(), *timeout)
	defer cancel()
	tok, err := login(ctx)
	if err != nil {
		fatal(err)
	}
	switch flag.Arg(0) {
	case "run":
		rc, err := run(ctx, tok, strings.Join(flag.Args()[1:], " "))
		if err != nil {
			fatal(err)
		}
		os.Exit(rc)
	case "screen":
		if err := screen(ctx, tok); err != nil {
			fatal(err)
		}
	default:
		fatal(fmt.Errorf("unknown command %q", flag.Arg(0)))
	}
}

func fatal(err error) {
	fmt.Fprintln(os.Stderr, "nocap-vmtest:", err)
	os.Exit(100)
}

func login(ctx context.Context) (string, error) {
	var out struct {
		AccessToken string `json:"access_token"`
	}
	if err := post(ctx, "", "/api/v1/auth/login", map[string]string{"username": *user, "password": *pass}, &out); err != nil {
		return "", fmt.Errorf("signing in: %w", err)
	}
	return out.AccessToken, nil
}

func post(ctx context.Context, tok, path string, body, out any) error {
	b, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, *baseURL+path, bytes.NewReader(b))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode/100 != 2 {
		return fmt.Errorf("%s: HTTP %d: %s", path, resp.StatusCode, strings.TrimSpace(string(data)))
	}
	return json.Unmarshal(data, out)
}

func wsURL(path string) string {
	u := *baseURL + path
	u = strings.Replace(u, "https://", "wss://", 1)
	return strings.Replace(u, "http://", "ws://", 1)
}

func dial(ctx context.Context, path string, protocols []string) (*websocket.Conn, error) {
	c, resp, err := websocket.Dial(ctx, wsURL(path), &websocket.DialOptions{HTTPClient: client, Subprotocols: protocols})
	if err != nil {
		if resp != nil && resp.Body != nil {
			b, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
			return nil, fmt.Errorf("%w: %s", err, strings.TrimSpace(string(b)))
		}
		return nil, err
	}
	c.SetReadLimit(64 << 20)
	return c, nil
}

var rcRe = regexp.MustCompile(`@@RC=(\d+)@@`)

// run types the command into a root terminal and waits for its exit code.
// The script goes in base64 chunks (a terminal line has a length limit).
func run(ctx context.Context, tok, command string) (int, error) {
	var tk struct {
		Ticket string `json:"ticket"`
	}
	if err := post(ctx, tok, "/api/v1/terminal/ticket", map[string]any{"target": "host-root", "cols": 200, "rows": 50, "password": *pass}, &tk); err != nil {
		return 0, fmt.Errorf("root terminal ticket: %w", err)
	}
	c, err := dial(ctx, "/ws/terminal?ticket="+tk.Ticket, nil)
	if err != nil {
		return 0, fmt.Errorf("root terminal: %w", err)
	}
	defer c.CloseNow()

	var in strings.Builder
	in.WriteString("stty -echo 2>/dev/null; rm -f /run/nocap-vmtest.b64\n")
	enc := base64.StdEncoding.EncodeToString([]byte(command + "\n"))
	for len(enc) > 0 {
		n := min(len(enc), 800)
		in.WriteString("printf %s '" + enc[:n] + "' >>/run/nocap-vmtest.b64\n")
		enc = enc[n:]
	}
	in.WriteString(`echo "@@BE""GIN@@"; base64 -d /run/nocap-vmtest.b64 >/run/nocap-vmtest.sh; bash /run/nocap-vmtest.sh </dev/null 2>&1; echo "@@RC=$?@@"` + "\n")
	if err := c.Write(ctx, websocket.MessageBinary, []byte(in.String())); err != nil {
		return 0, err
	}
	var out bytes.Buffer
	printed := 0
	began := -1
	for {
		_, b, err := c.Read(ctx)
		if err != nil {
			return 0, fmt.Errorf("root terminal closed before the command finished: %w\n%s", err, out.String())
		}
		out.Write(bytes.ReplaceAll(b, []byte("\r"), nil))
		s := out.String()
		if began < 0 {
			if i := strings.Index(s, "@@BEGIN@@\n"); i >= 0 {
				began = i + len("@@BEGIN@@\n")
				printed = began
			} else {
				continue
			}
		}
		if m := rcRe.FindStringSubmatchIndex(s[began:]); m != nil {
			os.Stdout.WriteString(s[printed : began+m[0]])
			rc, _ := strconv.Atoi(s[began+m[2] : began+m[3]])
			return rc, nil
		}
		// Stream what's certainly output (a marker may be split across reads).
		if end := len(s) - 16; end > printed {
			os.Stdout.WriteString(s[printed:end])
			printed = end
		}
	}
}

// screen opens the Screen app's stream as the web UI does and reads frames.
func screen(ctx context.Context, tok string) error {
	var tk struct {
		Ticket string `json:"ticket"`
	}
	if err := post(ctx, tok, "/api/v1/screen/ticket", map[string]any{"control": false}, &tk); err != nil {
		return fmt.Errorf("screen ticket: %w", err)
	}
	c, err := dial(ctx, "/ws/screen?ticket="+tk.Ticket, []string{"binary"})
	if err != nil {
		return fmt.Errorf("screen stream: %w", err)
	}
	defer c.CloseNow()
	sctx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	nc := websocket.NetConn(sctx, c, websocket.MessageBinary)
	r := &reader{r: nc}

	ver := r.n(12)
	if r.err != nil {
		return fmt.Errorf("no RFB greeting: %w", r.err)
	}
	if string(ver) != "RFB 003.008\n" {
		return fmt.Errorf("unexpected greeting %q", ver)
	}
	if _, err := nc.Write([]byte("RFB 003.008\n")); err != nil {
		return err
	}
	n := r.n(1)
	if r.err != nil {
		return r.err
	}
	if n[0] == 0 {
		l := binary.BigEndian.Uint32(r.n(4))
		return fmt.Errorf("the screen refused: %s", r.n(int(l)))
	}
	types := r.n(int(n[0]))
	if !bytes.Contains(types, []byte{1}) {
		return fmt.Errorf("no 'None' security type offered: %v", types)
	}
	_, _ = nc.Write([]byte{1})
	if res := r.n(4); r.err != nil || binary.BigEndian.Uint32(res) != 0 {
		return fmt.Errorf("security result %v %v", res, r.err)
	}
	_, _ = nc.Write([]byte{1}) // shared
	init := r.n(24)
	if r.err != nil {
		return fmt.Errorf("no ServerInit: %w", r.err)
	}
	w, h := binary.BigEndian.Uint16(init[0:]), binary.BigEndian.Uint16(init[2:])
	bpp := init[4]
	name := r.n(int(binary.BigEndian.Uint32(init[20:])))
	fmt.Printf("screen: %dx%d, %d bits per pixel, %q\n", w, h, bpp, name)
	if w == 0 || h == 0 {
		return errors.New("the screen has no size")
	}
	// Raw encoding only; ask for the whole screen.
	_, _ = nc.Write([]byte{2, 0, 0, 1, 0, 0, 0, 0})
	req := []byte{3, 0, 0, 0, 0, 0, byte(w >> 8), byte(w), byte(h >> 8), byte(h)}
	_, _ = nc.Write(req)

	pixels, frames := 0, 0
	for frames < 2 {
		t := r.n(1)
		if r.err != nil {
			return fmt.Errorf("after %d frames: %w", frames, r.err)
		}
		switch t[0] {
		case 0: // FramebufferUpdate
			hdr := r.n(3)
			rects := int(binary.BigEndian.Uint16(hdr[1:]))
			for i := 0; i < rects && r.err == nil; i++ {
				rh := r.n(12)
				rw, rhh := int(binary.BigEndian.Uint16(rh[4:])), int(binary.BigEndian.Uint16(rh[6:]))
				enc := int32(binary.BigEndian.Uint32(rh[8:]))
				if enc != 0 {
					return fmt.Errorf("unexpected encoding %d", enc)
				}
				r.n(rw * rhh * int(bpp) / 8)
				pixels += rw * rhh
			}
			frames++
			fmt.Printf("screen: frame %d, %d rectangles\n", frames, rects)
			// The whole screen again (a still sign-in screen sends no changes).
			_, _ = nc.Write(req)
		case 1: // SetColourMapEntries
			hdr := r.n(5)
			r.n(int(binary.BigEndian.Uint16(hdr[3:])) * 6)
		case 2: // Bell
		case 3: // ServerCutText
			hdr := r.n(7)
			r.n(int(binary.BigEndian.Uint32(hdr[3:])))
		default:
			return fmt.Errorf("unknown server message %d", t[0])
		}
	}
	if pixels == 0 {
		return errors.New("frames arrived without any pixels")
	}
	fmt.Printf("screen: OK, %d pixels received\n", pixels)
	return nil
}

type reader struct {
	r   io.Reader
	err error
}

func (r *reader) n(n int) []byte {
	b := make([]byte, n)
	if r.err != nil {
		return b
	}
	_, r.err = io.ReadFull(r.r, b)
	return b
}
