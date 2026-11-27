/**
 * web/views/settings.js — 设置
 *
 * 即使引擎处于 not_installed / stopped / permission_denied / error，
 * 设置页也必须完整可用：检测、连接诊断、Compose 目录、镜像仓库、外观与原型演示。
 * 所有配置改动都进入草稿，需要显式「保存配置」；离开页面前对未保存修改做确认。
 */

import api, { SCENARIOS } from "../api.js";
import {
  el,
  button,
  badge,
  toast,
  section,
  compactTable,
  inputField,
  selectField,
  switchField,
  tabs,
  openDialog,
  confirmDialog,
  buttonBusy,
  feedback,
  loadingBlock,
} from "../components.js";
import {
  THEME_OPTIONS,
  ACCENT_OPTIONS,
  getAppearance,
  setThemePreference,
  setAccentPreference,
  subscribeAppearance,
} from "../theme.js";
import { fmtRelative } from "../format.js";

const CONNECTION_STORAGE_KEY = "cm.connection.v1";
const COMPOSE_PREFS_STORAGE_KEY = "cm.compose.preferences.v1";

const COMPOSE_TEMPLATES = [
  { value: "blank", label: "空白模板（自己编写 compose.yaml）" },
  { value: "edge-proxy", label: "Web 反向代理（Caddy + TLS）" },
  { value: "dev-data", label: "开发数据栈（Postgres + Redis）" },
  { value: "home-lab", label: "家庭实验室（Gitea 等）" },
  { value: "podman-gitea", label: "Podman Gitea 栈" },
  { value: "podman-metrics", label: "Podman 监控（Uptime Kuma）" },
];

function readLocal(key, fallback) {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null) return fallback;
    return JSON.parse(raw);
  } catch (error) {
    return fallback;
  }
}

function writeLocal(key, value) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch (error) {
    // 隐私模式等存储不可用时，本次会话仍然生效。
  }
}

function engineState(engine) {
  switch (engine.status) {
    case "online":
      return { label: "在线", tone: "success" };
    case "stopped":
      return { label: "已停止", tone: "warning" };
    case "permission_denied":
      return { label: "权限不足", tone: "danger" };
    case "not_installed":
      return { label: "未安装", tone: "neutral" };
    default:
      return { label: "请求异常", tone: "danger" };
  }
}

export async function mount(root, ctx, route) {
  let destroyed = false;
  let engines = [];
  let detection = null;
  let settings = null;
  let baselineDrafts = null;
  let appearanceUnsub = null;
  let connectionResultHost = null;

  const signal = ctx.signal;
  const stopped = () => destroyed || Boolean(signal && signal.aborted);

  const drafts = {
    mode: "local",
    socketPath: "",
    timeoutMs: 15000,
    logTailDefault: 200,
    composeWorkingDir: "",
    discoverExternal: true,
    composeTemplate: "blank",
    confirmDestructive: true,
    defaultEngine: "auto",
  };

  const ui = {
    themeTabs: null,
    accentDots: new Map(),
  };

  root.replaceChildren(el("div", { class: "cm-page" }, loadingBlock("正在读取设置…")));

  /* ---------------------------------------------------------------------- */
  /* 草稿与脏状态                                                           */
  /* ---------------------------------------------------------------------- */

  function cloneDrafts() {
    return { ...drafts };
  }

  function isDirty() {
    if (!baselineDrafts) return false;
    return JSON.stringify(drafts) !== JSON.stringify(baselineDrafts);
  }

  function hydrateDrafts() {
    const context = ctx.engineContext || {};
    const engineId = context.engineId || "";
    const saved = readLocal(CONNECTION_STORAGE_KEY, null);
    const usable = Boolean(saved && saved.engineId === engineId);

    drafts.mode = usable && saved.mode ? saved.mode : (context.mode === "Rootless" ? "rootless" : "local");
    drafts.socketPath = usable && saved.socketPath ? saved.socketPath : (context.socket || "");
    drafts.timeoutMs = usable && Number.isFinite(Number(saved.timeoutMs)) ? Number(saved.timeoutMs) : 15000;

    drafts.logTailDefault = settings ? settings.logTailDefault : 200;
    drafts.composeWorkingDir = settings ? settings.composeWorkingDir : "";
    drafts.defaultEngine = settings ? settings.defaultEngine : "auto";
    drafts.confirmDestructive = settings ? Boolean(settings.confirmDestructive) : true;

    const composePrefs = readLocal(COMPOSE_PREFS_STORAGE_KEY, null) || {};
    drafts.discoverExternal = composePrefs.discoverExternal === undefined
      ? true
      : Boolean(composePrefs.discoverExternal);
    drafts.composeTemplate = composePrefs.template || "blank";
  }

  /* ---------------------------------------------------------------------- */
  /* 数据加载                                                               */
  /* ---------------------------------------------------------------------- */

  async function loadAll({ quiet = false } = {}) {
    const results = await Promise.all([
      api.listEngines().catch((error) => {
        if (!quiet) toast(error && error.message ? error.message : "读取引擎列表失败", "danger");
        return [];
      }),
      api.detectEngines().catch(() => null),
      api.getSettings().catch((error) => {
        if (!quiet) toast(error && error.message ? error.message : "读取设置失败", "danger");
        return null;
      }),
    ]);
    if (stopped()) return;
    engines = Array.isArray(results[0]) ? results[0] : [];
    detection = results[1] || null;
    if (results[2]) settings = results[2];
  }

  function defaultEngineLabel() {
    if (!settings) return "—";
    if (!settings.defaultEngine || settings.defaultEngine === "auto") return "自动选择在线引擎";
    const match = engines.find((engine) => engine.id === settings.defaultEngine);
    return match ? `${match.name} ${match.version}` : settings.defaultEngine;
  }

  /* ---------------------------------------------------------------------- */
  /* 1 · 容器引擎检测                                                       */
  /* ---------------------------------------------------------------------- */

  function engineRow(engine) {
    const state = engineState(engine);
    const controls = el("div", { class: "cm-settings-control" });
    controls.append(
      badge(state.label, state.tone, { dot: true }),
      badge(engine.rootless ? "Rootless" : "Rootful", engine.rootless ? "info" : "neutral"),
    );
    if (engine.installed && !engine.active) {
      const switchBtn = button("切换", {
        variant: "secondary",
        compact: true,
        icon: "arrow-right",
        title: `切换到 ${engine.name}`,
      });
      switchBtn.addEventListener("click", () => void switchEngine(engine, switchBtn));
      controls.append(switchBtn);
    }
    if (settings && settings.defaultEngine === engine.id) {
      controls.append(badge("默认", "info"));
    } else if (engine.installed) {
      controls.append(button("设为默认", {
        variant: "ghost",
        compact: true,
        onClick: () => void setDefaultEngine(engine.id),
      }));
    }

    return el(
      "div",
      { class: "cm-settings-row" },
      el(
        "div",
        { class: "cm-settings-label" },
        el("span", { class: "cm-settings-name" }, `${engine.name} ${engine.version}`),
        el(
          "span",
          { class: "cm-settings-hint" },
          `${engine.socket || "未检测到 Socket"}${engine.active ? " · 当前活动引擎" : ""}`,
        ),
      ),
      controls,
    );
  }

  function detectionRows() {
    const rows = [];
    const results = (detection && detection.results) || [];
    for (const engine of engines) {
      const label = engine.kind === "docker" ? "Docker" : "Podman";
      const cliPath = (results.find((item) => item.engineId === engine.id) || {}).cli || "—";
      const caps = engine.capabilities || {};

      rows.push({
        key: `${engine.id}:cli`,
        component: `${label} CLI`,
        version: engine.installed ? (engine.cliVersion || engine.version || "—") : "—",
        path: engine.installed ? cliPath : "—",
        state: engine.installed ? "已安装" : "未安装",
        tone: engine.installed ? "success" : "neutral",
      });

      let socketState = "连接异常";
      let socketTone = "danger";
      if (engine.status === "online") {
        socketState = "可连接";
        socketTone = "success";
      } else if (engine.status === "stopped") {
        socketState = "未运行";
        socketTone = "warning";
      } else if (engine.status === "permission_denied") {
        socketState = "权限不足";
      } else if (engine.status === "not_installed") {
        socketState = "未安装";
        socketTone = "neutral";
      }
      rows.push({
        key: `${engine.id}:socket`,
        component: `${label} Socket`,
        version: "—",
        path: engine.socket || "—",
        state: socketState,
        tone: socketTone,
      });

      const composeReady = Boolean(engine.composeVersion) && engine.status === "online";
      rows.push({
        key: `${engine.id}:compose`,
        component: `${label} Compose`,
        version: engine.composeVersion || "—",
        path: engine.kind === "docker" ? "docker compose（插件）" : "podman-compose",
        state: !engine.composeVersion ? "未安装" : composeReady ? "可用" : "不可用",
        tone: !engine.composeVersion ? "neutral" : composeReady ? "success" : "warning",
      });

      if (engine.kind === "podman") {
        const quadletReady = Boolean(caps.quadlet) && engine.status === "online";
        rows.push({
          key: `${engine.id}:quadlet`,
          component: "Quadlet",
          version: caps.quadlet ? "systemd" : "—",
          path: "~/.config/containers/systemd",
          state: caps.quadlet ? (quadletReady ? "可用" : "不可用") : "不支持",
          tone: caps.quadlet ? (quadletReady ? "success" : "warning") : "neutral",
        });
      }
    }
    return rows;
  }

  function detectionTable() {
    return compactTable({
      columns: [
        { key: "component", label: "组件" },
        { key: "version", label: "版本", mono: true },
        {
          key: "path",
          label: "路径",
          hideBelow: "md",
          render: (row) => el("span", { class: "cm-mono cm-truncate", title: row.path }, row.path),
        },
        {
          key: "state",
          label: "状态",
          render: (row) => badge(row.state, row.tone, { dot: true }),
        },
      ],
      rows: detectionRows(),
      label: "容器引擎探测结果",
      emptyText: "未检测到任何容器引擎",
    });
  }

  function engineSection() {
    const actions = el("div", { class: "cm-row", style: { gap: "6px" } });
    const redetectBtn = button("重新检测", { variant: "secondary", compact: true, icon: "refresh-cw" });
    redetectBtn.dataset.cmFocus = "redetect";
    redetectBtn.addEventListener("click", () => void redetect(redetectBtn));
    actions.append(redetectBtn);
    if (settings && settings.defaultEngine && settings.defaultEngine !== "auto") {
      actions.append(button("自动选择", {
        variant: "ghost",
        compact: true,
        icon: "zap",
        title: "默认引擎改回自动选择在线引擎",
        onClick: () => void setDefaultEngine("auto"),
      }));
    }

    const subtitle = [
      `默认引擎：${defaultEngineLabel()}`,
      detection ? `检测于 ${fmtRelative(detection.checkedAt)}` : null,
    ].filter(Boolean).join(" · ");

    const body = el("div", { class: "cm-stack", style: { gap: "10px" } });
    if (engines.length === 0) {
      body.append(feedback({ message: "没有读取到引擎信息，可以尝试重新检测。", tone: "info" }));
    } else {
      const rows = el("div");
      for (const engine of engines) rows.append(engineRow(engine));
      body.append(rows);
    }
    body.append(detectionTable());

    return section({
      title: "容器引擎检测",
      subtitle,
      help: "重新检测会扫描 Docker / Podman 的 CLI、Socket 与 Compose 插件；Rootless 使用用户级 Socket，Rootful 使用系统级 Socket。",
      actions,
      className: "is-wide",
      children: body,
    });
  }

  async function redetect(btn) {
    buttonBusy(btn, true, "检测中…");
    try {
      const [engineList, report] = await Promise.all([api.listEngines(), api.detectEngines()]);
      if (stopped()) return;
      engines = Array.isArray(engineList) ? engineList : [];
      detection = report || null;
      toast("已完成引擎检测", "success");
    } catch (error) {
      toast(error && error.message ? error.message : "检测失败", "danger");
    } finally {
      if (btn.isConnected) buttonBusy(btn, false);
    }
    paint();
  }

  async function switchEngine(engine, btn) {
    buttonBusy(btn, true, "切换中…");
    try {
      await api.switchEngine(engine.id);
      toast(`已切换至 ${engine.name}`, "success");
      await ctx.refreshShell();
    } catch (error) {
      toast(error && error.message ? error.message : "切换引擎失败", "danger");
      if (btn.isConnected) buttonBusy(btn, false);
    }
  }

  async function setDefaultEngine(engineId) {
    try {
      const next = await api.saveSettings({ defaultEngine: engineId });
      settings = next;
      drafts.defaultEngine = engineId;
      if (baselineDrafts) baselineDrafts.defaultEngine = engineId;
      toast(engineId === "auto" ? "默认引擎已改为自动" : `默认引擎已设为 ${engineId}`, "success");
      paint();
    } catch (error) {
      toast(error && error.message ? error.message : "设置默认引擎失败", "danger");
    }
  }

  /* ---------------------------------------------------------------------- */
  /* 2 · 连接配置                                                           */
  /* ---------------------------------------------------------------------- */

  function connectionSection() {
    const modeHint = {
      local: "通过本机 Unix Socket 访问引擎（Docker 通常需要 docker 组权限）",
      rootless: "用户级 Rootless Socket，例如 /run/user/1000/podman/podman.sock",
      ssh: "SSH 远程连接为预留能力，待后端接入",
    };
    const modeField = selectField({
      label: "连接模式",
      options: [
        { value: "local", label: "本地 Unix Socket" },
        { value: "rootless", label: "Rootless Socket" },
        { value: "ssh", label: "SSH 远程（预留）", disabled: true },
      ],
      value: drafts.mode,
      hint: modeHint[drafts.mode] || modeHint.local,
      onChange: (value) => {
        drafts.mode = value;
        modeField.setHint(modeHint[value] || modeHint.local);
      },
    });

    const socketField = inputField({
      label: "Socket 路径",
      value: drafts.socketPath,
      mono: true,
      placeholder: "unix:///var/run/docker.sock",
      hint: "留空时使用引擎默认 Socket；支持 unix:// 与 tcp:// 前缀",
      ariaLabel: "Socket 路径",
      onInput: (value) => {
        drafts.socketPath = value;
      },
    });
    socketField.root.style.gridColumn = "1 / -1";

    const timeoutField = inputField({
      label: "CLI 超时（ms）",
      type: "number",
      min: 500,
      max: 120000,
      step: 500,
      value: String(drafts.timeoutMs),
      hint: "单条 CLI 调用最长等待时间，超时返回 NETWORK_ERROR",
      onInput: (value) => {
        drafts.timeoutMs = value === "" ? 0 : Number(value);
      },
    });

    const logTailField = inputField({
      label: "日志默认行数",
      type: "number",
      min: 20,
      max: 2000,
      step: 10,
      value: String(drafts.logTailDefault),
      hint: "打开容器日志时默认拉取的行数（20–2000）",
      onInput: (value) => {
        drafts.logTailDefault = value === "" ? 0 : Number(value);
      },
    });

    connectionResultHost = el("div", { class: "cm-stack", style: { gap: "6px" } });

    const testBtn = button("测试连接", { variant: "secondary", compact: true, icon: "plug" });
    testBtn.dataset.cmFocus = "test-connection";
    testBtn.addEventListener("click", () => void testConnection(testBtn));

    const saveBtn = button("保存配置", { variant: "primary", compact: true, icon: "save" });
    saveBtn.dataset.cmFocus = "save-settings";
    saveBtn.addEventListener("click", () => void saveConfiguration(saveBtn));

    return section({
      title: "连接配置",
      help: "本地模式使用系统级 Socket（Docker 通常需要 docker 组权限），Rootless 使用用户级 Socket；连接模式、Socket 与超时先保存在本地，待后端接入后下发到引擎连接池。",
      children: el(
        "div",
        { class: "cm-stack", style: { gap: "10px" } },
        el("div", { class: "cm-field-grid" }, modeField, timeoutField, socketField, logTailField),
        el(
          "div",
          { class: "cm-row", style: { gap: "6px", flexWrap: "wrap" } },
          testBtn,
          saveBtn,
        ),
        connectionResultHost,
      ),
    });
  }

  async function testConnection(btn) {
    if (connectionResultHost) connectionResultHost.replaceChildren();
    buttonBusy(btn, true, "测试中…");
    try {
      const result = await api.testConnection({
        engineId: ctx.engineContext && ctx.engineContext.engineId,
        socket: drafts.socketPath,
        mode: drafts.mode,
        timeoutMs: drafts.timeoutMs,
      });
      if (stopped() || !connectionResultHost) return;
      connectionResultHost.replaceChildren(
        feedback({
          tone: result.ok ? "success" : "danger",
          title: result.ok ? "连接成功" : "连接失败",
          message: `${result.message || ""}${result.latencyMs !== undefined ? ` · 延迟 ${result.latencyMs} ms` : ""}${result.version ? ` · 版本 ${result.version}` : ""}`,
        }),
      );
    } catch (error) {
      if (connectionResultHost) {
        connectionResultHost.replaceChildren(
          feedback({ message: error && error.message ? error.message : "测试失败", tone: "danger" }),
        );
      }
    } finally {
      if (btn.isConnected) buttonBusy(btn, false);
    }
  }

  async function saveConfiguration(btn) {
    const logTail = Number(drafts.logTailDefault);
    if (!Number.isFinite(logTail) || logTail < 20 || logTail > 2000) {
      toast("默认日志行数需在 20–2000 之间", "danger");
      return;
    }
    const timeout = Number(drafts.timeoutMs);
    if (!Number.isFinite(timeout) || timeout < 500 || timeout > 120000) {
      toast("CLI 超时需在 500–120000 ms 之间", "danger");
      return;
    }
    if (!String(drafts.composeWorkingDir).trim().startsWith("/")) {
      toast("Compose 工作目录必须是绝对路径", "danger");
      return;
    }

    buttonBusy(btn, true, "保存中…");
    try {
      settings = await api.saveSettings({
        composeWorkingDir: drafts.composeWorkingDir,
        logTailDefault: Math.trunc(logTail),
        defaultEngine: drafts.defaultEngine,
        confirmDestructive: Boolean(drafts.confirmDestructive),
      });
      if (stopped()) return;
      writeLocal(CONNECTION_STORAGE_KEY, {
        engineId: (ctx.engineContext && ctx.engineContext.engineId) || "",
        mode: drafts.mode,
        socketPath: drafts.socketPath,
        timeoutMs: timeout,
      });
      writeLocal(COMPOSE_PREFS_STORAGE_KEY, {
        discoverExternal: Boolean(drafts.discoverExternal),
        template: drafts.composeTemplate,
      });
      baselineDrafts = cloneDrafts();
      if (connectionResultHost) {
        connectionResultHost.replaceChildren(
          feedback({ message: "配置已保存：Compose 目录、日志行数与默认引擎已写入设置。", tone: "success" }),
        );
      }
      toast("配置已保存", "success");
      await ctx.refreshShell();
      paint();
    } catch (error) {
      if (connectionResultHost) {
        connectionResultHost.replaceChildren(
          feedback({
            tone: "danger",
            message: error && error.message ? error.message : "保存失败",
            details: error && error.details ? error.details : undefined,
            command: error && error.command ? error.command : undefined,
          }),
        );
      }
      toast(error && error.message ? error.message : "保存失败", "danger");
    } finally {
      if (btn.isConnected) buttonBusy(btn, false);
    }
  }

  /* ---------------------------------------------------------------------- */
  /* 3 · Compose 工作目录                                                   */
  /* ---------------------------------------------------------------------- */

  function composeSection() {
    const dirField = inputField({
      label: "受管 Compose 根目录",
      value: drafts.composeWorkingDir,
      mono: true,
      placeholder: "/home/user/compose",
      hint: "必须是绝对路径；新建的 Compose 项目会创建在该目录下",
      ariaLabel: "Compose 工作目录",
      onInput: (value) => {
        drafts.composeWorkingDir = value;
      },
    });
    dirField.root.style.gridColumn = "1 / -1";

    const discoverField = switchField({
      label: "自动发现外部 Compose 项目",
      checked: drafts.discoverExternal,
      hint: "扫描工作目录并合并 docker / podman compose ls 结果（后端接入后生效）",
      onChange: (checked) => {
        drafts.discoverExternal = checked;
      },
    });

    const templateField = selectField({
      label: "新建项目默认模板",
      options: COMPOSE_TEMPLATES,
      value: drafts.composeTemplate,
      hint: "作为「部署 Compose」新建项目的初始 YAML",
      onChange: (value) => {
        drafts.composeTemplate = value;
      },
    });

    return section({
      title: "Compose 工作目录",
      help: "自动发现会扫描受管根目录，并合并 docker / podman compose ls 的结果。",
      children: el(
        "div",
        { class: "cm-stack", style: { gap: "10px" } },
        el("div", { class: "cm-field-grid" }, dirField, templateField),
        discoverField,
        el("span", { class: "cm-caption" }, "修改后到「连接配置」点击「保存配置」统一提交。"),
      ),
    });
  }

  /* ---------------------------------------------------------------------- */
  /* 4 · 镜像仓库与加速                                                     */
  /* ---------------------------------------------------------------------- */

  function registrySection() {
    const registries = (settings && settings.registries) || [];

    const addBtn = button("添加仓库", { variant: "secondary", compact: true, icon: "plus" });
    addBtn.dataset.cmFocus = "add-registry";
    addBtn.addEventListener("click", () => openAddRegistry());

    const table = compactTable({
      columns: [
        {
          key: "name",
          label: "名称",
          render: (row) => el(
            "span",
            { class: "cm-stack", style: { gap: "0", minWidth: "0" } },
            el("span", { class: "cm-cell-title cm-truncate" }, row.name),
            row.isDefault ? badge("默认加速", "info") : el("span", { class: "cm-cell-sub" }, "备用"),
          ),
        },
        {
          key: "url",
          label: "地址",
          hideBelow: "md",
          render: (row) => el("span", { class: "cm-mono cm-truncate", title: row.url }, row.url),
        },
        {
          key: "auth",
          label: "认证",
          render: (row) => (row.username
            ? badge("已登录", "success", { title: `账号 ${row.username}` })
            : badge("公开", "neutral")),
        },
        {
          key: "latency",
          label: "延迟",
          align: "right",
          mono: true,
          hideBelow: "md",
          render: (row) => (row.reachable === false
            ? badge("超时", "danger")
            : `${Number(row.latencyMs) || 0} ms`),
        },
        {
          key: "actions",
          label: "操作",
          align: "right",
          render: (row) => {
            const testBtn = button("测速", { variant: "ghost", compact: true, icon: "activity" });
            testBtn.dataset.cmFocus = `test-registry-${row.id}`;
            testBtn.addEventListener("click", (event) => {
              event.stopPropagation();
              void testRegistry(row, testBtn);
            });
            const removeBtn = button("移除", { variant: "danger-ghost", compact: true, icon: "trash" });
            removeBtn.addEventListener("click", (event) => {
              event.stopPropagation();
              void removeRegistry(row);
            });
            return el("div", { class: "cm-row", style: { gap: "4px", justifyContent: "flex-end" } }, testBtn, removeBtn);
          },
        },
      ],
      rows: registries,
      label: "镜像仓库",
      emptyText: "尚未添加镜像仓库",
    });

    return section({
      title: "镜像仓库与加速",
      help: "拉取镜像时优先使用默认加速仓库，名称旁标记「默认加速」；私有仓库密码仅保存在本地，界面不会回显；内网 HTTP 仓库需在添加时勾选 insecure。",
      actions: addBtn,
      className: "is-wide",
      children: table,
    });
  }

  async function testRegistry(registry, btn) {
    buttonBusy(btn, true, "测速…");
    try {
      const result = await api.testRegistry(registry.id);
      toast(
        result.ok ? `${registry.name} 可用 · ${result.latencyMs} ms` : `${registry.name}：${result.message}`,
        result.ok ? "success" : "danger",
      );
      const next = await api.getSettings();
      if (stopped()) return;
      settings = next;
      paint();
    } catch (error) {
      toast(error && error.message ? error.message : "测速失败", "danger");
      if (btn.isConnected) buttonBusy(btn, false);
    }
  }

  async function removeRegistry(registry) {
    const confirmed = await confirmDialog({
      title: `移除仓库「${registry.name}」？`,
      message: "移除后拉取该仓库镜像需要重新添加地址与凭据，已下载的镜像不受影响。",
      confirmLabel: "移除",
      danger: true,
    });
    if (!confirmed) return;
    try {
      const next = await api.removeRegistry(registry.id);
      settings = next;
      toast(`已移除 ${registry.name}`, "success");
      paint();
    } catch (error) {
      toast(error && error.message ? error.message : "移除失败", "danger");
    }
  }

  function openAddRegistry() {
    const nameField = inputField({
      label: "名称",
      placeholder: "例如 内网 Harbor",
      autocomplete: "off",
      ariaLabel: "仓库名称",
    });
    const urlField = inputField({
      label: "地址",
      placeholder: "https://registry.example.com",
      mono: true,
      autocomplete: "off",
      ariaLabel: "仓库地址",
    });
    const userField = inputField({
      label: "用户名",
      placeholder: "留空表示匿名拉取",
      autocomplete: "username",
      ariaLabel: "仓库用户名",
    });
    const passwordField = inputField({
      label: "密码 / Token",
      type: "password",
      placeholder: "保存后不再回显",
      autocomplete: "new-password",
      hint: "只用于登录该仓库，界面不会再次显示密文",
      ariaLabel: "仓库密码或 Token",
    });
    const insecureField = switchField({
      label: "允许 HTTP（内网不安全仓库）",
      checked: false,
      hint: "仅对可信内网使用",
    });
    const errorHost = el("div");

    const dialogBody = el(
      "div",
      { class: "cm-stack" },
      nameField,
      urlField,
      userField,
      passwordField,
      insecureField,
      errorHost,
    );

    openDialog({
      title: "添加镜像仓库",
      help: "添加后可在列表中测速；列表中的第一条仓库自动作为默认加速仓库。",
      body: dialogBody,
      actions: [
        { label: "取消", variant: "secondary", value: "cancel" },
        {
          label: "添加",
          variant: "primary",
          onClick: async (handle) => {
            const name = String(nameField.getValue() || "").trim();
            const url = String(urlField.getValue() || "").trim();
            if (!name) {
              errorHost.replaceChildren(feedback({ message: "仓库名称不能为空", tone: "danger" }));
              return;
            }
            if (!/^https?:\/\/[^\s/]+/i.test(url)) {
              errorHost.replaceChildren(feedback({ message: "仓库地址需以 http:// 或 https:// 开头", tone: "danger" }));
              return;
            }
            try {
              const next = await api.addRegistry({
                name,
                url,
                username: String(userField.getValue() || "").trim(),
                password: String(passwordField.getValue() || ""),
                insecure: Boolean(insecureField.getValue()),
              });
              if (stopped()) return;
              settings = next;
              handle.close("added");
              toast(`已添加仓库 ${name}`, "success");
              paint();
            } catch (error) {
              errorHost.replaceChildren(
                feedback({
                  tone: "danger",
                  message: error && error.message ? error.message : "添加失败",
                  details: error && error.details ? error.details : undefined,
                }),
              );
            }
          },
        },
      ],
    });
  }

  /* ---------------------------------------------------------------------- */
  /* 5 · 外观与原型演示                                                     */
  /* ---------------------------------------------------------------------- */

  function appearanceSection() {
    const appearance = getAppearance();

    ui.themeTabs = tabs({
      items: THEME_OPTIONS.map((option) => ({ id: option.id, label: option.label })),
      value: appearance.themePreference,
      label: "主题模式",
      onChange: (id) => setThemePreference(id),
    });

    const accentList = el("ul", { class: "cm-accent-dots" });
    ui.accentDots = new Map();
    for (const option of ACCENT_OPTIONS) {
      const dot = el("button", {
        class: "cm-accent-dot",
        type: "button",
        dataset: { accent: option.id },
        "aria-pressed": appearance.accent === option.id ? "true" : "false",
        "aria-label": `强调色：${option.label}`,
        title: `${option.label} · ${appearance.resolvedTheme === "dark" ? option.dark : option.light}`,
        onClick: () => setAccentPreference(option.id),
      });
      if (appearance.accent === option.id) dot.classList.add("is-active");
      ui.accentDots.set(option.id, dot);
      accentList.append(el("li", null, dot));
    }

    const themeRow = el(
      "div",
      { class: "cm-settings-row" },
      el(
        "div",
        { class: "cm-settings-label" },
        el("span", { class: "cm-settings-name" }, "主题模式"),
      ),
      el("div", { class: "cm-settings-control" }, ui.themeTabs),
    );

    const accentRow = el(
      "div",
      { class: "cm-settings-row" },
      el(
        "div",
        { class: "cm-settings-label" },
        el("span", { class: "cm-settings-name" }, "强调色"),
      ),
      el("div", { class: "cm-settings-control" }, accentList),
    );

    const resetBtn = button("重置 Mock 数据", { variant: "danger-ghost", compact: true, icon: "rotate-cw" });
    resetBtn.addEventListener("click", () => void resetMock(resetBtn));

    const scenarioHeader = el(
      "div",
      { class: "cm-row", style: { gap: "8px", flexWrap: "wrap", marginBlockStart: "4px", justifyContent: "flex-end" } },
      resetBtn,
    );

    const currentScenario = ctx.engineContext && ctx.engineContext.scenario;
    const scenarioGrid = el("div", { class: "cm-scenario-grid" });
    for (const scenario of SCENARIOS) {
      const btn = el(
        "button",
        {
          class: "cm-scenario",
          type: "button",
          "aria-pressed": scenario.id === currentScenario ? "true" : "false",
          title: scenario.description,
        },
        el("span", { class: "cm-scenario-name" }, scenario.short),
        el("span", { class: "cm-scenario-desc" }, scenario.label),
      );
      btn.addEventListener("click", () => void applyScenario(scenario.id, btn));
      scenarioGrid.append(btn);
    }

    return section({
      title: "外观与原型演示",
      help: "嵌入 GoDesk 时主题与强调色自动跟随宿主外观（data-accent），独立预览时使用本地偏好；演示场景仅作前端原型模拟，不写入真实引擎。",
      className: "is-wide",
      children: el("div", { class: "cm-stack", style: { gap: "4px" } }, themeRow, accentRow, scenarioHeader, scenarioGrid),
    });
  }

  function syncAppearance() {
    if (stopped() || !ui.themeTabs) return;
    const appearance = getAppearance();
    const tabNodes = Array.from(ui.themeTabs.querySelectorAll(".cm-tab"));
    THEME_OPTIONS.forEach((option, index) => {
      const node = tabNodes[index];
      if (!node) return;
      const selected = option.id === appearance.themePreference;
      node.classList.toggle("is-active", selected);
      node.setAttribute("aria-selected", selected ? "true" : "false");
      node.tabIndex = selected ? 0 : -1;
    });
    for (const [id, dot] of ui.accentDots) {
      const selected = id === appearance.accent;
      dot.classList.toggle("is-active", selected);
      dot.setAttribute("aria-pressed", selected ? "true" : "false");
    }
  }

  async function applyScenario(scenarioId, btn) {
    if (ctx.engineContext && ctx.engineContext.scenario === scenarioId) return;
    if (isDirty()) {
      const confirmed = await confirmDialog({
        title: "切换演示场景？",
        message: "当前设置页有未保存的修改，切换场景会重新加载数据并丢弃这些编辑。",
        confirmLabel: "切换场景",
        danger: true,
      });
      if (!confirmed) return;
    }
    buttonBusy(btn, true, "切换中…");
    try {
      await api.setScenario(scenarioId);
      toast("已切换演示场景", "success");
    } catch (error) {
      toast(error && error.message ? error.message : "切换场景失败", "danger");
      if (btn.isConnected) buttonBusy(btn, false);
    }
  }

  async function resetMock(btn) {
    const confirmed = await confirmDialog({
      title: "重置 Mock 数据？",
      message: "当前场景的容器、Compose 项目、镜像、网络、存储卷与设置都会恢复到初始种子数据。",
      confirmLabel: "重置数据",
      danger: true,
    });
    if (!confirmed) return;
    buttonBusy(btn, true, "重置中…");
    try {
      await api.resetMockData();
      toast("Mock 数据已重置", "success");
    } catch (error) {
      toast(error && error.message ? error.message : "重置失败", "danger");
      if (btn.isConnected) buttonBusy(btn, false);
    }
  }

  /* ---------------------------------------------------------------------- */
  /* 页面绘制                                                               */
  /* ---------------------------------------------------------------------- */

  function paint() {
    if (stopped()) return;
    const focusKey = document.activeElement && document.activeElement.dataset
      ? document.activeElement.dataset.cmFocus
      : null;

    const grid = el("div", { class: "cm-settings-grid", style: { alignItems: "start" } });
    const context = ctx.engineContext || {};
    if (context.ready === false && context.error) {
      grid.append(
        el(
          "div",
          { class: "is-wide" },
          feedback({
            tone: "warning",
            title: "引擎当前不可用",
            message: `${(context.error.message || "无法连接容器引擎").replace(/。$/, "")}。设置页仍可用于排查与恢复。`,
            command: context.error.command,
            details: context.error.details,
          }),
        ),
      );
    }

    grid.append(
      engineSection(),
      connectionSection(),
      composeSection(),
      registrySection(),
      appearanceSection(),
    );
    root.replaceChildren(grid);
    syncAppearance();

    if (focusKey) {
      const target = root.querySelector(`[data-cm-focus="${focusKey}"]`);
      if (target && typeof target.focus === "function") {
        try {
          target.focus({ preventScroll: true });
        } catch (error) {
          /* 忽略 focus 选项差异 */
        }
      }
    }
  }

  /* ---------------------------------------------------------------------- */
  /* 生命周期                                                               */
  /* ---------------------------------------------------------------------- */

  await loadAll({ quiet: true });
  if (stopped()) {
    return { destroy() { destroyed = true; } };
  }
  hydrateDrafts();
  baselineDrafts = cloneDrafts();
  paint();
  appearanceUnsub = subscribeAppearance(syncAppearance);

  return {
    destroy() {
      destroyed = true;
      if (appearanceUnsub) {
        appearanceUnsub();
        appearanceUnsub = null;
      }
    },
    async beforeLeave() {
      if (!isDirty()) return true;
      const confirmed = await confirmDialog({
        title: "放弃未保存的更改？",
        message: "设置页有尚未保存的修改，离开后会丢失这些编辑。",
        confirmLabel: "放弃修改",
        cancelLabel: "继续编辑",
        danger: true,
      });
      return confirmed === true;
    },
  };
}
