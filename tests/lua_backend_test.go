package tests

// Dual-engine integration tests for the container-manage Lua backend.
//
// The tests install the real plugin ZIP into an in-process Extension-Host,
// put a directory of deterministic `docker`/`podman`/`sudo` shell mocks first
// on PATH, and exercise the HTTP + WebSocket surface end to end.
//
// Only files under tests/ are owned by this ticket; mock payloads mirror the
// Docker 29.x NDJSON and Podman 5.x JSON shapes the Lua drivers parse.

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/EziosWJ/Extension-Host/host"
	"github.com/coder/websocket"
)

// ---------------------------------------------------------------------------
// Fixture identities
// ---------------------------------------------------------------------------

var (
	webID  = strings.Repeat("a", 64)
	dbID   = strings.Repeat("b", 64)
	oldID  = strings.Repeat("c", 64)
	newID  = strings.Repeat("d", 64)
	pod1ID = "pod" + strings.Repeat("1", 60)
	pod2ID = "pod" + strings.Repeat("2", 60)

	nginxImageID    = "sha256:" + strings.Repeat("1", 64)
	postgresImageID = "sha256:" + strings.Repeat("2", 64)
	danglingImageID = "sha256:" + strings.Repeat("3", 64)

	podmanNginxImage    = "podimg" + strings.Repeat("1", 58)
	podmanPostgresImage = "podimg" + strings.Repeat("2", 58)
	podmanDanglingImage = "podimg" + strings.Repeat("3", 58)
)

// ---------------------------------------------------------------------------
// Plugin ZIP packaging
// ---------------------------------------------------------------------------

// packExtensionZip builds an in-memory plugin ZIP containing manifest.json,
// web/** and lua/** from the extension root (the parent of this tests dir).
func packExtensionZip(t *testing.T) []byte {
	t.Helper()
	root, err := filepath.Abs("..")
	if err != nil {
		t.Fatalf("resolve extension root: %v", err)
	}

	buf := &bytes.Buffer{}
	zw := zip.NewWriter(buf)

	addFile := func(rel string) error {
		full := filepath.Join(root, filepath.FromSlash(rel))
		info, statErr := os.Stat(full)
		if statErr != nil {
			if os.IsNotExist(statErr) {
				return nil
			}
			return statErr
		}
		data, readErr := os.ReadFile(full)
		if readErr != nil {
			return readErr
		}
		hdr := &zip.FileHeader{Name: rel, Method: zip.Deflate}
		hdr.SetMode(info.Mode())
		w, werr := zw.CreateHeader(hdr)
		if werr != nil {
			return werr
		}
		_, werr = w.Write(data)
		return werr
	}

	if err := addFile("manifest.json"); err != nil {
		t.Fatalf("add manifest.json: %v", err)
	}

	for _, dir := range []string{"web", "lua"} {
		base := filepath.Join(root, dir)
		if err := filepath.Walk(base, func(path string, info os.FileInfo, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			rel, relErr := filepath.Rel(root, path)
			if relErr != nil {
				return relErr
			}
			rel = filepath.ToSlash(rel)
			if info.IsDir() {
				_, werr := zw.CreateHeader(&zip.FileHeader{Name: rel + "/", Method: zip.Store})
				return werr
			}
			return addFile(rel)
		}); err != nil {
			t.Fatalf("walk %s: %v", dir, err)
		}
	}

	if err := zw.Close(); err != nil {
		t.Fatalf("close zip: %v", err)
	}
	return buf.Bytes()
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

type harness struct {
	t        *testing.T
	srv      *httptest.Server
	api      string
	events   string
	stateDir string
}

func newHarness(t *testing.T, mode string) *harness {
	t.Helper()

	stateDir := t.TempDir()
	binDir := writeMockBinaries(t, mode, stateDir)
	t.Setenv("PATH", binDir)

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	t.Cleanup(cancel)

	h, err := host.Open(ctx, host.Options{
		DataDir: t.TempDir(),
		Logger:  slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err != nil {
		t.Fatalf("open host: %v", err)
	}

	plugin, err := h.Install(ctx, bytes.NewReader(packExtensionZip(t)))
	if err != nil {
		_ = h.Close(context.Background())
		t.Fatalf("install plugin: %v", err)
	}
	if err := h.Enable(ctx, plugin.ID); err != nil {
		_ = h.Close(context.Background())
		t.Fatalf("enable plugin: %v", err)
	}

	srv := httptest.NewServer(h.Handler(host.HTTPOptions{}))
	t.Cleanup(func() {
		srv.Close()
		_ = h.Close(context.Background())
	})

	return &harness{
		t:        t,
		srv:      srv,
		api:      plugin.APIPath,
		events:   plugin.EventsPath,
		stateDir: stateDir,
	}
}

type apiResp struct {
	t    *testing.T
	code int
	raw  []byte
	val  any
}

func (h *harness) do(method, path string, payload any) *apiResp {
	h.t.Helper()

	var reader io.Reader
	if payload != nil {
		encoded, err := json.Marshal(payload)
		if err != nil {
			h.t.Fatalf("encode request %s %s: %v", method, path, err)
		}
		reader = bytes.NewReader(encoded)
	}

	req, err := http.NewRequest(method, h.srv.URL+h.api+path, reader)
	if err != nil {
		h.t.Fatalf("build request %s %s: %v", method, path, err)
	}
	if payload != nil {
		req.Header.Set("content-type", "application/json")
	}

	res, err := h.srv.Client().Do(req)
	if err != nil {
		h.t.Fatalf("%s %s: %v", method, path, err)
	}
	defer res.Body.Close()

	raw, err := io.ReadAll(res.Body)
	if err != nil {
		h.t.Fatalf("read body %s %s: %v", method, path, err)
	}

	var val any
	if len(bytes.TrimSpace(raw)) > 0 {
		_ = json.Unmarshal(raw, &val)
	}
	return &apiResp{t: h.t, code: res.StatusCode, raw: raw, val: val}
}

func (h *harness) get(path string) *apiResp { return h.do(http.MethodGet, path, nil) }
func (h *harness) post(path string, body any) *apiResp {
	return h.do(http.MethodPost, path, body)
}
func (h *harness) delete(path string) *apiResp { return h.do(http.MethodDelete, path, nil) }

func (h *harness) calls() string {
	data, err := os.ReadFile(filepath.Join(h.stateDir, "calls.log"))
	if err != nil {
		return ""
	}
	return string(data)
}

func (h *harness) dialEvents(ctx context.Context) *websocket.Conn {
	h.t.Helper()
	wsURL := "ws" + strings.TrimPrefix(h.srv.URL, "http") + h.events
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		h.t.Fatalf("dial events websocket: %v", err)
	}
	return conn
}

func (r *apiResp) expect(want int) *apiResp {
	if r.code != want {
		r.t.Fatalf("expected HTTP %d, got %d\nbody: %s", want, r.code, r.raw)
	}
	return r
}

func (r *apiResp) mapVal(t *testing.T) map[string]any {
	t.Helper()
	m, ok := r.val.(map[string]any)
	if !ok {
		t.Fatalf("expected JSON object, got %T\nbody: %s", r.val, r.raw)
	}
	return m
}

func (r *apiResp) arrVal(t *testing.T) []any {
	t.Helper()
	a, ok := r.val.([]any)
	if !ok {
		t.Fatalf("expected JSON array, got %T\nbody: %s", r.val, r.raw)
	}
	return a
}

// ---------------------------------------------------------------------------
// Generic JSON assertions
// ---------------------------------------------------------------------------

func asMap(t *testing.T, v any, what string) map[string]any {
	t.Helper()
	m, ok := v.(map[string]any)
	if !ok {
		t.Fatalf("%s: expected object, got %T", what, v)
	}
	return m
}

func asArr(t *testing.T, v any, what string) []any {
	t.Helper()
	a, ok := v.([]any)
	if !ok {
		t.Fatalf("%s: expected array, got %T", what, v)
	}
	return a
}

func numField(t *testing.T, m map[string]any, key string) float64 {
	t.Helper()
	v, ok := m[key]
	if !ok {
		t.Fatalf("missing numeric field %q in %v", key, m)
	}
	n, ok := v.(float64)
	if !ok {
		t.Fatalf("field %q: expected number, got %T", key, v)
	}
	return n
}

func strField(t *testing.T, m map[string]any, key string) string {
	t.Helper()
	v, ok := m[key]
	if !ok {
		t.Fatalf("missing string field %q in %v", key, m)
	}
	s, ok := v.(string)
	if !ok {
		t.Fatalf("field %q: expected string, got %T", key, v)
	}
	return s
}

func boolField(t *testing.T, m map[string]any, key string) bool {
	t.Helper()
	v, ok := m[key]
	if !ok {
		t.Fatalf("missing boolean field %q in %v", key, m)
	}
	b, ok := v.(bool)
	if !ok {
		t.Fatalf("field %q: expected bool, got %T", key, v)
	}
	return b
}

func mapField(t *testing.T, m map[string]any, key string) map[string]any {
	t.Helper()
	return asMap(t, m[key], key)
}

func arrField(t *testing.T, m map[string]any, key string) []any {
	t.Helper()
	return asArr(t, m[key], key)
}

// findIn finds the first object in list whose string field key == want.
func findIn(t *testing.T, list []any, key, want string) map[string]any {
	t.Helper()
	for _, item := range list {
		m, ok := item.(map[string]any)
		if !ok {
			continue
		}
		if s, ok := m[key].(string); ok && s == want {
			return m
		}
	}
	t.Fatalf("no item with %s == %q in %v", key, want, list)
	return nil
}

func wantNum(t *testing.T, m map[string]any, key string, want float64) {
	t.Helper()
	if got := numField(t, m, key); got != want {
		t.Fatalf("field %q: want %v, got %v", key, want, got)
	}
}

func wantStr(t *testing.T, m map[string]any, key string, want string) {
	t.Helper()
	if got := strField(t, m, key); got != want {
		t.Fatalf("field %q: want %q, got %q", key, want, got)
	}
}

func wantBool(t *testing.T, m map[string]any, key string, want bool) {
	t.Helper()
	if got := boolField(t, m, key); got != want {
		t.Fatalf("field %q: want %v, got %v", key, want, got)
	}
}

// ---------------------------------------------------------------------------
// Mock binaries
// ---------------------------------------------------------------------------

func firstExisting(paths ...string) string {
	for _, p := range paths {
		if _, err := os.Stat(p); err == nil {
			return p
		}
	}
	return paths[0]
}

func writeMockBinaries(t *testing.T, mode, stateDir string) string {
	t.Helper()

	binDir := t.TempDir()
	catPath := firstExisting("/bin/cat", "/usr/bin/cat")
	sleepPath := firstExisting("/usr/bin/sleep", "/bin/sleep")

	render := func(content string) string {
		return strings.NewReplacer(
			"__STATE_DIR__", stateDir,
			"__CAT__", catPath,
			"__SLEEP__", sleepPath,
			"__WEBID__", webID,
			"__DBID__", dbID,
			"__OLDID__", oldID,
			"__NEWID__", newID,
			"__POD1__", pod1ID,
			"__POD2__", pod2ID,
			"__NGINXID__", nginxImageID,
			"__PGID__", postgresImageID,
			"__DANGLINGID__", danglingImageID,
			"__PIMG1__", podmanNginxImage,
			"__PIMG2__", podmanPostgresImage,
			"__PIMG3__", podmanDanglingImage,
		).Replace(content)
	}

	writeFile := func(path, content string, perm os.FileMode) {
		if err := os.WriteFile(path, []byte(render(content)), perm); err != nil {
			t.Fatalf("write %s: %v", path, err)
		}
	}
	writeScript := func(name, content string) {
		writeFile(filepath.Join(binDir, name), content, 0o755)
	}
	writeState := func(name, content string) {
		writeFile(filepath.Join(stateDir, name), content, 0o644)
	}

	// Minimal utilities so a PATH containing only binDir still lets the mocks
	// run (`cat`, `sleep`, `env`, `sh`, `echo`).
	for _, name := range []string{"sh", "sleep", "env", "cat", "echo"} {
		var target string
		switch name {
		case "sh":
			target = firstExisting("/bin/sh", "/usr/bin/sh")
		case "sleep":
			target = sleepPath
		case "env":
			target = firstExisting("/usr/bin/env", "/bin/env")
		case "cat":
			target = catPath
		case "echo":
			target = firstExisting("/bin/echo", "/usr/bin/echo")
		}
		if err := os.Symlink(target, filepath.Join(binDir, name)); err != nil {
			t.Fatalf("symlink %s -> %s: %v", name, target, err)
		}
	}

	switch mode {
	case "not_installed":
		return binDir
	case "stopped":
		writeScript("docker", dockerFailureScript("Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?"))
		return binDir
	case "permission_denied":
		writeScript("docker", dockerFailureScript("Got permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock"))
		return binDir
	case "docker", "dual", "sudo_ok", "sudo_fail":
		// Supported modes, handled below.
	default:
		t.Fatalf("unknown mock mode %q", mode)
	}

	writeDockerData(t, writeState)
	writeScript("docker", dockerScript)

	if mode == "dual" {
		writePodmanData(t, writeState)
		writeScript("podman", podmanScript)
	}

	if mode == "sudo_fail" {
		writeScript("sudo", sudoFailureScript)
	} else {
		writeScript("sudo", sudoSuccessScript)
	}

	return binDir
}

const sudoSuccessScript = `#!/bin/sh
D='__STATE_DIR__'
printf '%s\n' "sudo $*" >> "$D/calls.log"
while [ $# -gt 0 ]; do
  if [ "$1" = "--" ]; then
    shift
    break
  fi
  shift
done
exec "$@"
`

const sudoFailureScript = `#!/bin/sh
D='__STATE_DIR__'
printf '%s\n' "sudo $*" >> "$D/calls.log"
printf '%s\n' 'sudo: a password is required' >&2
exit 1
`

// dockerFailureScript is a tiny helper because the message is substituted.
func dockerFailureScript(message string) string {
	return strings.ReplaceAll(dockerFailureScriptTemplate, "__MESSAGE__", message)
}

const dockerFailureScriptTemplate = `#!/bin/sh
D='__STATE_DIR__'
printf '%s\n' "docker $*" >> "$D/calls.log"
printf '%s\n' '__MESSAGE__' >&2
exit 1
`

const dockerScript = `#!/bin/sh
D='__STATE_DIR__'
CAT='__CAT__'
SLEEP='__SLEEP__'
printf '%s\n' "docker $*" >> "$D/calls.log"

while [ $# -gt 0 ]; do
  case "$1" in
    -H|--host) shift 2 ;;
    -H=*|--host=*) shift ;;
    -*) shift ;;
    *) break ;;
  esac
done
sub="$1"
if [ $# -gt 0 ]; then shift; fi

container_key() {
  case "$1" in
    aaaa*) printf '%s\n' aaaa ;;
    bbbb*) printf '%s\n' bbbb ;;
    cccc*) printf '%s\n' cccc ;;
    dddd*) printf '%s\n' dddd ;;
    *) printf '%s\n' aaaa ;;
  esac
}

emit_inspect() {
  first=1
  printf '['
  for id in "$@"; do
    if [ "$first" = 1 ]; then first=0; else printf ','; fi
    case "$id" in
      aaaa*) "$CAT" "$D/container_aaaa.json" ;;
      bbbb*) "$CAT" "$D/container_bbbb.json" ;;
      cccc*) "$CAT" "$D/container_cccc.json" ;;
      dddd*) "$CAT" "$D/container_dddd.json" ;;
      *) "$CAT" "$D/container_generic.json" ;;
    esac
  done
  printf ']'
}

case "$sub" in
  info) "$CAT" "$D/docker_info.json" ;;
  version) "$CAT" "$D/docker_version.json" ;;
  compose) printf '%s\n' '2.40.3' ;;
  ps) "$CAT" "$D/docker_ps.ndjson" ;;
  images) "$CAT" "$D/docker_images.ndjson" ;;
  system) "$CAT" "$D/docker_df.ndjson" ;;
  stats)
    prev=""
    id=""
    for a in "$@"; do
      if [ "$prev" = "--format" ]; then prev=""; continue; fi
      case "$a" in
        --format) prev="--format"; continue ;;
        -*) continue ;;
      esac
      id="$a"
    done
    if [ -n "$id" ]; then
      key=$(container_key "$id")
      if [ -f "$D/docker_stats_$key.ndjson" ]; then
        "$CAT" "$D/docker_stats_$key.ndjson"
      else
        "$CAT" "$D/docker_stats_aaaa.ndjson"
      fi
    else
      "$CAT" "$D/docker_stats_all.ndjson"
    fi ;;
  logs)
    follow=0
    for a in "$@"; do
      if [ "$a" = "-f" ]; then follow=1; fi
    done
    if [ "$follow" = 1 ]; then
      printf '%s\n' '2026-11-24T12:25:03.100000000Z stream line one'
      printf '%s\n' '2026-11-24T12:25:04.200000000Z stream line two'
      printf '%s' "$$" > "$D/stream.pid"
      exec "$SLEEP" 30
    else
      "$CAT" "$D/docker_logs.txt"
    fi ;;
  run) "$CAT" "$D/new_container_id" ;;
  exec)
    cwd=""
    if [ "$1" = "-w" ]; then
      cwd="$2"
      shift 2
    fi
    shift
    wrapped=""
    for a in "$@"; do wrapped="$a"; done
    if [ -n "$cwd" ] && [ -d "$cwd" ]; then cd "$cwd" || exit 1; fi
    exec /bin/sh -c "$wrapped" ;;
  inspect) emit_inspect "$@" ;;
  container)
    if [ "$1" = "prune" ]; then "$CAT" "$D/prune_containers.txt"; else exit 0; fi ;;
  image)
    if [ "$1" = "prune" ]; then "$CAT" "$D/prune_images.txt"; else exit 0; fi ;;
  network)
    action="$1"
    if [ $# -gt 0 ]; then shift; fi
    case "$action" in
      ls) "$CAT" "$D/docker_networks.ndjson" ;;
      inspect)
        first=1
        printf '['
        for id in "$@"; do
          if [ "$first" = 1 ]; then first=0; else printf ','; fi
          case "$id" in
            net_bridge_id) "$CAT" "$D/network_bridge.json" ;;
            net_shop_default_id) "$CAT" "$D/network_shop_default.json" ;;
            net_host_id) "$CAT" "$D/network_host.json" ;;
            net_new_id) "$CAT" "$D/network_testnet.json" ;;
            *) "$CAT" "$D/network_generic.json" ;;
          esac
        done
        printf ']' ;;
      create) printf '%s\n' 'net_new_id' ;;
      rm|disconnect) exit 0 ;;
      *) exit 0 ;;
    esac ;;
  volume)
    action="$1"
    if [ $# -gt 0 ]; then shift; fi
    case "$action" in
      ls) "$CAT" "$D/docker_volumes.ndjson" ;;
      inspect)
        first=1
        printf '['
        for name in "$@"; do
          if [ "$first" = 1 ]; then first=0; else printf ','; fi
          case "$name" in
            shop_pgdata) "$CAT" "$D/volume_shop_pgdata.json" ;;
            stale_vol) "$CAT" "$D/volume_stale_vol.json" ;;
            newvol) "$CAT" "$D/volume_newvol.json" ;;
            *) "$CAT" "$D/volume_generic.json" ;;
          esac
        done
        printf ']' ;;
      create)
        name=""
        for a in "$@"; do name="$a"; done
        printf '%s\n' "$name" ;;
      prune) "$CAT" "$D/prune_volumes.txt" ;;
      rm) exit 0 ;;
      *) exit 0 ;;
    esac ;;
  tag|rmi|rm|start|stop|restart|pause|unpause) exit 0 ;;
  *) exit 0 ;;
esac
`

const podmanScript = `#!/bin/sh
D='__STATE_DIR__'
CAT='__CAT__'
SLEEP='__SLEEP__'
printf '%s\n' "podman $*" >> "$D/calls.log"

while [ $# -gt 0 ]; do
  case "$1" in
    -H|--host) shift 2 ;;
    -H=*|--host=*) shift ;;
    -*) shift ;;
    *) break ;;
  esac
done
sub="$1"
if [ $# -gt 0 ]; then shift; fi

emit_inspect() {
  first=1
  printf '['
  for id in "$@"; do
    if [ "$first" = 1 ]; then first=0; else printf ','; fi
    case "$id" in
      pod111*) "$CAT" "$D/podman_container_pod1.json" ;;
      pod222*) "$CAT" "$D/podman_container_pod2.json" ;;
      *) "$CAT" "$D/podman_container_generic.json" ;;
    esac
  done
  printf ']'
}

case "$sub" in
  info) "$CAT" "$D/podman_info.json" ;;
  version) "$CAT" "$D/podman_version.json" ;;
  compose) printf '%s\n' 'podman-compose version 1.3.0' ;;
  ps) "$CAT" "$D/podman_ps.json" ;;
  images) "$CAT" "$D/podman_images.json" ;;
  system) "$CAT" "$D/podman_df.json" ;;
  stats)
    prev=""
    id=""
    for a in "$@"; do
      if [ "$prev" = "--format" ]; then prev=""; continue; fi
      case "$a" in
        --format) prev="--format"; continue ;;
        -*) continue ;;
      esac
      id="$a"
    done
    if [ -n "$id" ]; then
      case "$id" in
        pod111*) "$CAT" "$D/podman_stats_pod1.json" ;;
        pod222*) "$CAT" "$D/podman_stats_pod2.json" ;;
        *) "$CAT" "$D/podman_stats_pod1.json" ;;
      esac
    else
      "$CAT" "$D/podman_stats_all.json"
    fi ;;
  logs)
    follow=0
    for a in "$@"; do
      if [ "$a" = "-f" ]; then follow=1; fi
    done
    if [ "$follow" = 1 ]; then
      printf '%s\n' '2026-11-24T12:25:03.100000000Z stream line one'
      printf '%s\n' '2026-11-24T12:25:04.200000000Z stream line two'
      printf '%s' "$$" > "$D/stream.pid"
      exec "$SLEEP" 30
    else
      "$CAT" "$D/podman_logs.txt"
    fi ;;
  run) "$CAT" "$D/new_container_id" ;;
  exec)
    cwd=""
    if [ "$1" = "-w" ]; then
      cwd="$2"
      shift 2
    fi
    shift
    wrapped=""
    for a in "$@"; do wrapped="$a"; done
    if [ -n "$cwd" ] && [ -d "$cwd" ]; then cd "$cwd" || exit 1; fi
    exec /bin/sh -c "$wrapped" ;;
  inspect) emit_inspect "$@" ;;
  container)
    if [ "$1" = "prune" ]; then "$CAT" "$D/prune_containers.txt"; else exit 0; fi ;;
  image)
    if [ "$1" = "prune" ]; then "$CAT" "$D/prune_images.txt"; else exit 0; fi ;;
  network)
    action="$1"
    if [ $# -gt 0 ]; then shift; fi
    case "$action" in
      ls) "$CAT" "$D/podman_networks.json" ;;
      inspect)
        first=1
        printf '['
        for id in "$@"; do
          if [ "$first" = 1 ]; then first=0; else printf ','; fi
          case "$id" in
            podnet1) "$CAT" "$D/podman_network_podman.json" ;;
            podnet2) "$CAT" "$D/podman_network_shop.json" ;;
            *) "$CAT" "$D/podman_network_generic.json" ;;
          esac
        done
        printf ']' ;;
      create) printf '%s\n' 'podnet_new' ;;
      rm|disconnect) exit 0 ;;
      *) exit 0 ;;
    esac ;;
  volume)
    action="$1"
    if [ $# -gt 0 ]; then shift; fi
    case "$action" in
      ls) "$CAT" "$D/podman_volumes.json" ;;
      inspect)
        first=1
        printf '['
        for name in "$@"; do
          if [ "$first" = 1 ]; then first=0; else printf ','; fi
          case "$name" in
            pod_pgdata) "$CAT" "$D/podman_volume_pgdata.json" ;;
            pod_stale) "$CAT" "$D/podman_volume_stale.json" ;;
            *) "$CAT" "$D/podman_volume_generic.json" ;;
          esac
        done
        printf ']' ;;
      create)
        name=""
        for a in "$@"; do name="$a"; done
        printf '%s\n' "$name" ;;
      prune) "$CAT" "$D/prune_volumes.txt" ;;
      rm) exit 0 ;;
      *) exit 0 ;;
    esac ;;
  tag|rmi|rm|start|stop|restart|pause|unpause) exit 0 ;;
  *) exit 0 ;;
esac
`

// ---------------------------------------------------------------------------
// Docker fixture data
// ---------------------------------------------------------------------------

func writeDockerData(t *testing.T, write func(name, content string)) {
	t.Helper()

	write("docker_info.json", `{
  "ServerVersion": "29.0.0",
  "OSType": "linux",
  "Architecture": "x86_64",
  "KernelVersion": "6.8.0-45-generic",
  "DefaultRuntime": "runc",
  "CgroupDriver": "systemd",
  "Driver": "overlay2",
  "NCPU": 8,
  "MemTotal": 33025482752,
  "Containers": 3,
  "ContainersRunning": 2,
  "Images": 3,
  "SecurityOptions": ["name=seccomp,profile=builtin"],
  "ClientInfo": {
    "Version": "29.0.0",
    "ApiVersion": "1.52",
    "Plugins": [{"Name": "compose", "Version": "2.40.3"}]
  }
}
`)

	write("docker_version.json", `{"Client":{"Version":"29.0.0","ApiVersion":"1.52"},"Server":{"Version":"29.0.0","ApiVersion":"1.52"}}
`)

	write("docker_ps.ndjson", `{"ID":"__WEBID__","Names":"shop-web-1","Image":"nginx:1.27","State":"running","Status":"Up 2 hours (healthy)","Ports":"0.0.0.0:8080->80/tcp, [::]:8080->80/tcp","CreatedAt":"2026-11-24 20:25:03 +0800 CST","Labels":"com.docker.compose.project=shop,com.docker.compose.service=web","HealthStatus":"healthy"}
{"ID":"__DBID__","Names":"shop-db-1","Image":"postgres:16","State":"running","Status":"Up 2 hours (unhealthy)","Ports":"0.0.0.0:5432->5432/tcp, [::]:5432->5432/tcp","CreatedAt":"2026-11-24 20:25:04 +0800 CST","Labels":"com.docker.compose.project=shop,com.docker.compose.service=db","HealthStatus":"unhealthy"}
{"ID":"__OLDID__","Names":"old-batch","Image":"alpine:3.20","State":"exited","Status":"Exited (42) 3 hours ago","Ports":"","CreatedAt":"2026-11-24 20:25:05 +0800 CST","Labels":"","HealthStatus":"","ExitCode":42}
`)

	webStats := `{"ID":"__WEBID__","Name":"shop-web-1","CPUPerc":"4.52%","MemUsage":"120.5MiB / 30.78GiB","MemPerc":"0.38%","NetIO":"1.2MB / 3.4MB","BlockIO":"0B / 0B","PIDs":12}
`
	dbStats := `{"ID":"__DBID__","Name":"shop-db-1","CPUPerc":"1.25%","MemUsage":"65.11MiB / 30.78GiB","MemPerc":"0.21%","NetIO":"512kB / 256kB","BlockIO":"0B / 4.1MB","PIDs":8}
`
	newStats := `{"ID":"__NEWID__","Name":"redis","CPUPerc":"0.50%","MemUsage":"10.00MiB / 30.78GiB","MemPerc":"0.03%","NetIO":"0B / 0B","BlockIO":"0B / 0B","PIDs":5}
`
	write("docker_stats_all.ndjson", webStats+dbStats)
	write("docker_stats_aaaa.ndjson", webStats)
	write("docker_stats_bbbb.ndjson", dbStats)
	write("docker_stats_dddd.ndjson", newStats)

	write("docker_images.ndjson", `{"ID":"__NGINXID__","Repository":"nginx","Tag":"1.27","Digest":"sha256:4444444444444444444444444444444444444444444444444444444444444444","Size":"142MB","CreatedAt":"2026-11-20 10:00:00 +0800 CST","Architecture":"amd64","Os":"linux"}
{"ID":"__NGINXID__","Repository":"nginx","Tag":"latest","Digest":"sha256:4444444444444444444444444444444444444444444444444444444444444444","Size":"142MB","CreatedAt":"2026-11-20 10:00:00 +0800 CST","Architecture":"amd64","Os":"linux"}
{"ID":"__PGID__","Repository":"postgres","Tag":"16","Digest":"sha256:5555555555555555555555555555555555555555555555555555555555555555","Size":"432MB","CreatedAt":"2026-11-21 10:00:00 +0800 CST","Architecture":"amd64","Os":"linux"}
{"ID":"__DANGLINGID__","Repository":"<none>","Tag":"<none>","Digest":"<none>","Size":"58.3MB","CreatedAt":"2026-11-10 10:00:00 +0800 CST","Architecture":"amd64","Os":"linux"}
`)

	write("docker_networks.ndjson", `{"ID":"net_bridge_id","Name":"bridge","Driver":"bridge","Scope":"local","Internal":false,"CreatedAt":"2026-11-01 00:00:00 +0000 UTC","Labels":""}
{"ID":"net_shop_default_id","Name":"shop_default","Driver":"bridge","Scope":"local","Internal":false,"CreatedAt":"2026-11-24 20:25:00 +0800 CST","Labels":"com.docker.compose.network=default"}
{"ID":"net_host_id","Name":"host","Driver":"host","Scope":"local","Internal":false,"CreatedAt":"2026-11-01 00:00:00 +0000 UTC","Labels":""}
`)

	write("network_bridge.json", `{"Name":"bridge","Id":"net_bridge_id","Created":"2026-11-01T00:00:00Z","Scope":"local","Driver":"bridge","EnableIPv6":false,"IPAM":{"Driver":"default","Config":[{"Subnet":"172.17.0.0/16","Gateway":"172.17.0.1"}]},"Internal":false,"Labels":{},"Containers":{},"Options":{}}
`)
	write("network_shop_default.json", `{"Name":"shop_default","Id":"net_shop_default_id","Created":"2026-11-24T12:25:00Z","Scope":"local","Driver":"bridge","EnableIPv6":false,"IPAM":{"Driver":"default","Config":[{"Subnet":"172.18.0.0/16","Gateway":"172.18.0.1"}]},"Internal":false,"Labels":{"com.docker.compose.network":"default"},"Containers":{"__WEBID__":{"Name":"shop-web-1","IPv4Address":"172.18.0.2/16","MacAddress":"02:42:ac:12:00:02"},"__DBID__":{"Name":"shop-db-1","IPv4Address":"172.18.0.3/16","MacAddress":"02:42:ac:12:00:03"}},"Options":{}}
`)
	write("network_host.json", `{"Name":"host","Id":"net_host_id","Created":"2026-11-01T00:00:00Z","Scope":"local","Driver":"host","IPAM":{"Driver":"default","Config":[]},"Internal":false,"Labels":{},"Containers":{},"Options":{}}
`)
	write("network_testnet.json", `{"Name":"testnet","Id":"net_new_id","Created":"2026-11-28T00:00:00Z","Scope":"local","Driver":"bridge","EnableIPv6":false,"IPAM":{"Driver":"default","Config":[{"Subnet":"10.20.0.0/24","Gateway":"10.20.0.1"}]},"Internal":false,"Labels":{},"Containers":{},"Options":{}}
`)
	write("network_generic.json", `{"Name":"generic","Id":"net_generic_id","Created":"2026-11-28T00:00:00Z","Scope":"local","Driver":"bridge","IPAM":{"Driver":"default","Config":[]},"Internal":false,"Labels":{},"Containers":{},"Options":{}}
`)

	write("docker_volumes.ndjson", `{"Name":"shop_pgdata","Driver":"local","Mountpoint":"/var/lib/docker/volumes/shop_pgdata/_data","Scope":"local","CreatedAt":"2026-11-24 20:25:00 +0800 CST","Labels":"com.docker.compose.volume=pgdata","Size":"0B"}
{"Name":"stale_vol","Driver":"local","Mountpoint":"/var/lib/docker/volumes/stale_vol/_data","Scope":"local","CreatedAt":"2026-11-10 09:00:00 +0800 CST","Labels":"","Size":"1.2GB"}
`)

	write("volume_shop_pgdata.json", `{"Name":"shop_pgdata","Driver":"local","Mountpoint":"/var/lib/docker/volumes/shop_pgdata/_data","CreatedAt":"2026-11-24T12:25:00Z","Labels":{"com.docker.compose.volume":"pgdata"},"Scope":"local","Options":{}}
`)
	write("volume_stale_vol.json", `{"Name":"stale_vol","Driver":"local","Mountpoint":"/var/lib/docker/volumes/stale_vol/_data","CreatedAt":"2026-11-10T09:00:00Z","Labels":{},"Scope":"local","Options":{}}
`)
	write("volume_newvol.json", `{"Name":"newvol","Driver":"local","Mountpoint":"/var/lib/docker/volumes/newvol/_data","CreatedAt":"2026-11-28T00:00:00Z","Labels":{},"Scope":"local","Options":{}}
`)
	write("volume_generic.json", `{"Name":"generic","Driver":"local","Mountpoint":"/var/lib/docker/volumes/generic/_data","CreatedAt":"2026-11-28T00:00:00Z","Labels":{},"Scope":"local","Options":{}}
`)

	write("docker_df.ndjson", `{"Type":"Images","TotalCount":3,"Active":2,"Size":"11.23GB (88%)","Reclaimable":"3.1GB (27%)"}
{"Type":"Containers","TotalCount":3,"Active":2,"Size":"120MB (2%)","Reclaimable":"0B (0%)"}
{"Type":"Local Volumes","TotalCount":2,"Active":1,"Size":"2.4GB (19%)","Reclaimable":"1.2GB (50%)"}
{"Type":"Build Cache","TotalCount":0,"Active":0,"Size":"0B","Reclaimable":"0B"}
`)

	write("docker_logs.txt", `2026-11-24T12:00:00.000000000Z booting
2026-11-24T12:00:01.000000000Z ready
2026-11-24T12:00:02.000000000Z serving
`)

	write("new_container_id", "__NEWID__\n")

	write("prune_containers.txt", `Deleted Containers:
__OLDID__
Total reclaimed space: 1.2MB
`)
	write("prune_images.txt", `Deleted Images:
untagged: old:1
deleted: sha256:3333333333333333333333333333333333333333333333333333333333333333
Total reclaimed space: 250MB
`)
	write("prune_volumes.txt", `Deleted Volumes:
stale_vol
Total reclaimed space: 1.2GB
`)

	write("container_aaaa.json", `{"Id":"__WEBID__","Name":"/shop-web-1","Created":"2026-11-24T12:25:03.000000000Z","State":{"Status":"running","Running":true,"ExitCode":0,"StartedAt":"2026-11-24T12:25:05.000000000Z","Health":{"Status":"healthy"}},"Config":{"Hostname":"aaaa","Image":"nginx:1.27","Cmd":["nginx","-g","daemon off;"],"Entrypoint":["/docker-entrypoint.sh"],"Env":["PATH=/usr/local/sbin:/usr/local/bin","NGINX_VERSION=1.27"],"Labels":{"com.docker.compose.project":"shop","com.docker.compose.service":"web","com.docker.compose.project.working_dir":"/home/u/shop"},"WorkingDir":"/usr/share/nginx/html","User":"nginx"},"HostConfig":{"Memory":536870912,"RestartPolicy":{"Name":"unless-stopped"}},"NetworkSettings":{"Ports":{"80/tcp":[{"HostIp":"0.0.0.0","HostPort":"8080"},{"HostIp":"::","HostPort":"8080"}]},"Networks":{"shop_default":{"IPAddress":"172.18.0.2","Gateway":"172.18.0.1","MacAddress":"02:42:ac:12:00:02"}}},"Mounts":[]}
`)
	write("container_bbbb.json", `{"Id":"__DBID__","Name":"/shop-db-1","Created":"2026-11-24T12:25:04.000000000Z","State":{"Status":"running","Running":true,"ExitCode":0,"StartedAt":"2026-11-24T12:25:05.000000000Z","Health":{"Status":"unhealthy"}},"Config":{"Hostname":"bbbb","Image":"postgres:16","Cmd":["postgres"],"Entrypoint":["docker-entrypoint.sh"],"Env":["POSTGRES_PASSWORD=secret","POSTGRES_DB=shop"],"Labels":{"com.docker.compose.project":"shop","com.docker.compose.service":"db"},"WorkingDir":"","User":""},"HostConfig":{"Memory":1073741824,"RestartPolicy":{"Name":"always"}},"NetworkSettings":{"Ports":{"5432/tcp":[{"HostIp":"0.0.0.0","HostPort":"5432"},{"HostIp":"::","HostPort":"5432"}]},"Networks":{"shop_default":{"IPAddress":"172.18.0.3","Gateway":"172.18.0.1","MacAddress":"02:42:ac:12:00:03"}}},"Mounts":[{"Type":"volume","Name":"shop_pgdata","Source":"/var/lib/docker/volumes/shop_pgdata/_data","Destination":"/var/lib/postgresql/data","RW":true,"Mode":"z"}]}
`)
	write("container_cccc.json", `{"Id":"__OLDID__","Name":"/old-batch","Created":"2026-11-24T12:25:05.000000000Z","State":{"Status":"exited","Running":false,"ExitCode":42,"StartedAt":"2026-11-24T12:25:06.000000000Z","FinishedAt":"2026-11-24T13:25:06.000000000Z"},"Config":{"Hostname":"cccc","Image":"alpine:3.20","Cmd":["sh","-c","exit 42"],"Entrypoint":["/bin/sh"],"Env":[],"Labels":{},"WorkingDir":"/","User":""},"HostConfig":{"Memory":0,"RestartPolicy":{"Name":"no"}},"NetworkSettings":{"Ports":{},"Networks":{"bridge":{}}},"Mounts":[]}
`)
	write("container_dddd.json", `{"Id":"__NEWID__","Name":"/redis","Created":"2026-11-28T00:00:00.000000000Z","State":{"Status":"running","Running":true,"ExitCode":0,"StartedAt":"2026-11-28T00:00:01.000000000Z","Health":{}},"Config":{"Hostname":"dddd","Image":"redis:7","Cmd":["redis-server"],"Entrypoint":["docker-entrypoint.sh"],"Env":["REDIS_VERSION=7.4"],"Labels":{},"WorkingDir":"/data","User":""},"HostConfig":{"Memory":0,"RestartPolicy":{"Name":"no"}},"NetworkSettings":{"Ports":{"6379/tcp":[]},"Networks":{"bridge":{"IPAddress":"172.17.0.2","Gateway":"172.17.0.1","MacAddress":"02:42:ac:11:00:02"}}},"Mounts":[]}
`)
	write("container_generic.json", `{"Id":"generic","Name":"/generic","Created":"2026-11-28T00:00:00.000000000Z","State":{"Status":"running","Running":true,"ExitCode":0,"StartedAt":"2026-11-28T00:00:01.000000000Z"},"Config":{"Hostname":"generic","Image":"alpine:3.20","Cmd":["sh"],"Entrypoint":["/bin/sh"],"Env":[],"Labels":{},"WorkingDir":"/","User":""},"HostConfig":{"Memory":0,"RestartPolicy":{"Name":"no"}},"NetworkSettings":{"Ports":{},"Networks":{}},"Mounts":[]}
`)
}

// ---------------------------------------------------------------------------
// Podman fixture data
// ---------------------------------------------------------------------------

func writePodmanData(t *testing.T, write func(name, content string)) {
	t.Helper()

	write("podman_info.json", `{
  "host": {
    "arch": "amd64",
    "os": "linux",
    "cpus": 4,
    "memTotal": 8589934592,
    "kernel": "6.8.0-45-generic",
    "cgroupManager": "systemd",
    "security": {"rootless": true},
    "ociRuntime": {"name": "crun"}
  },
  "store": {
    "containerStore": {"number": 2, "running": 1},
    "imageStore": {"number": 3},
    "graphDriverName": "overlay"
  },
  "version": {"Version": "5.4.1", "APIVersion": "5.0.0"}
}
`)

	write("podman_version.json", `{"Client":{"Version":"5.4.1","ApiVersion":"5.0.0"},"Server":{"Version":"5.4.1","ApiVersion":"5.0.0"}}
`)

	write("podman_ps.json", `[
{"Id":"__POD1__","Names":["pod-web-1"],"Image":"docker.io/library/nginx:1.27","State":"running","Status":"Up 3 hours (healthy)","Ports":[{"host_ip":"0.0.0.0","container_port":80,"host_port":8080,"protocol":"tcp"},{"host_ip":"::","container_port":80,"host_port":8080,"protocol":"tcp"}],"CreatedAt":"2026-11-24T12:25:03Z","StartedAt":"2026-11-24T12:25:05Z","Labels":{"com.docker.compose.project":"shop","com.docker.compose.service":"web"},"Networks":["podman"],"HealthStatus":"healthy","ExitCode":0},
{"Id":"__POD2__","Names":["pod-db-1"],"Image":"docker.io/library/postgres:16","State":"exited","Status":"Exited (0) 2 hours ago","Ports":[],"CreatedAt":"2026-11-24T12:25:04Z","Labels":{},"Networks":["podman"],"ExitCode":0}
]
`)

	write("podman_stats_all.json", `[{"id":"__POD1__","name":"pod-web-1","cpu_percent":"2.00%","mem_usage":"48.25MiB / 8GiB","mem_percent":"0.59%","net_io":"1.1MB / 2.2MB","block_io":"0B / 0B","pids":10}]
`)
	write("podman_stats_pod1.json", `[{"id":"__POD1__","name":"pod-web-1","cpu_percent":"2.00%","mem_usage":"48.25MiB / 8GiB","mem_percent":"0.59%","net_io":"1.1MB / 2.2MB","block_io":"0B / 0B","pids":10}]
`)
	write("podman_stats_pod2.json", `[]
`)

	write("podman_images.json", `[
{"Id":"__PIMG1__","Names":["docker.io/library/nginx:1.27","docker.io/library/nginx:latest"],"Size":142000000,"CreatedAt":"2026-11-20T10:00:00Z","Arch":"amd64","Os":"linux"},
{"Id":"__PIMG2__","Names":["docker.io/library/postgres:16"],"Size":432000000,"CreatedAt":"2026-11-21T10:00:00Z","Arch":"amd64","Os":"linux"},
{"Id":"__PIMG3__","Names":[],"Size":58300000,"CreatedAt":"2026-11-10T10:00:00Z","Arch":"amd64","Os":"linux"}
]
`)

	write("podman_networks.json", `[
{"id":"podnet1","name":"podman","driver":"bridge","network_interface":"podman0","subnets":[{"subnet":"10.88.0.0/16","gateway":"10.88.0.1"}],"created":"2026-11-01T00:00:00Z","labels":{},"internal":false},
{"id":"podnet2","name":"shop_default","driver":"bridge","network_interface":"podman1","subnets":[{"subnet":"10.89.0.0/16","gateway":"10.89.0.1"}],"created":"2026-11-24T12:25:00Z","labels":{"com.docker.compose.network":"default"},"internal":false}
]
`)
	write("podman_network_podman.json", `{"id":"podnet1","name":"podman","driver":"bridge","network_interface":"podman0","subnets":[{"subnet":"10.88.0.0/16","gateway":"10.88.0.1"}],"created":"2026-11-01T00:00:00Z","labels":{},"internal":false}
`)
	write("podman_network_shop.json", `{"id":"podnet2","name":"shop_default","driver":"bridge","network_interface":"podman1","subnets":[{"subnet":"10.89.0.0/16","gateway":"10.89.0.1"}],"created":"2026-11-24T12:25:00Z","labels":{"com.docker.compose.network":"default"},"internal":false}
`)
	write("podman_network_generic.json", `{"id":"podnet_generic","name":"generic","driver":"bridge","subnets":[],"created":"2026-11-28T00:00:00Z","labels":{},"internal":false}
`)

	write("podman_volumes.json", `[
{"Name":"pod_pgdata","Driver":"local","Mountpoint":"/home/u/.local/share/containers/storage/volumes/pod_pgdata/_data","Scope":"local","CreatedAt":"2026-11-24T12:25:00Z","Labels":{},"Size":0},
{"Name":"pod_stale","Driver":"local","Mountpoint":"/home/u/.local/share/containers/storage/volumes/pod_stale/_data","Scope":"local","CreatedAt":"2026-11-10T09:00:00Z","Labels":{},"Size":0}
]
`)
	write("podman_volume_pgdata.json", `{"Name":"pod_pgdata","Driver":"local","Mountpoint":"/home/u/.local/share/containers/storage/volumes/pod_pgdata/_data","CreatedAt":"2026-11-24T12:25:00Z","Labels":{},"Scope":"local"}
`)
	write("podman_volume_stale.json", `{"Name":"pod_stale","Driver":"local","Mountpoint":"/home/u/.local/share/containers/storage/volumes/pod_stale/_data","CreatedAt":"2026-11-10T09:00:00Z","Labels":{},"Scope":"local"}
`)
	write("podman_volume_generic.json", `{"Name":"generic","Driver":"local","Mountpoint":"/home/u/.local/share/containers/storage/volumes/generic/_data","CreatedAt":"2026-11-28T00:00:00Z","Labels":{},"Scope":"local"}
`)

	write("podman_df.json", `[
{"Type":"Images","TotalCount":3,"Active":1,"Size":574000000,"Reclaimable":58300000},
{"Type":"Containers","TotalCount":2,"Active":1,"Size":12000000,"Reclaimable":0},
{"Type":"Local Volumes","TotalCount":2,"Active":1,"Size":2400000000,"Reclaimable":0},
{"Type":"Build Cache","TotalCount":0,"Active":0,"Size":0,"Reclaimable":0}
]
`)

	write("podman_logs.txt", `2026-11-24T12:00:00.000000000Z booting
2026-11-24T12:00:01.000000000Z ready
2026-11-24T12:00:02.000000000Z serving
`)

	write("podman_container_pod1.json", `{"Id":"__POD1__","Name":"pod-web-1","Created":"2026-11-24T12:25:03Z","State":{"Status":"running","Running":true,"ExitCode":0,"StartedAt":"2026-11-24T12:25:05Z","Health":{"Status":"healthy"}},"Config":{"Hostname":"pod1","Image":"docker.io/library/nginx:1.27","Cmd":["nginx","-g","daemon off;"],"Entrypoint":["/docker-entrypoint.sh"],"Env":["PATH=/usr/bin"],"Labels":{"com.docker.compose.project":"shop","com.docker.compose.service":"web"},"WorkingDir":"/usr/share/nginx/html","User":"nginx"},"HostConfig":{"Memory":268435456,"RestartPolicy":{"Name":"always"}},"NetworkSettings":{"Ports":{"80/tcp":[{"HostIp":"0.0.0.0","HostPort":"8080"},{"HostIp":"::","HostPort":"8080"}]},"Networks":{"podman":{"IPAddress":"10.88.0.2","Gateway":"10.88.0.1","MacAddress":"02:42:ac:11:00:02"}}},"Mounts":[],"PodName":"","IsInfra":false}
`)
	write("podman_container_pod2.json", `{"Id":"__POD2__","Name":"pod-db-1","Created":"2026-11-24T12:25:04Z","State":{"Status":"exited","Running":false,"ExitCode":0,"StartedAt":"2026-11-24T12:25:04Z","FinishedAt":"2026-11-24T14:25:04Z"},"Config":{"Hostname":"pod2","Image":"docker.io/library/postgres:16","Cmd":["postgres"],"Entrypoint":["docker-entrypoint.sh"],"Env":["POSTGRES_DB=shop"],"Labels":{},"WorkingDir":"","User":""},"HostConfig":{"Memory":536870912,"RestartPolicy":{"Name":"no"}},"NetworkSettings":{"Ports":{},"Networks":{"podman":{"IPAddress":"10.88.0.3","Gateway":"10.88.0.1","MacAddress":"02:42:ac:11:00:03"}}},"Mounts":[{"Type":"volume","Name":"pod_pgdata","Source":"/home/u/.local/share/containers/storage/volumes/pod_pgdata/_data","Destination":"/var/lib/postgresql/data","RW":true,"Mode":""}],"PodName":"","IsInfra":false}
`)
	write("podman_container_generic.json", `{"Id":"generic","Name":"generic","Created":"2026-11-28T00:00:00Z","State":{"Status":"running","Running":true,"ExitCode":0,"StartedAt":"2026-11-28T00:00:01Z"},"Config":{"Hostname":"generic","Image":"docker.io/library/alpine:3.20","Cmd":["sh"],"Entrypoint":["/bin/sh"],"Env":[],"Labels":{},"WorkingDir":"/","User":""},"HostConfig":{"Memory":0,"RestartPolicy":{"Name":"no"}},"NetworkSettings":{"Ports":{},"Networks":{}},"Mounts":[],"PodName":"","IsInfra":false}
`)

	write("new_container_id", "__NEWID__\n")
}

// ---------------------------------------------------------------------------
// Test 1: Docker 29 full lifecycle
// ---------------------------------------------------------------------------

func TestDocker29FullLifecycle(t *testing.T) {
	h := newHarness(t, "docker")

	// --- engine surface -----------------------------------------------------
	ctx := h.get("/engines/context").expect(200).mapVal(t)
	wantStr(t, ctx, "engineId", "docker")
	wantStr(t, ctx, "mode", "Rootful")
	wantBool(t, ctx, "ready", true)
	caps := mapField(t, ctx, "capabilities")
	wantBool(t, caps, "buildCache", true)
	wantBool(t, caps, "pods", false)
	counts := mapField(t, ctx, "counts")
	wantNum(t, counts, "containersTotal", 3)
	wantNum(t, counts, "containersRunning", 2)

	engines := h.get("/engines").expect(200).arrVal(t)
	if len(engines) != 2 {
		t.Fatalf("expected 2 engine definitions, got %d", len(engines))
	}
	dockerEngine := findIn(t, engines, "id", "docker")
	wantStr(t, dockerEngine, "status", "online")
	podmanEngine := findIn(t, engines, "id", "podman-rootless")
	wantStr(t, podmanEngine, "status", "not_installed")

	report := h.post("/engines/detect", nil).expect(200).mapVal(t)
	results := arrField(t, report, "results")
	wantStr(t, findIn(t, results, "engineId", "docker"), "status", "online")

	// --- overview + 60s system df cache ------------------------------------
	overview := h.get("/overview").expect(200).mapVal(t)
	oc := mapField(t, overview, "counts")
	wantNum(t, oc, "containersTotal", 3)
	wantNum(t, oc, "containersRunning", 2)
	wantNum(t, oc, "containersStopped", 1)
	wantNum(t, oc, "containersUnhealthy", 1)
	wantNum(t, oc, "composeTotal", 1)
	wantNum(t, oc, "composeRunning", 1)
	wantNum(t, oc, "imagesTotal", 3)
	wantNum(t, oc, "imagesDangling", 1)
	wantNum(t, oc, "imagesSizeBytes", 632300000)
	wantNum(t, oc, "networksTotal", 3)
	wantNum(t, oc, "volumesTotal", 2)
	wantNum(t, oc, "volumesUnused", 1)

	resources := mapField(t, overview, "resources")
	wantNum(t, resources, "cpuCores", 8)
	wantNum(t, resources, "memTotalBytes", 33025482752)
	wantNum(t, resources, "cpuPercent", 0.7)
	wantNum(t, resources, "memUsedBytes", 194626191)
	history := arrField(t, resources, "history")
	if len(history) != 1 {
		t.Fatalf("first overview history: want 1 sample, got %d", len(history))
	}
	top := arrField(t, resources, "topContainers")
	if len(top) != 2 {
		t.Fatalf("topContainers: want 2, got %d", len(top))
	}
	wantStr(t, asMap(t, top[0], "top[0]"), "name", "shop-web-1")

	disk := mapField(t, overview, "disk")
	wantNum(t, disk, "totalBytes", 13750000000)
	wantNum(t, disk, "reclaimableBytes", 4300000000)
	breakdown := arrField(t, disk, "breakdown")
	if len(breakdown) != 4 {
		t.Fatalf("disk breakdown: want 4 entries, got %d", len(breakdown))
	}
	imagesDisk := findIn(t, breakdown, "key", "images")
	wantNum(t, imagesDisk, "sizeBytes", 11230000000)
	wantNum(t, imagesDisk, "count", 3)

	attention := arrField(t, overview, "attentionContainers")
	if len(attention) != 2 {
		t.Fatalf("attentionContainers: want 2, got %d", len(attention))
	}
	attentionNames := []string{
		strField(t, asMap(t, attention[0], "attention[0]"), "name"),
		strField(t, asMap(t, attention[1], "attention[1]"), "name"),
	}
	if attentionNames[0] != "shop-db-1" || attentionNames[1] != "old-batch" {
		t.Fatalf("unexpected attention containers: %v", attentionNames)
	}

	if got := strings.Count(h.calls(), "system df"); got != 1 {
		t.Fatalf("system df should be called once after first overview, got %d", got)
	}

	second := h.get("/overview").expect(200).mapVal(t)
	if got := len(arrField(t, mapField(t, second, "resources"), "history")); got != 2 {
		t.Fatalf("second overview history: want 2 samples, got %d", got)
	}
	if got := strings.Count(h.calls(), "system df"); got != 1 {
		t.Fatalf("system df should stay cached on second overview, got %d calls", got)
	}

	third := h.get("/overview?refresh=1").expect(200).mapVal(t)
	if got := len(arrField(t, mapField(t, third, "resources"), "history")); got != 3 {
		t.Fatalf("refresh overview history: want 3 samples, got %d", got)
	}
	if got := strings.Count(h.calls(), "system df"); got != 2 {
		t.Fatalf("system df should be called twice after refresh, got %d", got)
	}

	// --- containers ---------------------------------------------------------
	containers := h.get("/containers").expect(200).arrVal(t)
	if len(containers) != 3 {
		t.Fatalf("containers: want 3, got %d", len(containers))
	}
	web := findIn(t, containers, "name", "shop-web-1")
	wantStr(t, web, "state", "running")
	wantStr(t, web, "health", "healthy")
	wantStr(t, web, "portText", "0.0.0.0:8080->80/tcp")
	wantStr(t, web, "composeProject", "shop")
	wantNum(t, web, "cpuPercent", 4.5)
	database := findIn(t, containers, "name", "shop-db-1")
	wantStr(t, database, "health", "unhealthy")
	old := findIn(t, containers, "name", "old-batch")
	wantStr(t, old, "state", "exited")
	wantNum(t, old, "exitCode", 42)

	detail := h.get("/containers/" + webID).expect(200).mapVal(t)
	wantStr(t, detail, "id", webID)
	wantStr(t, detail, "name", "shop-web-1")
	wantStr(t, detail, "state", "running")
	ports := arrField(t, detail, "ports")
	if len(ports) != 1 {
		t.Fatalf("web detail ports: want 1 deduped port, got %d", len(ports))
	}
	terminal := mapField(t, detail, "terminal")
	wantStr(t, terminal, "cwd", "/usr/share/nginx/html")
	stats := mapField(t, detail, "stats")
	wantNum(t, stats, "cpuPercent", 4.5)

	created := h.post("/containers", map[string]any{
		"name":  "redis",
		"image": "redis:7",
	}).expect(200).mapVal(t)
	wantStr(t, created, "name", "redis")
	wantStr(t, created, "image", "redis:7")
	wantStr(t, created, "state", "running")

	actioned := h.post("/containers/"+webID+"/action", map[string]any{"action": "stop"}).expect(200).mapVal(t)
	wantBool(t, actioned, "ok", true)
	wantStr(t, actioned, "action", "stop")
	wantStr(t, actioned, "id", webID)

	batch := h.post("/containers/batch-action", map[string]any{
		"ids":    []string{webID, dbID},
		"action": "restart",
	}).expect(200).mapVal(t)
	wantNum(t, batch, "requested", 2)
	wantNum(t, batch, "succeeded", 2)
	wantBool(t, batch, "ok", true)

	removed := h.delete("/containers/" + oldID + "?force=true&removeVolumes=true").expect(200).mapVal(t)
	wantBool(t, removed, "ok", true)
	wantBool(t, removed, "removed", true)
	if !strings.Contains(h.calls(), "rm -f -v "+oldID) {
		t.Fatalf("container delete did not pass -f -v:\n%s", h.calls())
	}

	pruned := h.post("/containers/prune", nil).expect(200).mapVal(t)
	wantNum(t, pruned, "removedCount", 1)
	wantNum(t, pruned, "reclaimedBytes", 1200000)

	statResp := h.get("/containers/" + webID + "/stats").expect(200).mapVal(t)
	wantNum(t, statResp, "cpuPercent", 4.5)
	wantNum(t, statResp, "memUsedBytes", 126353408)
	wantNum(t, statResp, "memPercent", 0.4)
	wantStr(t, statResp, "state", "running")
	if got := len(arrField(t, statResp, "history")); got != 1 {
		t.Fatalf("container stats history: want 1 sample, got %d", got)
	}

	logs := h.get("/containers/" + webID + "/logs?tail=50&timestamps=true").expect(200).mapVal(t)
	wantNum(t, logs, "tail", 50)
	wantBool(t, logs, "timestamps", true)
	logLines := arrField(t, logs, "lines")
	if len(logLines) != 3 {
		t.Fatalf("container logs: want 3 lines, got %d", len(logLines))
	}
	wantStr(t, asMap(t, logLines[0], "log[0]"), "message", "booting")

	// --- terminal exec ------------------------------------------------------
	cdResp := h.post("/containers/"+webID+"/exec", map[string]any{"cmd": "cd /tmp"}).expect(200).mapVal(t)
	wantStr(t, cdResp, "cwd", "/tmp")
	wantNum(t, cdResp, "exitCode", 0)

	pwdResp := h.post("/containers/"+webID+"/exec", map[string]any{"cmd": "pwd", "cwd": "/tmp"}).expect(200).mapVal(t)
	wantStr(t, pwdResp, "cwd", "/tmp")
	if got := strField(t, pwdResp, "output"); !strings.Contains(got, "/tmp") {
		t.Fatalf("pwd output: want /tmp, got %q", got)
	}
	if !strings.Contains(h.calls(), "exec -w /tmp "+webID) {
		t.Fatalf("terminal did not forward -w /tmp:\n%s", h.calls())
	}

	clearResp := h.post("/containers/"+webID+"/exec", map[string]any{"cmd": "clear"}).expect(200).mapVal(t)
	wantBool(t, clearResp, "cleared", true)

	exitResp := h.post("/containers/"+webID+"/exec", map[string]any{"cmd": "exit"}).expect(200).mapVal(t)
	wantBool(t, exitResp, "closed", true)

	failResp := h.post("/containers/"+webID+"/exec", map[string]any{"cmd": "(exit 42)"}).expect(200).mapVal(t)
	wantNum(t, failResp, "exitCode", 42)

	// --- images -------------------------------------------------------------
	images := h.get("/images").expect(200).arrVal(t)
	if len(images) != 3 {
		t.Fatalf("images: want 3 unique ids, got %d", len(images))
	}
	nginx := findIn(t, images, "id", nginxImageID)
	tags := arrField(t, nginx, "repoTags")
	if len(tags) != 2 {
		t.Fatalf("nginx tags: want 2, got %v", tags)
	}
	wantNum(t, nginx, "sizeBytes", 142000000)
	wantBool(t, nginx, "inUse", true)
	dangling := findIn(t, images, "id", danglingImageID)
	wantBool(t, dangling, "dangling", true)

	tagged := h.post("/images/tag", map[string]any{
		"id":         nginxImageID,
		"newRepoTag": "nginx:stable",
	}).expect(200).mapVal(t)
	wantStr(t, tagged, "id", nginxImageID)

	untagged := h.post("/images/untag", map[string]any{
		"id":      nginxImageID,
		"repoTag": "nginx:latest",
	}).expect(200).mapVal(t)
	wantStr(t, untagged, "id", nginxImageID)

	imageRemoved := h.post("/images/remove", map[string]any{
		"id":    danglingImageID,
		"force": true,
	}).expect(200).mapVal(t)
	wantBool(t, imageRemoved, "removed", true)

	imagePruned := h.post("/images/prune", map[string]any{"allUnused": true}).expect(200).mapVal(t)
	wantNum(t, imagePruned, "removedCount", 1)
	wantNum(t, imagePruned, "reclaimedBytes", 250000000)

	// --- networks -----------------------------------------------------------
	networks := h.get("/networks").expect(200).arrVal(t)
	if len(networks) != 3 {
		t.Fatalf("networks: want 3, got %d", len(networks))
	}
	bridge := findIn(t, networks, "name", "bridge")
	wantBool(t, bridge, "builtin", true)
	shopNet := findIn(t, networks, "name", "shop_default")
	wantStr(t, shopNet, "subnet", "172.18.0.0/16")
	wantNum(t, shopNet, "containerCount", 2)

	netDetail := h.get("/networks/net_shop_default_id").expect(200).mapVal(t)
	wantStr(t, netDetail, "name", "shop_default")
	wantStr(t, netDetail, "driver", "bridge")
	wantStr(t, netDetail, "subnet", "172.18.0.0/16")
	wantNum(t, netDetail, "containerCount", 2)

	createdNet := h.post("/networks", map[string]any{
		"name":   "testnet",
		"subnet": "10.20.0.0/24",
	}).expect(200).mapVal(t)
	wantStr(t, createdNet, "name", "testnet")
	wantStr(t, createdNet, "subnet", "10.20.0.0/24")

	disconnected := h.post("/networks/net_shop_default_id/disconnect", map[string]any{
		"containerId": webID,
	}).expect(200).mapVal(t)
	wantBool(t, disconnected, "ok", true)

	inUse := h.delete("/networks/bridge").expect(409).mapVal(t)
	wantStr(t, inUse, "code", "IN_USE")

	netRemoved := h.delete("/networks/net_shop_default_id").expect(200).mapVal(t)
	wantBool(t, netRemoved, "ok", true)

	// --- volumes ------------------------------------------------------------
	volumes := h.get("/volumes").expect(200).arrVal(t)
	if len(volumes) != 2 {
		t.Fatalf("volumes: want 2, got %d", len(volumes))
	}
	pgdata := findIn(t, volumes, "name", "shop_pgdata")
	wantBool(t, pgdata, "unused", false)
	if got := len(arrField(t, pgdata, "containers")); got != 1 {
		t.Fatalf("shop_pgdata: want 1 consuming container, got %d", got)
	}
	stale := findIn(t, volumes, "name", "stale_vol")
	wantBool(t, stale, "unused", true)
	wantNum(t, stale, "sizeBytes", 1200000000)

	volDetail := h.get("/volumes/shop_pgdata").expect(200).mapVal(t)
	wantStr(t, volDetail, "name", "shop_pgdata")
	wantStr(t, volDetail, "mountpoint", "/var/lib/docker/volumes/shop_pgdata/_data")
	wantBool(t, volDetail, "unused", false)
	wantNum(t, volDetail, "sizeBytes", 0)

	createdVol := h.post("/volumes", map[string]any{
		"name":   "newvol",
		"driver": "local",
		"labels": map[string]string{"team": "infra"},
	}).expect(200).mapVal(t)
	wantStr(t, createdVol, "name", "newvol")
	wantStr(t, createdVol, "driver", "local")

	volRemoved := h.delete("/volumes/stale_vol?force=true").expect(200).mapVal(t)
	wantBool(t, volRemoved, "ok", true)
	if !strings.Contains(h.calls(), "volume rm -f stale_vol") {
		t.Fatalf("volume delete did not pass -f:\n%s", h.calls())
	}

	volPruned := h.post("/volumes/prune", nil).expect(200).mapVal(t)
	wantNum(t, volPruned, "removedCount", 1)
	wantNum(t, volPruned, "reclaimedBytes", 1200000000)

	// --- settings persistence ----------------------------------------------
	settingsPatch := map[string]any{
		"connectionMode":    "local",
		"socketPath":        "/var/run/docker.sock",
		"timeoutMs":         20000,
		"useSudo":           true,
		"discoverExternal":  false,
		"composeTemplate":   "custom",
		"composeWorkingDir": "/tmp/compose",
		"logTailDefault":    500,
	}
	saved := h.post("/settings", settingsPatch).expect(200).mapVal(t)
	wantStr(t, saved, "connectionMode", "local")
	wantStr(t, saved, "socketPath", "/var/run/docker.sock")
	wantNum(t, saved, "timeoutMs", 20000)
	wantBool(t, saved, "useSudo", true)
	wantBool(t, saved, "discoverExternal", false)
	wantStr(t, saved, "composeTemplate", "custom")
	wantStr(t, saved, "composeWorkingDir", "/tmp/compose")
	wantNum(t, saved, "logTailDefault", 500)

	persisted := h.get("/settings").expect(200).mapVal(t)
	wantStr(t, persisted, "connectionMode", "local")
	wantStr(t, persisted, "socketPath", "/var/run/docker.sock")
	wantNum(t, persisted, "timeoutMs", 20000)
	wantBool(t, persisted, "useSudo", true)
	wantBool(t, persisted, "discoverExternal", false)
	wantStr(t, persisted, "composeTemplate", "custom")
	wantStr(t, persisted, "composeWorkingDir", "/tmp/compose")
	wantNum(t, persisted, "logTailDefault", 500)
	if !strings.Contains(h.calls(), "sudo -n -- ") {
		t.Fatalf("useSudo=true did not route through sudo:\n%s", h.calls())
	}
	if !strings.Contains(h.calls(), "-H unix:///var/run/docker.sock") {
		t.Fatalf("custom socketPath was not forwarded:\n%s", h.calls())
	}

	// --- Phase 2 / 3 stubs --------------------------------------------------
	for _, path := range []string{"/compose", "/pods", "/quadlets"} {
		list := h.get(path).expect(200).arrVal(t)
		if len(list) != 0 {
			t.Fatalf("%s: want empty list, got %v", path, list)
		}
	}
	for _, path := range []string{"/compose", "/pods", "/registries", "/streams/images/pull"} {
		resp := h.post(path, map[string]any{}).expect(501).mapVal(t)
		wantStr(t, resp, "code", "NOT_IMPLEMENTED")
	}
}

// ---------------------------------------------------------------------------
// Test 2: Podman 5 dual-engine switch
// ---------------------------------------------------------------------------

func TestPodman5DualEngineSwitch(t *testing.T) {
	h := newHarness(t, "dual")

	report := h.post("/engines/detect", nil).expect(200).mapVal(t)
	results := arrField(t, report, "results")
	wantStr(t, findIn(t, results, "engineId", "docker"), "status", "online")
	wantStr(t, findIn(t, results, "engineId", "podman-rootless"), "status", "online")

	switched := h.post("/engines/podman-rootless/switch", nil).expect(200).mapVal(t)
	wantStr(t, switched, "engineId", "podman-rootless")

	ctx := h.get("/engines/context").expect(200).mapVal(t)
	wantStr(t, ctx, "engineId", "podman-rootless")
	wantStr(t, ctx, "mode", "Rootless")
	wantBool(t, ctx, "ready", true)
	caps := mapField(t, ctx, "capabilities")
	wantBool(t, caps, "pods", true)
	wantBool(t, caps, "quadlet", true)
	wantBool(t, caps, "buildCache", false)
	wantBool(t, caps, "compose", true)

	overview := h.get("/overview").expect(200).mapVal(t)
	oc := mapField(t, overview, "counts")
	wantNum(t, oc, "containersTotal", 2)
	wantNum(t, oc, "containersRunning", 1)
	wantNum(t, oc, "containersStopped", 1)
	wantNum(t, oc, "composeTotal", 1)
	wantNum(t, oc, "imagesTotal", 3)
	wantNum(t, oc, "imagesDangling", 1)
	wantNum(t, oc, "imagesSizeBytes", 632300000)
	wantNum(t, oc, "networksTotal", 2)
	wantNum(t, oc, "volumesTotal", 2)
	wantNum(t, oc, "volumesUnused", 1)

	engineSnap := mapField(t, overview, "engine")
	wantStr(t, engineSnap, "id", "podman-rootless")
	wantStr(t, engineSnap, "kind", "podman")

	resources := mapField(t, overview, "resources")
	wantNum(t, resources, "cpuCores", 4)
	wantNum(t, resources, "memTotalBytes", 8589934592)
	wantNum(t, resources, "cpuPercent", 0.5)
	wantNum(t, resources, "memUsedBytes", 50593792)
	podHistory := arrField(t, resources, "history")
	if len(podHistory) != 1 {
		t.Fatalf("podman overview history: want 1 sample, got %d", len(podHistory))
	}
	wantNum(t, asMap(t, podHistory[0], "history[0]"), "mem", 0.6)

	disk := mapField(t, overview, "disk")
	wantNum(t, disk, "totalBytes", 2986000000)
	wantNum(t, disk, "reclaimableBytes", 58300000)
	breakdown := arrField(t, disk, "breakdown")
	if len(breakdown) != 3 {
		t.Fatalf("podman disk breakdown: want 3 entries (no build cache), got %d", len(breakdown))
	}
	for _, entry := range breakdown {
		if strField(t, asMap(t, entry, "disk entry"), "key") == "build-cache" {
			t.Fatalf("rootless podman should omit empty build cache")
		}
	}

	containers := h.get("/containers").expect(200).arrVal(t)
	if len(containers) != 2 {
		t.Fatalf("podman containers: want 2, got %d", len(containers))
	}
	web := findIn(t, containers, "name", "pod-web-1")
	wantStr(t, web, "state", "running")
	wantStr(t, web, "health", "healthy")
	wantStr(t, web, "portText", "0.0.0.0:8080->80/tcp")
	wantStr(t, web, "composeProject", "shop")
	wantNum(t, web, "cpuPercent", 2.0)
	db := findIn(t, containers, "name", "pod-db-1")
	wantStr(t, db, "state", "exited")

	images := h.get("/images").expect(200).arrVal(t)
	if len(images) != 3 {
		t.Fatalf("podman images: want 3, got %d", len(images))
	}
	nginx := findIn(t, images, "id", podmanNginxImage)
	if got := len(arrField(t, nginx, "repoTags")); got != 2 {
		t.Fatalf("podman nginx tags: want 2, got %d", got)
	}
	wantBool(t, nginx, "inUse", true)
	dangling := findIn(t, images, "id", podmanDanglingImage)
	wantBool(t, dangling, "dangling", true)

	networks := h.get("/networks").expect(200).arrVal(t)
	if len(networks) != 2 {
		t.Fatalf("podman networks: want 2, got %d", len(networks))
	}
	podmanNet := findIn(t, networks, "name", "podman")
	wantBool(t, podmanNet, "builtin", true)
	wantStr(t, podmanNet, "subnet", "10.88.0.0/16")
	wantNum(t, podmanNet, "containerCount", 2)
	shopNet := findIn(t, networks, "name", "shop_default")
	wantStr(t, shopNet, "subnet", "10.89.0.0/16")

	volumes := h.get("/volumes").expect(200).arrVal(t)
	if len(volumes) != 2 {
		t.Fatalf("podman volumes: want 2, got %d", len(volumes))
	}
	pgdata := findIn(t, volumes, "name", "pod_pgdata")
	wantBool(t, pgdata, "unused", false)
	if got := len(arrField(t, pgdata, "containers")); got != 1 {
		t.Fatalf("pod_pgdata: want 1 consuming container, got %d", got)
	}
	stale := findIn(t, volumes, "name", "pod_stale")
	wantBool(t, stale, "unused", true)

	if !strings.Contains(h.calls(), "podman ps -a --no-trunc --format json") {
		t.Fatalf("podman driver was not exercised:\n%s", h.calls())
	}
}

// ---------------------------------------------------------------------------
// Test 3: error classification and sudo handling
// ---------------------------------------------------------------------------

func TestErrorClassificationAndSudo(t *testing.T) {
	t.Run("engine_not_installed", func(t *testing.T) {
		h := newHarness(t, "not_installed")

		ctx := h.get("/engines/context").expect(200).mapVal(t)
		wantBool(t, ctx, "ready", false)
		errObj := mapField(t, ctx, "error")
		wantStr(t, errObj, "code", "ENGINE_NOT_INSTALLED")

		resp := h.get("/containers").expect(503).mapVal(t)
		wantStr(t, resp, "code", "ENGINE_NOT_INSTALLED")
	})

	t.Run("engine_stopped", func(t *testing.T) {
		h := newHarness(t, "stopped")

		ctx := h.get("/engines/context").expect(200).mapVal(t)
		wantBool(t, ctx, "ready", false)
		wantStr(t, mapField(t, ctx, "error"), "code", "ENGINE_STOPPED")

		resp := h.get("/containers").expect(503).mapVal(t)
		wantStr(t, resp, "code", "ENGINE_STOPPED")
	})

	t.Run("permission_denied", func(t *testing.T) {
		h := newHarness(t, "permission_denied")

		ctx := h.get("/engines/context").expect(200).mapVal(t)
		wantBool(t, ctx, "ready", false)
		wantStr(t, mapField(t, ctx, "error"), "code", "PERMISSION_DENIED")

		resp := h.get("/containers").expect(403).mapVal(t)
		wantStr(t, resp, "code", "PERMISSION_DENIED")
	})

	t.Run("sudo_success_and_routing", func(t *testing.T) {
		h := newHarness(t, "sudo_ok")

		tested := h.post("/engines/test", map[string]any{
			"engineId": "docker",
			"useSudo":  true,
		}).expect(200).mapVal(t)
		wantBool(t, tested, "ok", true)
		wantStr(t, tested, "version", "29.0.0")

		sudoTest := h.post("/engines/test-sudo", nil).expect(200).mapVal(t)
		wantBool(t, sudoTest, "ok", true)
		wantStr(t, sudoTest, "version", "29.0.0")
		if !strings.Contains(h.calls(), "sudo -n -- ") {
			t.Fatalf("test-sudo did not invoke sudo -n --:\n%s", h.calls())
		}

		h.post("/settings", map[string]any{"useSudo": true}).expect(200)
		containers := h.get("/containers").expect(200).arrVal(t)
		if len(containers) != 3 {
			t.Fatalf("containers after useSudo: want 3, got %d", len(containers))
		}
		calls := h.calls()
		if !strings.Contains(calls, "sudo -n -- ") {
			t.Fatalf("useSudo=true did not route through sudo:\n%s", calls)
		}
		if !strings.Contains(calls, "/docker ps -a --no-trunc --format json") {
			t.Fatalf("docker ps was not executed via sudo:\n%s", calls)
		}
	})

	t.Run("sudo_password_required", func(t *testing.T) {
		h := newHarness(t, "sudo_fail")

		sudoTest := h.post("/engines/test-sudo", nil).expect(200).mapVal(t)
		wantBool(t, sudoTest, "ok", false)
		wantStr(t, sudoTest, "code", "PERMISSION_DENIED")

		tested := h.post("/engines/test", map[string]any{
			"engineId": "docker",
			"useSudo":  true,
		}).expect(200).mapVal(t)
		wantBool(t, tested, "ok", false)
		wantStr(t, tested, "code", "PERMISSION_DENIED")
	})
}

// ---------------------------------------------------------------------------
// Test 4: log streaming and subscriber cleanup
// ---------------------------------------------------------------------------

func TestLogStreamingAndSubscriberCleanup(t *testing.T) {
	h := newHarness(t, "docker")

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	conn := h.dialEvents(ctx)
	defer conn.Close(websocket.StatusNormalClosure, "done")

	streamID, chunk := h.startLogStreamExpectChunk(ctx, conn, webID)
	if streamID == "" {
		t.Fatalf("start stream returned empty streamId")
	}
	if !strings.Contains(chunk, "stream line one") && !strings.Contains(chunk, "stream line two") {
		t.Fatalf("unexpected stream chunk: %q", chunk)
	}

	stopped := h.post("/streams/"+streamID+"/stop", nil).expect(200).mapVal(t)
	wantBool(t, stopped, "ok", true)
	wantBool(t, stopped, "stopped", true)

	end := h.waitEvent(t, ctx, conn, "stream:end", func(payload map[string]any) bool {
		return strField(t, payload, "streamId") == streamID
	})
	wantBool(t, end, "stopped", true)

	// Second stream: closing the only subscriber must reap the follow process.
	pidFile := filepath.Join(h.stateDir, "stream.pid")
	if err := os.Remove(pidFile); err != nil && !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("reset stream.pid: %v", err)
	}

	secondID, _ := h.startLogStreamExpectChunk(ctx, conn, webID)
	if secondID == "" {
		t.Fatalf("second start stream returned empty streamId")
	}

	pid := h.readStreamPID(t, pidFile)
	if err := conn.Close(websocket.StatusNormalClosure, "bye"); err != nil {
		t.Fatalf("close events websocket: %v", err)
	}

	deadline := time.Now().Add(3 * time.Second)
	for {
		err := syscall.Kill(pid, 0)
		if errors.Is(err, syscall.ESRCH) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("log-follow process %d still alive after subscriber cleanup (kill err=%v)", pid, err)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// startLogStreamExpectChunk starts a log stream and returns its id plus the
// text of the first stream:chunk containing expected follow output.
func (h *harness) startLogStreamExpectChunk(ctx context.Context, conn *websocket.Conn, containerID string) (string, string) {
	h.t.Helper()

	started := h.post("/streams/logs/start", map[string]any{
		"containerId": containerID,
	}).expect(200).mapVal(h.t)
	streamID := strField(h.t, started, "streamId")

	payload := h.waitEvent(h.t, ctx, conn, "stream:chunk", func(payload map[string]any) bool {
		chunk, _ := payload["chunk"].(string)
		return strings.Contains(chunk, "stream line one") || strings.Contains(chunk, "stream line two")
	})
	chunk, _ := payload["chunk"].(string)
	return streamID, chunk
}

func (h *harness) waitEvent(t *testing.T, ctx context.Context, conn *websocket.Conn, name string, pred func(map[string]any) bool) map[string]any {
	t.Helper()

	deadline := time.Now().Add(10 * time.Second)
	for {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %q event", name)
		}
		readCtx, cancel := context.WithDeadline(ctx, deadline)
		_, data, err := conn.Read(readCtx)
		cancel()
		if err != nil {
			t.Fatalf("waiting for %q: %v", name, err)
		}

		var envelope struct {
			Event string          `json:"event"`
			Data  json.RawMessage `json:"data"`
		}
		if err := json.Unmarshal(data, &envelope); err != nil || envelope.Event != name {
			continue
		}
		var payload map[string]any
		if err := json.Unmarshal(envelope.Data, &payload); err != nil {
			continue
		}
		if pred == nil || pred(payload) {
			return payload
		}
	}
}

func (h *harness) readStreamPID(t *testing.T, path string) int {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		data, err := os.ReadFile(path)
		if err == nil && len(bytes.TrimSpace(data)) > 0 {
			var pid int
			if _, scanErr := fmt.Sscanf(string(bytes.TrimSpace(data)), "%d", &pid); scanErr != nil {
				t.Fatalf("parse stream pid %q: %v", data, scanErr)
			}
			if pid > 0 {
				return pid
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("stream pid file %s never appeared", path)
		}
		time.Sleep(50 * time.Millisecond)
	}
}
