<div align="center">
  <img src="web/icon.svg" width="96" height="96" alt="Container Manager icon">
  <h1>Container Manager</h1>
  <p><strong>Docker and Podman, one panel.</strong></p>
  <p>A GoDesk extension for managing containers, Compose projects, images, networks, and volumes on a single Linux host.</p>
  <p>
    <a href="https://github.com/EziosWJ/ext-container-manage/releases/tag/v0.1.0"><img src="https://img.shields.io/badge/release-v0.1.0-blue" alt="Latest release"></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT License"></a>
    <a href="manifest.json"><img src="https://img.shields.io/badge/Extension_Host-%3E%3D0.1.0-blue" alt="Extension Host 0.1.0 or newer"></a>
    <a href="https://github.com/EziosWJ/ext-container-manage"><img src="https://img.shields.io/badge/platform-Linux-FCC624?logo=linux&logoColor=black" alt="Linux"></a>
  </p>
  <p>English · <a href="README.zh-CN.md">简体中文</a></p>
</div>

![Container Manager overview](docs/screenshots/overview.png)

Container Manager is a GoDesk extension for one operator managing Docker or Podman on one Linux host. It detects both engines, exposes only the capabilities the selected engine actually supports, and keeps the same workflow when you switch between them.

> **Status — v0.1.0.** The extension ships a real Lua backend for engine detection, container lifecycle, overview resources and disk usage, Compose projects, and image pull streaming. REST snapshots and actions are served by `lua/init.lua`; logs, Compose output, and image pulls stream over the host event WebSocket.
>
> Podman Pods, Quadlet, and registry write endpoints are still Phase 3 placeholders. Their UI is present and capability-gated, but the corresponding API routes return an empty list or `501 Not Implemented`.

## Features

- **Unified Docker / Podman switching** — Detect installed engines, their versions, sockets, rootless status, and capabilities, then switch the whole panel between Docker and Podman.
- **Overview** — Engine information, a summary band, resource sparklines, disk usage by images / containers / volumes / build cache, cleanup actions, and containers that need attention. Data is snapshot-based; trends refresh only when you ask.
- **Containers and detail tabs** — Create, start, stop, restart, pause, remove, and prune containers, including batch actions. The detail view covers info, ports, environment variables, live stats, streamed logs, and an exec terminal.
- **Compose projects** — Discover managed and external Compose projects, edit `compose.yaml` and `.env` side by side, validate the file, and run up / down / restart with streamed output and unsaved-change protection.
- **Images** — List, tag, untag, remove, and prune images, plus pull with layer-aware progress streaming.
- **Networks** — List, inspect, create, remove networks, and disconnect containers from a network.
- **Volumes** — List, inspect, create, remove, and prune volumes.
- **Podman Pods and Quadlet** — Sidebar views for Podman pods and systemd Quadlet units, shown only when the selected engine advertises those capabilities. Backend lifecycle operations are planned for Phase 3.
- **Settings** — Engine detection and switching, connection and sudo checks, Compose workspace directories, registries, and appearance controls.
- **Responsive layout and host theme sync** — Three-tier layout (fixed sidebar ≥960px, compact 600–959px, drawer below 600px), `Ctrl/Cmd + K` search, and live `data-theme` / `data-accent` synchronization with the GoDesk host.

![Container list and detail workspace](docs/screenshots/containers.png)

## Quick Start

Requirements: Linux, a working `docker` and/or `podman` CLI, and the Extension Host `ext` command.

Run the extension in development mode from this directory:

```sh
ext dev
```

`ext` starts at [http://127.0.0.1:5001](http://127.0.0.1:5001) and redirects to the development plugin. Edits under `web/` and `lua/` reload automatically.

Build a distributable package:

```sh
ext pkg
```

The ZIP is written to `dist/` and can be installed through GoDesk's Extensions page.

### UI-only static preview

The shell can be served without a backend to inspect layout and theming:

```sh
python3 -m http.server 8899
# open http://127.0.0.1:8899/web/index.html#/overview
```

Without the host API the panel shows its connection error state; use `ext dev` for live data and actions.

## Architecture and roadmap

`web/api.js` is the only boundary between the UI and the backend. It derives the extension base path from `window.location`, speaks JSON REST for snapshots and actions, and multiplexes stream chunks (`stream:chunk`, `stream:end`) and state changes (`state:changed`) over `${EXT_BASE}/events`.

| Layer | Path | Responsibility |
| --- | --- | --- |
| Desktop shell | `web/app.js` | Hash routing, sidebar, command bar, status bar, engine switching, abortable views |
| API boundary | `web/api.js` | REST client, `ContainerEngineError`, WebSocket stream multiplexing, `subscribeState` |
| Views | `web/views/` | Overview, containers and detail tabs, Compose, images, networks, volumes, Podman views, settings |
| Lua entry | `lua/init.lua` | HTTP routes, response envelope, lifecycle hooks |
| Engines | `lua/engines/` | Detection plus Docker and Podman CLI adapters behind one capability model |
| Services | `lua/services/` | Overview, containers, Compose, images, networks, volumes, settings |
| Storage | `lua/lib/store.lua` | Per-plugin SQLite for settings and preferences |

Engine context is the single source of truth for the shell and every view: engine id, readiness, capabilities, counts, and classified errors such as `not_installed`, `stopped`, `permission_denied`, and `error`.

| Capability | Docker | Podman |
| --- | --- | --- |
| Compose | `docker compose` plugin | `podman-compose` |
| Pods | Not shown | Sidebar group and overview count |
| Quadlet | Not shown | Sidebar group and settings probe |
| Rootless | Mainly rootful | Rootless socket `/run/user/.../podman.sock` |

Backend surface implemented in v0.1.0:

- Snapshots: `GET /overview`, `/overview/resources`, `/overview/disk`, `/engines`, `/engines/context`, `/settings`
- Settings: `POST /settings`, `/engines/detect`, `/engines/test`, `/engines/test-sudo`, `/engines/:id/switch`
- Actions: container / Compose / image / network / volume CRUD and prune
- Streaming: `POST /streams/logs/start`, `/streams/compose/start`, `/streams/images/pull`; chunks and completion arrive on `/events`
- Phase 3 placeholders: `GET /pods`, `GET /quadlets` (empty while the engine is online) and write routes returning `501`

Planned next: Pods and Quadlet lifecycle operations, registry add / remove / test, and further hardening of the CLI adapters. Views and routes already exist for these areas, so the work is concentrated in the Lua services.

## Development and verification

Validate the package as the host sees it:

```sh
ext validate --strict .
```

Run the Lua backend integration tests (they install the real plugin ZIP into an in-process Extension Host and use deterministic `docker` / `podman` mocks):

```sh
cd tests && GOWORK=off go test ./...
```

Check JavaScript syntax:

```sh
node --check web/*.js web/views/*.js
```

## License

[MIT](LICENSE).
