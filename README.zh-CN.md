<div align="center">
  <img src="web/icon.svg" width="96" height="96" alt="容器管理图标">
  <h1>Container Manager · 容器管理</h1>
  <p><strong>Docker 与 Podman，一个面板。</strong></p>
  <p>面向单台 Linux 主机的 GoDesk 扩展，统一管理容器、Compose 项目、镜像、网络与存储卷。</p>
  <p>
    <a href="https://github.com/EziosWJ/ext-container-manage/releases/tag/v0.1.0"><img src="https://img.shields.io/badge/release-v0.1.0-blue" alt="最新版本"></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT License"></a>
    <a href="manifest.json"><img src="https://img.shields.io/badge/Extension_Host-%3E%3D0.1.0-blue" alt="Extension Host 0.1.0 或更新版本"></a>
    <a href="https://github.com/EziosWJ/ext-container-manage"><img src="https://img.shields.io/badge/platform-Linux-FCC624?logo=linux&logoColor=black" alt="Linux"></a>
  </p>
  <p><a href="README.md">English</a> · 简体中文</p>
</div>

![容器管理概览](docs/screenshots/overview.png)

Container Manager 是一个 GoDesk 扩展，面向一位操作者在一台 Linux 主机上管理 Docker 或 Podman 的场景。它会探测两个引擎，只展示当前引擎真正支持的能力，并在切换引擎后保持同一套操作流程。

> **状态 — v0.1.0。** 扩展已接入真实的 Lua 后端，覆盖引擎探测、容器生命周期、概览资源与磁盘用量、Compose 项目管理以及镜像拉取流。REST 快照与动作由 `lua/init.lua` 提供；日志、Compose 输出与镜像拉取进度通过宿主事件 WebSocket 推送。
>
> Podman Pods、Quadlet 与镜像仓库写接口仍是 Phase 3 占位。界面已经就绪并按能力门控，但对应 API 返回空列表或 `501 Not Implemented`。

## 功能

- **统一切换 Docker / Podman**：探测已安装引擎的版本、Socket、Rootless 状态与能力，并在整个面板中切换 Docker 与 Podman。
- **概览**：引擎信息、摘要带、资源趋势、按镜像 / 容器 / 存储卷 / 构建缓存拆分的磁盘用量、清理动作，以及需关注的容器。数据按快照读取，趋势只在显式刷新时更新。
- **容器与详情页**：创建、启动、停止、重启、暂停、删除与 prune 容器，支持批量操作；详情页包含信息、端口、环境变量、实时统计、流式日志与 exec 终端。
- **Compose 项目**：发现托管与外部 Compose 项目，并排编辑 `compose.yaml` 与 `.env`，校验文件，执行 up / down / restart 并流式输出结果，离开前保护未保存修改。
- **镜像**：列出、打标签、移除标签、删除与 prune 镜像，并以分层进度流式拉取镜像。
- **网络**：列出、查看、创建、删除网络，并将容器从网络中断开。
- **存储卷**：列出、查看、创建、删除与 prune 存储卷。
- **Podman Pods 与 Quadlet**：侧栏提供 Pods 与 systemd Quadlet 单元视图，仅在当前引擎声明对应能力时出现。后端生命周期操作计划在 Phase 3 实现。
- **设置**：引擎探测与切换、连接与 sudo 检查、Compose 工作目录、镜像仓库以及外观设置。
- **响应式布局与宿主主题同步**：三档布局（≥960px 固定侧栏，600–959px 紧凑导航，<600px 抽屉），`Ctrl/Cmd + K` 搜索，并实时跟随宿主 `data-theme` / `data-accent`。

![容器列表与详情工作台](docs/screenshots/containers.png)

## 快速开始

环境要求：Linux、可用的 `docker` 和/或 `podman` CLI，以及 Extension Host 的 `ext` 命令。

在本目录以开发模式运行：

```sh
ext dev
```

`ext` 启动于 [http://127.0.0.1:5001](http://127.0.0.1:5001)，并自动跳转到开发中的插件。`web/` 与 `lua/` 下的修改会触发热重载。

构建可分发包：

```sh
ext pkg
```

ZIP 输出到 `dist/`，可通过 GoDesk 的扩展页面安装。

### 仅界面静态预览

不启动后端时，也可以只查看壳层布局与主题：

```sh
python3 -m http.server 8899
# 打开 http://127.0.0.1:8899/web/index.html#/overview
```

没有宿主 API 时，面板会显示连接错误状态；需要真实数据与操作请使用 `ext dev`。

## 架构与路线图

`web/api.js` 是 UI 与后端之间唯一的边界：它从 `window.location` 推导扩展基础路径，用 JSON REST 处理快照与动作，并通过 `${EXT_BASE}/events` 多路复用流式分块（`stream:chunk`、`stream:end`）与状态事件（`state:changed`）。

| 层次 | 路径 | 职责 |
| --- | --- | --- |
| 桌面壳层 | `web/app.js` | Hash 路由、侧栏、命令栏、状态栏、引擎切换、可中止视图 |
| API 边界 | `web/api.js` | REST 客户端、`ContainerEngineError`、WebSocket 流复用、`subscribeState` |
| 视图 | `web/views/` | 概览、容器与详情页、Compose、镜像、网络、存储卷、Podman 视图、设置 |
| Lua 入口 | `lua/init.lua` | HTTP 路由、响应封装、生命周期钩子 |
| 引擎 | `lua/engines/` | 引擎探测，以及同一能力模型下的 Docker / Podman CLI 适配器 |
| 服务 | `lua/services/` | 概览、容器、Compose、镜像、网络、存储卷、设置 |
| 存储 | `lua/lib/store.lua` | 插件级 SQLite，保存设置与偏好 |

引擎上下文是壳层和所有视图的唯一事实来源，包含引擎 id、就绪状态、能力、计数，以及 `not_installed`、`stopped`、`permission_denied`、`error` 等分类错误。

| 能力 | Docker | Podman |
| --- | --- | --- |
| Compose | `docker compose` 插件 | `podman-compose` |
| Pods | 不显示 | 侧栏分组与概览计数 |
| Quadlet | 不显示 | 侧栏分组与设置页探测 |
| Rootless | 以 Rootful 为主 | Rootless Socket `/run/user/.../podman.sock` |

v0.1.0 已实现的后端接口：

- 快照：`GET /overview`、`/overview/resources`、`/overview/disk`、`/engines`、`/engines/context`、`/settings`
- 设置：`POST /settings`、`/engines/detect`、`/engines/test`、`/engines/test-sudo`、`/engines/:id/switch`
- 动作：容器 / Compose / 镜像 / 网络 / 存储卷的增删改查与 prune
- 流式：`POST /streams/logs/start`、`/streams/compose/start`、`/streams/images/pull`；分块与结束消息通过 `/events` 到达
- Phase 3 占位：`GET /pods`、`GET /quadlets`（引擎在线时返回空数组），以及返回 `501` 的写路由

后续计划：Pods 与 Quadlet 生命周期操作、镜像仓库的添加 / 删除 / 测试，以及 CLI 适配器的进一步加固。相关视图与路由已经存在，工作将集中在 Lua 服务层。

## 开发与验证

按宿主视角校验包结构：

```sh
ext validate --strict .
```

运行 Lua 后端集成测试（测试会把真实插件 ZIP 装入进程内 Extension Host，并使用确定性的 `docker` / `podman` mock）：

```sh
cd tests && GOWORK=off go test ./...
```

检查 JavaScript 语法：

```sh
node --check web/*.js web/views/*.js
```

## 许可证

[MIT](LICENSE)。
