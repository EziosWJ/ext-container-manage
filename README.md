# 容器管理 · GoDesk 扩展

面向 GoDesk 桌面的容器运维面板：在一个 100dvh 的应用壳层里统一切换 Docker / Podman 引擎，查看容器、Compose 项目、镜像、网络、存储卷，以及 Podman 专属的 Pods 与 Quadlet。`0.1.0` 是纯前端原型，所有数据由 `web/mock-api.js` 的内存状态机提供，不触碰真实守护进程。

## 预览

在 GoDesk Extension Host 中运行：

```bash
# 在 Extension-Host 目录执行（. 指向本扩展根目录）
Extension-Host/bin/ext run .
```

独立预览（无需构建，直接使用 ES Module）：

```bash
cd ext-container-manage
python3 -m http.server 8899
# 打开 http://127.0.0.1:8899/web/index.html#/overview
```

独立预览时可用状态栏右侧的「演示场景」下拉切换 8 种原型场景：Docker、Podman、双引擎、空数据、已停止、未安装、权限不足、请求异常；旁边的太阳 / 月亮按钮可快速切换浅色与深色。

## 目录

```
manifest.json          GoDesk 扩展清单（id / 版本 / 入口 web/index.html）
web/
  index.html           首帧确定主题，加载 app.js
  app.js               桌面壳层、Hash 路由、侧栏、状态栏、场景与引擎切换
  theme.js             同源宿主主题 / 强调色同步，独立预览本地持久化
  api.js               契约门面：当前全部转发 mock-api
  mock-api.js          有状态内存数据与 8 种场景
  components.js        cm-* 组件（表格、指标线、磁盘条、对话框等）
  format.js / style.css
  views/
    overview.js        概览：引擎信息、摘要带、资源监控、磁盘清理、异常容器
    settings.js        设置：引擎检测、连接、Compose、仓库、外观与场景
    containers.js      容器列表与容器详情（含 info/ports/env/stats/logs/terminal）
    compose.js / images.js / networks.js / volumes.js
    podman.js          Pods 与 Quadlet
```

## 壳层与交互约定

- **路由**：`#/overview`、`#/containers`、`#/containers/:id`、`#/containers/:id/:tab`、`#/compose`、`#/compose/:name`、`#/images`、`#/networks`、`#/volumes`、`#/pods`、`#/quadlet`、`#/settings`，可附带 `?status=`、`?action=` 等查询参数。
- **动态能力**：侧栏的 Pods / Quadlet 分组只在该引擎 `capabilities.pods` / `capabilities.quadlet` 为真时出现；若停留在不支持该能力的页面时切走引擎，会自动回到概览并提示。
- **三档布局**：≥960px 固定侧栏；600–959px 收紧导航；<600px 侧栏变为抽屉，支持 `Escape`、点击遮罩或选中导航后关闭并归还焦点。
- **键盘**：`Ctrl/Cmd + K` 聚焦当前视图的搜索入口（概览聚焦动作按钮）；对话框打开时不拦截。
- **性能**：视图挂载统一走 `AbortController`，切换路由会销毁旧视图并取消过期渲染；概览的指标与磁盘数据只读取当前快照，刷新必须显式点「刷新快照 / 刷新采样」，没有自动轮询。
- **表单保护**：设置页通过 `beforeLeave` 比较草稿与基线，存在未保存修改时离开会弹出确认框。
- **主题**：`initThemeSync()` 在同源 iframe 内跟随宿主 `data-theme` / `data-accent`，独立打开时读取 `godesk-theme` / `godesk-accent` 或跟随系统；设置页的 3 档主题与 5 套强调色直接调用 `theme.js`。

## Docker / Podman 动态能力

`getEngineContext()` 是唯一事实来源，壳层与视图都从它读取引擎、`ready`、`capabilities`、`counts` 与 `error`：

| 能力 | Docker | Podman |
| --- | --- | --- |
| Compose | `docker compose` 插件 | `podman-compose` |
| Pods | 不显示 | 侧栏分组与概览计数 |
| Quadlet | 不显示 | 侧栏分组与设置探测行 |
| Rootless | Rootful 为主 | Rootless Socket `/run/user/.../podman.sock` |

引擎异常（`not_installed` / `stopped` / `permission_denied` / `error`）时，概览直接呈现 `errorToStateView` 与恢复命令；设置页始终可打开，用于重新检测、查看 Socket/CLI 状态和调整连接参数。

## 未来接入 Lua 后端

`api.js` 刻意保留显式方法表，替换传输层时不需要改视图：

- 快照：`GET /overview`、`GET /engines`、`GET /engines/context`、`GET /engines/detect`、`GET /settings`
- 设置：`POST /settings`、`POST /registries`、`DELETE /registries/:id`、`POST /registries/:id/test`、`POST /engines/test`、`POST /engines/:id/switch`
- 动作：容器 / Compose / 镜像 / 网络 / 卷的增删改查与 prune
- 流式：容器日志与 Compose 操作用 WebSocket 分块推送，对应 Lua 侧 `host.process.spawn` 的 `onStdout`
- 状态：`subscribeState(fn)` 对应宿主的引擎状态事件，用于刷新侧栏与当前视图

Lua 侧预计通过 `host.process.exec` 执行 `docker` / `podman` CLI，用 `host.fs` 管理 Compose 工作目录。当前原型中，连接模式、Socket 路径、CLI 超时暂存于 `localStorage`（`cm.connection.v1`），Compose 自动发现与默认模板暂存于 `cm.compose.preferences.v1`，待后端接入后由设置接口下发；`saveSettings` 已写入的 Compose 目录、默认引擎与日志行数会进入 mock 状态。

## 已知边界

- 所有容器、镜像、卷操作与 prune 均为 mock 模拟，不会影响本机 Docker / Podman。
- `mock-api.js` 的 `saveSettings` 不覆盖连接模式、Socket 与超时，这三项仅在前端草稿中保存并已在 UI 注明。
- Compose 默认模板是前端偏好，供「部署 Compose」新建流程参考，尚未由后端校验。
