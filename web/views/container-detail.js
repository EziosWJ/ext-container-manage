/**
 * web/views/container-detail.js — 容器详情 6 标签工作台
 *
 * 由 containers.js 调用：
 *   mountContainerDetail(hostEl, {
 *     containerId, initialTab, ctx, onMutated, onClose,
 *     onTabChange, onToggleExpand, getExpanded,
 *   }) => { destroy, selectTab, reload }
 *
 * 约定：
 *  - 统计默认单次快照；只有用户显式「开始实时采样」才会每 1.5s 拉取，
 *    切标签 / 关闭 / 销毁时立即 clearInterval。
 *  - 日志只在用户显式打开「跟随日志」时才调用 streamContainerLogs，
 *    关闭开关或切出日志页立即 stop()。
 */

import api from "../api.js";
import {
  fmtBytes,
  fmtDateTime,
  fmtPercent,
  fmtRelative,
  fmtUptime,
  isSensitiveEnvKey,
  maskEnvValue,
  shortId,
  statusLabel,
  statusTone,
} from "../format.js";
import {
  badge,
  button,
  buttonBusy,
  chips,
  compactTable,
  confirmDialog,
  copyButton,
  el,
  emptyState,
  filterToolbar,
  helpTip,
  icon,
  loadingBlock,
  metaGrid,
  metricSparkline,
  section,
  selectField,
  stateView,
  switchField,
  tabs,
  toast,
} from "../components.js";

const TAB_ITEMS = [
  { id: "info", label: "基本", icon: "info" },
  { id: "ports", label: "端口/挂载", icon: "plug" },
  { id: "env", label: "环境变量", icon: "key" },
  { id: "stats", label: "监控", icon: "activity" },
  { id: "logs", label: "日志", icon: "file-text" },
  { id: "terminal", label: "终端", icon: "terminal" },
];

const RUNNING_STATES = ["running", "paused", "restarting"];
const TERMINAL_STATES = ["running", "paused"];

function fmtClock(value) {
  const text = fmtDateTime(value);
  return text === "—" ? "" : text.slice(11);
}

function highlightText(text, query) {
  const frag = document.createDocumentFragment();
  const source = text === null || text === undefined ? "" : String(text);
  if (!query) {
    frag.append(document.createTextNode(source));
    return frag;
  }
  const q = query.toLowerCase();
  if (!q) {
    frag.append(document.createTextNode(source));
    return frag;
  }
  const lower = source.toLowerCase();
  let cursor = 0;
  while (cursor < source.length) {
    const index = lower.indexOf(q, cursor);
    if (index < 0) {
      frag.append(document.createTextNode(source.slice(cursor)));
      break;
    }
    if (index > cursor) frag.append(document.createTextNode(source.slice(cursor, index)));
    frag.append(el("mark", null, source.slice(index, index + q.length)));
    cursor = index + q.length;
  }
  return frag;
}

async function writeClipboard(text) {
  const value = text === null || text === undefined ? "" : String(text);
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch (error) {
    /* fall through */
  }
  try {
    const proxy = el("textarea", { class: "cm-clipboard-proxy", "aria-hidden": "true", readonly: true });
    proxy.value = value;
    proxy.style.position = "fixed";
    proxy.style.top = "-9999px";
    proxy.style.opacity = "0";
    document.body.append(proxy);
    proxy.select();
    const ok = typeof document.execCommand === "function" ? document.execCommand("copy") : false;
    proxy.remove();
    return Boolean(ok);
  } catch (error) {
    return false;
  }
}

export function mountContainerDetail(containerEl, options = {}) {
  const host = containerEl;
  const opts = options && typeof options === "object" ? options : {};
  const containerId = String(opts.containerId || "");
  const ctx = opts.ctx && typeof opts.ctx === "object" ? opts.ctx : {};
  const engineKind = ctx.engineContext && ctx.engineContext.engine ? ctx.engineContext.engine.kind : "";

  const state = {
    container: null,
    activeTab: TAB_ITEMS.some((item) => item.id === opts.initialTab) ? opts.initialTab : "info",
    expanded: typeof opts.getExpanded === "function" ? Boolean(opts.getExpanded()) : false,
    destroyed: false,
    env: { query: "", revealed: new Set() },
    stats: {
      snapshot: null,
      cpuSeries: [],
      memSeries: [],
      seeded: false,
      sampling: false,
      timer: null,
      loading: false,
      refs: null,
    },
    logs: {
      lines: [],
      tail: 500,
      query: "",
      timestamps: false,
      wrap: true,
      follow: false,
      stop: null,
      loading: false,
      loaded: false,
      view: null,
      meta: null,
      shown: 0,
    },
    term: {
      shell: "/bin/sh",
      connected: false,
      cwd: "/",
      history: [],
      cursor: -1,
      busy: false,
      lines: [],
      refs: null,
    },
  };

  let panels = new Map();
  let tabsEl = null;
  let tabSync = false;
  let loadSeq = 0;
  let paintHandle = 0;
  let logFilterTimer = null;

  host.style.display = "flex";
  host.style.flexDirection = "column";
  host.style.flex = "1 1 auto";
  host.style.minHeight = "0";
  host.style.overflow = "hidden";

  /* ------------------------------------------------------------------------ */
  /* shared helpers                                                           */
  /* ------------------------------------------------------------------------ */

  function c() {
    return state.container || {};
  }

  function canTerminal() {
    return TERMINAL_STATES.includes(c().state);
  }

  function reportError(title, error) {
    const message = error && error.message ? error.message : String(error || "操作失败");
    toast(`${title}失败：${message}`, "danger", { duration: 8000 });
  }

  function notifyMutated() {
    if (typeof opts.onMutated === "function") {
      try {
        opts.onMutated();
      } catch (error) {
        /* ignore */
      }
    }
  }

  function panelStack() {
    return el("div", {
      style: {
        display: "grid",
        alignContent: "start",
        gap: "12px",
        padding: "12px",
        overflow: "auto",
        overscrollBehavior: "contain",
        flex: "1 1 auto",
        minHeight: "0",
      },
    });
  }

  /* ------------------------------------------------------------------------ */
  /* header                                                                   */
  /* ------------------------------------------------------------------------ */

  function updateExpandLabel(btn, expanded) {
    if (!btn) return;
    const label = btn.querySelector(".cm-btn-label");
    if (label) label.textContent = expanded ? "还原" : "展开";
    btn.setAttribute("aria-pressed", expanded ? "true" : "false");
    btn.title = expanded ? "恢复分栏宽度" : "展开为全宽详情";
  }

  function buildHeader() {
    const data = c();
    const running = RUNNING_STATES.includes(data.state);
    const paused = data.state === "paused";
    const displayState = data.displayState || data.state;
    const unhealthy = displayState === "unhealthy";

    const title = el("h2", { class: "cm-detail-title cm-detail-name cm-truncate", title: data.name, style: { flex: "0 1 auto" } }, data.name);
    const stateBadge = badge(statusLabel(displayState), unhealthy ? "danger" : statusTone(displayState), {
      dot: true,
      pulse: data.state === "running" && !unhealthy,
      title: data.status || "",
    });
    // displayState 已经为 unhealthy 时不再重复一枚“异常”徽章。
    const health = data.health && !(unhealthy && data.health === "unhealthy")
      ? badge(
        data.health === "healthy" ? "健康" : data.health === "unhealthy" ? "异常" : "检查中",
        data.health === "healthy" ? "success" : data.health === "unhealthy" ? "danger" : "warning",
        { title: "健康检查" },
      )
      : null;

    const windowControls = el("div", { class: "cm-row", style: { gap: "4px", flex: "none" } });
    if (typeof opts.onToggleExpand === "function") {
      const expandBtn = button(state.expanded ? "还原" : "展开", {
        variant: "ghost",
        compact: true,
        icon: "panel-right",
        title: state.expanded ? "恢复分栏宽度" : "展开为全宽详情",
        onClick: (event) => {
          const next = Boolean(opts.onToggleExpand());
          state.expanded = next;
          updateExpandLabel(event.currentTarget, next);
        },
      });
      expandBtn.setAttribute("aria-pressed", state.expanded ? "true" : "false");
      windowControls.append(expandBtn);
    }
    if (typeof opts.onClose === "function") {
      windowControls.append(
        button("", {
          variant: "ghost",
          compact: true,
          className: "compact",
          icon: "x",
          title: "关闭详情",
          ariaLabel: "关闭详情",
          onClick: () => opts.onClose(),
        }),
      );
    }

    const titleRow = el(
      "div",
      { class: "cm-detail-header-row", style: { flexWrap: "nowrap", alignItems: "center", gap: "8px" } },
      el(
        "div",
        { class: "cm-row", style: { gap: "8px", flexWrap: "wrap", minWidth: "0", flex: "1 1 auto" } },
        title,
        stateBadge,
        health,
      ),
      windowControls.childElementCount > 0 ? windowControls : null,
    );

    const metaChips = [];
    if (data.image) metaChips.push(chips([data.image], { mono: true, limit: 1 }));
    if (data.compose && data.compose.project) {
      metaChips.push(chips([`Compose · ${data.compose.project}`], { limit: 1 }));
    }
    if (data.compose && data.compose.service) {
      metaChips.push(chips([`服务 · ${data.compose.service}`], { limit: 1 }));
    }
    if (data.pod && data.pod.name) {
      metaChips.push(chips([`Pod · ${data.pod.name}`], { limit: 1 }));
    }

    const subText = running
      ? `${shortId(data.id)} · 已运行 ${fmtUptime(data.uptimeSeconds)} · 创建于 ${fmtRelative(data.created)}`
      : `${shortId(data.id)} · ${data.status || statusLabel(displayState)} · 创建于 ${fmtRelative(data.created)}`;

    const metaRow = el(
      "div",
      { class: "cm-detail-header-row", style: { gap: "6px" } },
      ...metaChips,
      el("span", { class: "cm-detail-sub", title: subText }, subText),
    );

    const toggleBtn = button(running ? "停止" : "启动", {
      variant: running ? "secondary" : "primary",
      compact: true,
      icon: running ? "square" : "play",
      onClick: (event) => doAction(running ? "stop" : "start", event.currentTarget, running ? "停止" : "启动"),
    });
    const restartBtn = button("重启", {
      variant: "secondary",
      compact: true,
      icon: "rotate-cw",
      onClick: (event) => doAction("restart", event.currentTarget, "重启"),
    });
    const pauseBtn = button(paused ? "恢复" : "暂停", {
      variant: "secondary",
      compact: true,
      icon: paused ? "play" : "pause",
      disabled: !["running", "paused"].includes(data.state),
      onClick: (event) => doAction(paused ? "unpause" : "pause", event.currentTarget, paused ? "恢复" : "暂停"),
    });
    const deleteBtn = button("删除", {
      variant: "danger-ghost",
      compact: true,
      icon: "trash",
      onClick: (event) => removeThis(event.currentTarget),
    });

    const actionsRow = el(
      "div",
      { class: "cm-detail-actions" },
      toggleBtn,
      restartBtn,
      pauseBtn,
      el("span", { class: "cm-spacer" }),
      deleteBtn,
    );

    return el("header", { class: "cm-detail-header" }, titleRow, metaRow, actionsRow);
  }

  /* ------------------------------------------------------------------------ */
  /* actions                                                                  */
  /* ------------------------------------------------------------------------ */

  async function doAction(action, btn, label) {
    if (btn) buttonBusy(btn, true, `${label}中…`);
    try {
      await api.containerAction(containerId, action);
      toast(`${c().name} 已${label}`, "success");
    } catch (error) {
      reportError(label, error);
    } finally {
      if (btn) buttonBusy(btn, false);
      if (!state.destroyed) {
        await load({ silent: true });
        notifyMutated();
      }
    }
  }

  async function removeThis(btn) {
    const data = c();
    const active = RUNNING_STATES.includes(data.state);
    const result = await confirmDialog({
      title: `删除容器「${data.name}」？`,
      message: el(
        "div",
        { class: "cm-stack", style: { gap: "6px" } },
        el("p", null, "容器及其可写层会被永久删除，该操作不可撤销。"),
        active
          ? el("p", null, "容器正在运行；确认后将先强制停止，再执行删除。")
          : el("p", { class: "cm-caption" }, "容器当前未运行，可直接删除。"),
        el("p", { class: "cm-caption" }, `镜像 ${data.image} 不会被删除。`),
      ),
      confirmLabel: "删除容器",
      cancelLabel: "取消",
      danger: true,
      checkbox: { label: "同时移除关联匿名卷", defaultChecked: false },
    });
    const confirmed = typeof result === "object" ? result.confirmed : Boolean(result);
    if (!confirmed) return;
    const removeVolumes = typeof result === "object" ? Boolean(result.checked) : false;

    if (btn) buttonBusy(btn, true, "删除中…");
    try {
      await api.removeContainer(containerId, { force: active, removeVolumes });
      toast(`已删除容器 ${data.name}`, "success");
      notifyMutated();
      if (typeof opts.onClose === "function") opts.onClose();
    } catch (error) {
      reportError("删除容器", error);
      if (btn) buttonBusy(btn, false);
    }
  }

  async function startFromTerminal(btn) {
    if (btn) buttonBusy(btn, true, "启动中…");
    try {
      await api.containerAction(containerId, "start");
      toast(`${c().name} 已启动`, "success");
      await load({ silent: true });
      notifyMutated();
    } catch (error) {
      reportError("启动容器", error);
    } finally {
      if (btn) buttonBusy(btn, false);
    }
  }

  /* ------------------------------------------------------------------------ */
  /* tab 1 — 基本信息                                                          */
  /* ------------------------------------------------------------------------ */

  function buildInfo() {
    const data = c();
    const wrap = panelStack();
    const displayState = data.displayState || data.state;
    const showPod = (!engineKind || engineKind === "podman") && data.pod && data.pod.name;
    const stateText = RUNNING_STATES.includes(data.state)
      ? `已运行 ${fmtUptime(data.uptimeSeconds)}`
      : (data.status || statusLabel(displayState));

    const stateValue = el(
      "div",
      { class: "cm-row", style: { flexWrap: "wrap", gap: "6px" } },
      badge(statusLabel(displayState), displayState === "unhealthy" ? "danger" : statusTone(displayState), {
        dot: true,
        title: data.status || "",
      }),
      el("span", { class: "cm-caption" }, stateText),
    );

    const attachments = Array.isArray(data.networkAttachments) ? data.networkAttachments : [];
    const networkValue = attachments.length
      ? el(
        "div",
        { class: "cm-stack", style: { gap: "2px" } },
        ...attachments.map((item) => el(
          "div",
          { class: "cm-row", style: { gap: "6px" } },
          chips([item.name || "network"], { mono: true, limit: 1 }),
          el("span", { class: "cm-mono cm-caption" }, item.ip || "未分配 IP"),
        )),
      )
      : null;

    const items = [
      {
        label: "容器 ID",
        value: shortId(data.id),
        mono: true,
        copyText: data.id,
        title: data.id,
      },
      { label: "状态", value: stateValue, title: data.status || "" },
      { label: "镜像", value: data.image, mono: true, copyText: data.image, title: data.image },
      { label: "创建时间", value: fmtDateTime(data.created), title: fmtRelative(data.created) },
      {
        label: "Compose 项目",
        value: data.compose && data.compose.project
          ? `${data.compose.project}${data.compose.service ? ` · ${data.compose.service}` : ""}`
          : "独立容器",
        mono: Boolean(data.compose && data.compose.project),
      },
    ];

    if (showPod && data.pod && data.pod.name) {
      items.push({
        label: "所属 Pod",
        value: el(
          "div",
          { class: "cm-row", style: { gap: "6px" } },
          chips([data.pod.name], { mono: true, limit: 1 }),
          el("span", { class: "cm-caption" }, data.pod.role === "infra" ? "infra 容器" : "成员容器"),
        ),
      });
    }

    items.push(
      { label: "网络与 IP", value: networkValue },
      { label: "入口点", value: data.entrypoint || "—", mono: Boolean(data.entrypoint) },
      { label: "命令", value: data.command || "—", mono: Boolean(data.command) },
      { label: "重启策略", value: data.restartPolicy || "no", mono: true },
      {
        label: "工作目录",
        value: (data.terminal && data.terminal.cwd) || "/",
        mono: true,
      },
    );

    wrap.append(metaGrid(items, { compact: true }));

    const labels = data.labels && typeof data.labels === "object" ? data.labels : {};
    const keys = Object.keys(labels).sort((a, b) => a.localeCompare(b));
    const labelListNode = el("div", { class: "cm-env-list" });
    if (keys.length === 0) {
      labelListNode.append(
        el("div", { class: "cm-env-row", style: { gridTemplateColumns: "1fr" } }, el("span", { class: "cm-caption" }, "未设置标签")),
      );
    } else {
      for (const key of keys) {
        const val = labels[key] === null || labels[key] === undefined ? "" : String(labels[key]);
        const row = el("div", { class: "cm-env-row", style: { gridTemplateColumns: "minmax(0, 0.9fr) minmax(0, 1.4fr)" } });
        row.append(el("span", { class: "cm-env-key", title: key }, key));
        row.append(el("span", { class: "cm-env-value", title: val }, val));
        labelListNode.append(row);
      }
    }

    wrap.append(
      section({
        title: "标签（Labels）",
        compact: true,
        children: labelListNode,
      }),
    );

    // 非 Podman 引擎下即使偶有 pod 字段也不在信息栏展示 Pod 行。
    return wrap;
  }

  /* ------------------------------------------------------------------------ */
  /* tab 2 — 端口与挂载                                                        */
  /* ------------------------------------------------------------------------ */

  function buildPorts() {
    const data = c();
    const wrap = panelStack();

    const ports = Array.isArray(data.ports) ? data.ports : [];
    const portRows = ports.map((port, index) => {
      const hostText = port.publicPort === null || port.publicPort === undefined
        ? "未发布"
        : `${port.ip || "0.0.0.0"}:${port.publicPort}`;
      const containerText = port.privatePort === null || port.privatePort === undefined
        ? "—"
        : String(port.privatePort);
      const copyText = port.publicPort === null || port.publicPort === undefined
        ? `${containerText}/${port.type || "tcp"}`
        : `${port.ip || "0.0.0.0"}:${port.publicPort}->${containerText}/${port.type || "tcp"}`;
      return {
        key: `port-${index}`,
        host: hostText,
        container: containerText,
        protocol: port.type || "tcp",
        copyText,
      };
    });

    const portTable = compactTable({
      columns: [
        { key: "host", label: "宿主机地址:端口", mono: true },
        { key: "container", label: "容器端口", mono: true, align: "right", width: "96px" },
        { key: "protocol", label: "协议", width: "72px", render: (row) => badge(row.protocol, "neutral", { mono: true }) },
        {
          key: "copy",
          label: "",
          width: "44px",
          align: "right",
          sortable: false,
          render: (row) => {
            const btn = copyButton(row.copyText, "");
            btn.classList.add("compact");
            btn.title = "复制端口映射";
            btn.setAttribute("aria-label", "复制端口映射");
            return btn;
          },
        },
      ],
      rows: portRows,
      rowKey: "key",
      label: "端口映射",
      emptyText: "该容器没有发布端口映射",
    });

    wrap.append(
      section({
        title: "端口映射",
        compact: true,
        flush: true,
        children: portTable,
      }),
    );

    const mounts = Array.isArray(data.mounts) ? data.mounts : [];
    const mountRows = mounts.map((mount, index) => ({
      key: `mount-${index}`,
      type: mount.type || "volume",
      source: mount.type === "volume" ? (mount.name || "—") : (mount.source || mount.name || "—"),
      destination: mount.destination || "—",
      mode: mount.mode || "rw",
    }));

    const mountTable = compactTable({
      columns: [
        {
          key: "type",
          label: "类型",
          width: "76px",
          render: (row) => badge(row.type, row.type === "volume" ? "info" : row.type === "tmpfs" ? "neutral" : "warning", { mono: true }),
        },
        { key: "source", label: "源路径 / 卷名", mono: true },
        { key: "destination", label: "容器内目标", mono: true },
        { key: "mode", label: "权限", width: "64px", render: (row) => badge(row.mode, row.mode === "ro" ? "warning" : "success", { mono: true }) },
      ],
      rows: mountRows,
      rowKey: "key",
      label: "存储挂载",
      emptyText: "该容器没有存储挂载",
    });

    wrap.append(
      section({
        title: "存储挂载",
        compact: true,
        flush: true,
        children: mountTable,
      }),
    );

    return wrap;
  }

  /* ------------------------------------------------------------------------ */
  /* tab 3 — 环境变量                                                          */
  /* ------------------------------------------------------------------------ */

  function buildEnv() {
    const data = c();
    const env = Array.isArray(data.env) ? data.env : [];
    const wrap = el("div", {
      style: {
        display: "flex",
        flexDirection: "column",
        flex: "1 1 auto",
        minHeight: "0",
        overflow: "hidden",
      },
    });

    const countEl = el("span", { class: "cm-caption" });
    const listHost = el("div", {
      style: {
        flex: "1 1 auto",
        minHeight: "0",
        padding: "10px 12px 12px",
        overflow: "auto",
        overscrollBehavior: "contain",
      },
    });

    const toolbar = filterToolbar({
      search: {
        placeholder: "过滤变量名或值…",
        label: "过滤环境变量",
        value: state.env.query,
        clearable: true,
        onInput: (value) => {
          state.env.query = String(value || "");
          paint();
        },
        onClear: () => {
          state.env.query = "";
          paint();
        },
      },
      actions: [
        helpTip("含 PASSWORD、SECRET、TOKEN、KEY 等敏感变量默认遮罩显示。", "环境变量"),
        countEl,
      ],
    });

    function paint() {
      const query = state.env.query.trim().toLowerCase();
      const rows = env.filter((item) => {
        if (!query) return true;
        const key = String(item.key || "").toLowerCase();
        const value = String(item.value || "").toLowerCase();
        return key.includes(query) || value.includes(query);
      });
      countEl.textContent = `${rows.length} / ${env.length} 项`;

      if (env.length === 0) {
        listHost.replaceChildren(
          emptyState({
            title: "未设置环境变量",
            body: "该容器创建时没有注入额外的环境变量。",
            icon: "key",
          }),
        );
        return;
      }
      if (rows.length === 0) {
        listHost.replaceChildren(
          emptyState({
            title: "没有匹配的变量",
            body: "换个关键词试试，或清空过滤条件。",
            icon: "search",
          }),
        );
        return;
      }

      const list = el("div", { class: "cm-env-list" });
      rows.forEach((item) => {
        const index = env.indexOf(item);
        const keyText = item.key === null || item.key === undefined ? "" : String(item.key);
        const valText = item.value === null || item.value === undefined ? "" : String(item.value);
        const sensitive = Boolean(item.sensitive) || isSensitiveEnvKey(keyText);
        const revealed = state.env.revealed.has(index);
        const masked = sensitive && !revealed;
        const row = el("div", { class: `cm-env-row${masked ? " is-sensitive" : ""}` });
        row.append(el("span", { class: "cm-env-key", title: keyText }, keyText));

        const valueEl = el(
          "span",
          {
            class: `cm-env-value${masked ? " is-masked" : ""}`,
            title: masked ? "敏感值已遮罩" : valText,
          },
          masked ? maskEnvValue(valText) : (valText === "" ? "（空值）" : valText),
        );
        row.append(valueEl);

        const actions = el("div", { class: "cm-row", style: { gap: "2px" } });
        if (sensitive) {
          actions.append(
            button("", {
              variant: "ghost",
              icon: masked ? "eye" : "eye-off",
              compact: true,
              className: "compact",
              title: masked ? "显示敏感值" : "隐藏敏感值",
              ariaLabel: masked ? "显示敏感值" : "隐藏敏感值",
              onClick: () => {
                if (state.env.revealed.has(index)) state.env.revealed.delete(index);
                else state.env.revealed.add(index);
                paint();
              },
            }),
          );
        }
        const copyBtn = copyButton(valText, "");
        copyBtn.classList.add("compact");
        copyBtn.title = "复制变量值";
        copyBtn.setAttribute("aria-label", "复制变量值");
        actions.append(copyBtn);
        row.append(actions);
        list.append(row);
      });
      listHost.replaceChildren(list);
    }

    paint();
    wrap.append(toolbar, listHost);
    return wrap;
  }

  /* ------------------------------------------------------------------------ */
  /* tab 4 — 资源监控                                                          */
  /* ------------------------------------------------------------------------ */

  async function pollStats() {
    if (state.destroyed || !state.stats.sampling || state.stats.loading) return;
    state.stats.loading = true;
    try {
      const snapshot = await api.getContainerStats(containerId);
      if (state.destroyed || !state.stats.sampling) return;
      applySnapshot(snapshot);
    } catch (error) {
      stopSampling({ remount: true });
      reportError("实时采样", error);
    } finally {
      state.stats.loading = false;
    }
  }

  async function fetchSnapshot(manual) {
    if (state.stats.loading) return;
    state.stats.loading = true;
    try {
      const snapshot = await api.getContainerStats(containerId);
      if (state.destroyed) return;
      applySnapshot(snapshot);
    } catch (error) {
      if (!state.destroyed) reportError("资源采样", error);
    } finally {
      state.stats.loading = false;
      if (manual && state.stats.refs) {
        // 手动刷新后确保趋势图与文本同步。
        updateStatsRefs();
      }
    }
  }

  function applySnapshot(snapshot) {
    if (!snapshot) return;
    const stats = state.stats;
    const cpu = Number.isFinite(Number(snapshot.cpuPercent)) ? Number(snapshot.cpuPercent) : 0;
    const mem = Number.isFinite(Number(snapshot.memPercent)) ? Number(snapshot.memPercent) : 0;
    if (!stats.seeded) {
      const history = Array.isArray(snapshot.history) ? snapshot.history : [];
      stats.cpuSeries = history.map((item) => Number(item.cpu) || 0).slice(-40);
      stats.memSeries = history.map((item) => Number(item.mem) || 0).slice(-40);
      stats.seeded = true;
    }
    stats.cpuSeries.push(cpu);
    stats.memSeries.push(mem);
    if (stats.cpuSeries.length > 40) stats.cpuSeries.splice(0, stats.cpuSeries.length - 40);
    if (stats.memSeries.length > 40) stats.memSeries.splice(0, stats.memSeries.length - 40);
    stats.snapshot = snapshot;
    updateStatsRefs();
  }

  function updateStatsRefs() {
    const stats = state.stats;
    const refs = stats.refs;
    const snapshot = stats.snapshot;
    if (!refs || !snapshot) return;
    refs.cpu.textContent = fmtPercent(snapshot.cpuPercent);
    refs.mem.textContent = `${fmtBytes(snapshot.memUsedBytes)} / ${fmtBytes(snapshot.memLimitBytes)} · ${fmtPercent(snapshot.memPercent)}`;
    refs.net.textContent = `RX ${fmtBytes(snapshot.netRxBytes)} · TX ${fmtBytes(snapshot.netTxBytes)}`;
    refs.block.textContent = `读 ${fmtBytes(snapshot.blockReadBytes)} · 写 ${fmtBytes(snapshot.blockWriteBytes)}`;
    refs.pids.textContent = snapshot.pids === null || snapshot.pids === undefined ? "—" : String(snapshot.pids);
    refs.ts.textContent = fmtDateTime(snapshot.ts || Date.now());
    if (refs.cpuChart && typeof refs.cpuChart.setValues === "function") refs.cpuChart.setValues(stats.cpuSeries);
    if (refs.memChart && typeof refs.memChart.setValues === "function") refs.memChart.setValues(stats.memSeries);
    if (refs.loadingNote) refs.loadingNote.hidden = true;
  }

  function stopSampling({ remount = false } = {}) {
    const stats = state.stats;
    if (stats.timer) {
      clearInterval(stats.timer);
      stats.timer = null;
    }
    stats.sampling = false;
    if (remount && !state.destroyed && panels.has("stats")) remountPanel("stats");
  }

  function startSampling() {
    const stats = state.stats;
    if (stats.sampling) return;
    stats.sampling = true;
    remountPanel("stats");
    fetchSnapshot(false);
    stats.timer = setInterval(() => {
      pollStats();
    }, 1500);
  }

  function toggleSampling() {
    if (state.stats.sampling) stopSampling({ remount: true });
    else startSampling();
  }

  function buildStats() {
    const stats = state.stats;
    const wrap = panelStack();

    const cpuSpan = el("span", { class: "cm-mono" }, "—");
    const memSpan = el("span", { class: "cm-mono" }, "—");
    const netSpan = el("span", { class: "cm-mono" }, "—");
    const blockSpan = el("span", { class: "cm-mono" }, "—");
    const pidsSpan = el("span", { class: "cm-mono" }, "—");
    const tsSpan = el("span", { class: "cm-mono cm-caption" }, "—");

    const liveBadge = badge(stats.sampling ? "实时采样中" : "按需快照", stats.sampling ? "success" : "neutral", {
      dot: true,
      pulse: stats.sampling,
    });
    const refreshBtn = button("刷新快照", {
      variant: "secondary",
      compact: true,
      icon: "refresh-cw",
      onClick: () => fetchSnapshot(true),
    });
    const toggleBtn = button(stats.sampling ? "停止采样" : "开始实时采样", {
      variant: stats.sampling ? "secondary" : "primary",
      compact: true,
      icon: stats.sampling ? "pause" : "activity",
      onClick: () => toggleSampling(),
    });

    wrap.append(
      el(
        "div",
        { class: "cm-row", style: { flexWrap: "wrap", rowGap: "6px", justifyContent: "space-between" } },
        el(
          "div",
          { class: "cm-row", style: { gap: "6px" } },
          liveBadge,
          helpTip("默认按需单次采样，开启实时采样后仅在当前面板可见时更新。", "资源监控"),
        ),
        el("div", { class: "cm-row", style: { gap: "6px" } }, refreshBtn, toggleBtn),
      ),
    );

    wrap.append(
      metaGrid(
        [
          { label: "CPU 使用率", value: cpuSpan },
          { label: "内存用量 / 上限", value: memSpan },
          { label: "网络收发", value: netSpan },
          { label: "块设备读写", value: blockSpan },
          { label: "PIDs", value: pidsSpan },
          { label: "最近采样", value: tsSpan },
        ],
        { compact: true },
      ),
    );

    const cpuChart = metricSparkline({
      values: stats.cpuSeries,
      max: 100,
      unit: "%",
      label: "CPU 使用率趋势",
      tone: "accent",
      height: 72,
    });
    const memChart = metricSparkline({
      values: stats.memSeries,
      max: 100,
      unit: "%",
      label: "内存使用率趋势",
      tone: "info",
      height: 72,
    });

    wrap.append(
      el(
        "div",
        {
          style: {
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
            gap: "10px",
            minWidth: "0",
          },
        },
        el("div", { class: "cm-card" }, cpuChart),
        el("div", { class: "cm-card" }, memChart),
      ),
    );

    const loadingNote = el("p", { class: "cm-caption", hidden: Boolean(stats.snapshot) }, "正在获取第一份采样…");

    stats.refs = {
      cpu: cpuSpan,
      mem: memSpan,
      net: netSpan,
      block: blockSpan,
      pids: pidsSpan,
      ts: tsSpan,
      cpuChart,
      memChart,
      loadingNote,
    };
    updateStatsRefs();

    if (!stats.snapshot && !state.destroyed) {
      wrap.append(loadingNote);
    }

    return wrap;
  }

  /* ------------------------------------------------------------------------ */
  /* tab 5 — 日志                                                              */
  /* ------------------------------------------------------------------------ */

  function currentLogLines() {
    const query = state.logs.query.trim().toLowerCase();
    if (!query) return state.logs.lines;
    return state.logs.lines.filter((line) => {
      const message = String(line.message || "").toLowerCase();
      const level = String(line.level || "").toLowerCase();
      const stream = String(line.stream || "").toLowerCase();
      return message.includes(query) || level.includes(query) || stream.includes(query);
    });
  }

  function buildLogLine(line, query) {
    const logs = state.logs;
    const row = el("div", { class: "cm-log-line" });
    if (line.stream === "stderr") row.dataset.stream = "stderr";
    if (logs.timestamps && line.ts) {
      row.append(el("span", { class: "cm-log-time" }, `${fmtClock(line.ts)} `));
    }
    if (line.level) {
      row.append(
        el(
          "span",
          { class: "cm-log-level", dataset: { level: String(line.level) } },
          String(line.level).toUpperCase().padEnd(6, " "),
        ),
      );
    }
    const message = el(
      "span",
      { class: "cm-log-message", style: line.stream === "stderr" ? { color: "var(--godesk-danger)" } : undefined },
    );
    message.append(highlightText(line.message, query));
    row.append(message);
    return row;
  }

  function updateLogMeta(shown) {
    const logs = state.logs;
    if (!logs.meta) return;
    if (typeof shown === "number") logs.shown = shown;
    if (logs.loading) {
      logs.meta.textContent = "正在读取日志…";
      return;
    }
    if (!logs.loaded) {
      logs.meta.textContent = "尚未加载日志";
      return;
    }
    logs.meta.textContent = `${logs.lines.length} 行已加载 · 显示 ${logs.shown || 0} 行${logs.follow ? " · 跟随中" : ""}`;
  }

  function renderLogLines(config = {}) {
    const view = state.logs.view;
    if (!view) return;
    const query = state.logs.query.trim().toLowerCase();
    const lines = currentLogLines();
    const frag = document.createDocumentFragment();
    for (const line of lines) frag.append(buildLogLine(line, query));
    view.replaceChildren(frag);
    if (lines.length === 0) {
      view.append(
        el(
          "div",
          { class: "cm-caption", style: { padding: "12px 0" } },
          state.logs.loaded ? "没有匹配当前过滤条件的日志行。" : "正在等待日志…",
        ),
      );
    }
    state.logs.shown = lines.length;
    if (config.stick !== false) view.scrollTop = view.scrollHeight;
    updateLogMeta(lines.length);
  }

  async function loadLogs({ force = false } = {}) {
    const logs = state.logs;
    if (logs.loading) return;
    if (logs.loaded && !force) return;
    logs.loading = true;
    updateLogMeta();
    try {
      const result = await api.getContainerLogs(containerId, { tail: logs.tail });
      if (state.destroyed) return;
      logs.lines = Array.isArray(result.lines) ? result.lines : [];
      logs.loaded = true;
      renderLogLines();
    } catch (error) {
      if (!state.destroyed) reportError("读取日志", error);
    } finally {
      logs.loading = false;
      updateLogMeta();
    }
  }

  function appendLogLine(line) {
    const logs = state.logs;
    if (!line) return;
    logs.lines.push(line);
    const cap = Math.max(logs.tail * 2, 600);
    if (logs.lines.length > cap) logs.lines.splice(0, logs.lines.length - cap);
    const view = logs.view;
    if (!view) return;
    const query = logs.query.trim().toLowerCase();
    if (query) {
      const haystack = `${line.message || ""} ${line.level || ""} ${line.stream || ""}`.toLowerCase();
      if (!haystack.includes(query)) return;
    }
    view.append(buildLogLine(line, query));
    view.scrollTop = view.scrollHeight;
    logs.shown = (logs.shown || 0) + 1;
    updateLogMeta(logs.shown);
  }

  function stopFollow() {
    const logs = state.logs;
    if (logs.stop) {
      try {
        logs.stop();
      } catch (error) {
        /* ignore */
      }
    }
    logs.stop = null;
    logs.follow = false;
  }

  function startFollow(swField) {
    const logs = state.logs;
    if (logs.follow) return;
    if (!canTerminal()) {
      toast("容器未运行，无法跟随日志；启动容器后再试。", "warning");
      if (swField && typeof swField.setValue === "function") swField.setValue(false);
      return;
    }
    try {
      const stop = api.streamContainerLogs(containerId, (line) => appendLogLine(line));
      logs.stop = typeof stop === "function" ? stop : null;
      logs.follow = true;
      updateLogMeta();
      toast("已开始跟随日志", "success");
    } catch (error) {
      logs.follow = false;
      if (swField && typeof swField.setValue === "function") swField.setValue(false);
      reportError("跟随日志", error);
    }
  }

  function logsAsText() {
    const lines = currentLogLines();
    return lines
      .map((line) => {
        const time = line.ts ? `[${fmtDateTime(line.ts)}] ` : "";
        const stream = line.stream ? `${line.stream} ` : "";
        const level = line.level ? `${String(line.level).toUpperCase()} ` : "";
        return `${time}${stream}${level}${line.message === undefined ? "" : line.message}`;
      })
      .join("\n");
  }

  async function copyLogs() {
    const text = logsAsText();
    if (!text) {
      toast("当前没有可复制的日志内容。", "info");
      return;
    }
    const ok = await writeClipboard(text);
    toast(ok ? "日志已复制到剪贴板" : "复制失败，请手动选择文本", ok ? "success" : "danger");
  }

  function downloadLogs() {
    const text = logsAsText();
    if (!text) {
      toast("当前没有可下载的日志内容。", "info");
      return;
    }
    try {
      const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = el("a", { href: url, download: `${c().name || "container"}.log` });
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      toast("日志文件已开始下载", "success");
    } catch (error) {
      toast("下载失败：浏览器不允许创建本地文件。", "danger");
    }
  }

  function buildLogs() {
    const logs = state.logs;
    const wrap = el("div", {
      style: {
        display: "flex",
        flexDirection: "column",
        flex: "1 1 auto",
        minHeight: "0",
        overflow: "hidden",
      },
    });

    const tailField = selectField({
      options: [
        { value: "100", label: "100 行" },
        { value: "500", label: "500 行" },
        { value: "2000", label: "2000 行" },
      ],
      value: String(logs.tail),
      ariaLabel: "日志行数",
      onChange: (value) => {
        const next = Number(value);
        logs.tail = Number.isFinite(next) && next > 0 ? next : 500;
        loadLogs({ force: true });
      },
    });
    tailField.style.flex = "0 0 auto";
    tailField.style.minWidth = "96px";

    const queryInput = el("input", {
      class: "cm-search-input",
      type: "search",
      placeholder: "过滤日志关键词…",
      value: logs.query,
      "aria-label": "过滤日志关键词",
      autocomplete: "off",
      spellcheck: "false",
    });
    queryInput.addEventListener("input", () => {
      if (logFilterTimer) clearTimeout(logFilterTimer);
      logFilterTimer = setTimeout(() => {
        logFilterTimer = null;
        if (state.destroyed) return;
        logs.query = String(queryInput.value || "").trim();
        renderLogLines({ stick: false });
      }, 160);
    });
    const searchBox = el("div", { class: "cm-search", role: "search" }, icon("search", 15), queryInput);

    const tsSwitch = switchField({
      label: "时间戳",
      checked: logs.timestamps,
      onChange: (checked) => {
        logs.timestamps = Boolean(checked);
        renderLogLines({ stick: false });
      },
    });
    const wrapSwitch = switchField({
      label: "自动换行",
      checked: logs.wrap,
      onChange: (checked) => {
        logs.wrap = Boolean(checked);
        if (logs.view) logs.view.dataset.wrap = logs.wrap ? "true" : "false";
      },
    });
    const followSwitch = switchField({
      label: "跟随日志",
      checked: logs.follow,
      disabled: !canTerminal(),
      onChange: (checked) => {
        if (checked) startFollow(followSwitch);
        else stopFollow();
      },
    });

    const copyBtn = button("复制", {
      variant: "ghost",
      compact: true,
      icon: "copy",
      onClick: () => copyLogs(),
    });
    const downloadBtn = button("下载", {
      variant: "ghost",
      compact: true,
      icon: "download",
      onClick: () => downloadLogs(),
    });

    const meta = el("p", { class: "cm-log-meta" });
    logs.meta = meta;

    const toolbar = el(
      "div",
      { class: "cm-log-toolbar" },
      tailField,
      searchBox,
      tsSwitch,
      wrapSwitch,
      followSwitch,
      helpTip("开启跟随日志后按流式追加，切换页面自动停止。", "跟随日志"),
      meta,
      el("span", { class: "cm-spacer" }),
      copyBtn,
      downloadBtn,
    );

    const view = el("div", {
      class: "cm-log-view",
      "data-wrap": logs.wrap ? "true" : "false",
      tabindex: "0",
      "aria-label": "容器日志输出",
    });
    logs.view = view;

    const viewWrap = el(
      "div",
      { style: { flex: "1 1 auto", minHeight: "0", padding: "10px 12px 12px", display: "flex" } },
      view,
    );

    wrap.append(toolbar, viewWrap);

    if (logs.loaded) renderLogLines({ stick: false });
    else updateLogMeta();

    return wrap;
  }

  /* ------------------------------------------------------------------------ */
  /* tab 6 — 终端                                                              */
  /* ------------------------------------------------------------------------ */

  function shellName() {
    return state.term.shell === "/bin/bash" ? "bash" : "sh";
  }

  function promptText() {
    const data = c();
    const user = (data.terminal && data.terminal.user) || "root";
    const symbol = state.term.shell === "/bin/bash" ? "$" : "#";
    return `${user}@${shortId(data.id, 6)}:${state.term.cwd}${symbol} `;
  }

  function schedulePaint() {
    if (paintHandle) return;
    const run = () => {
      paintHandle = 0;
      paintTerminal();
    };
    if (typeof requestAnimationFrame === "function") paintHandle = requestAnimationFrame(run);
    else paintHandle = setTimeout(run, 0);
  }

  function renderTermEntry(entry) {
    if (entry.kind === "cmd") {
      return el(
        "div",
        { class: "cm-terminal-line" },
        el("span", { class: "cm-terminal-prompt" }, entry.prompt || promptText()),
        el("span", null, entry.text),
      );
    }
    if (entry.kind === "exit") {
      return el(
        "div",
        { class: "cm-terminal-line" },
        el(
          "span",
          { class: "cm-terminal-exit", dataset: { exit: String(entry.exitCode === undefined ? "" : entry.exitCode) } },
          entry.text,
        ),
      );
    }
    if (entry.kind === "err") {
      return el("div", { class: "cm-terminal-line", style: { color: "var(--godesk-danger)" } }, entry.text);
    }
    if (entry.kind === "note") {
      return el("div", { class: "cm-terminal-line cm-caption" }, entry.text);
    }
    return el("div", { class: "cm-terminal-line" }, entry.text === "" ? " " : entry.text);
  }

  function paintTerminal() {
    const refs = state.term.refs;
    if (!refs || !refs.body) return;
    const body = refs.body;
    body.replaceChildren();

    if (!canTerminal()) {
      body.append(
        emptyState({
          title: "容器未运行，无法附着终端",
          icon: "power",
          action: button("启动容器", {
            variant: "primary",
            icon: "play",
            onClick: (event) => startFromTerminal(event.currentTarget),
          }),
        }),
      );
      return;
    }

    for (const entry of state.term.lines) body.append(renderTermEntry(entry));
    body.scrollTop = body.scrollHeight;
  }

  function updateTermChrome() {
    const refs = state.term.refs;
    if (!refs) return;
    const term = state.term;
    if (refs.status) {
      refs.status.textContent = term.busy
        ? "正在执行命令…"
        : term.connected
          ? `已连接 · ${term.shell}`
          : "未连接";
    }
    if (refs.prompt) refs.prompt.textContent = promptText();
    if (refs.input) {
      refs.input.disabled = !term.connected || term.busy;
      refs.input.placeholder = term.connected ? "输入命令，Enter 执行（↑ ↓ 浏览历史）" : "请先连接终端";
    }
    if (refs.connectBtn) refs.connectBtn.disabled = term.connected || !canTerminal();
    if (refs.disconnectBtn) refs.disconnectBtn.disabled = !term.connected;
    if (refs.runBtn) refs.runBtn.disabled = !term.connected || term.busy;
  }

  function appendEntries(entries, config = {}) {
    for (const entry of entries) {
      state.term.lines.push(entry);
    }
    if (state.term.lines.length > 500) state.term.lines.splice(0, state.term.lines.length - 500);
    if (config.paint === false) return;
    schedulePaint();
  }

  function focusTermInput() {
    const refs = state.term.refs;
    if (!refs || !refs.input) return;
    setTimeout(() => {
      if (state.destroyed || !state.term.refs || !state.term.refs.input) return;
      if (state.term.refs.input.disabled) return;
      try {
        state.term.refs.input.focus();
      } catch (error) {
        /* ignore */
      }
    }, 0);
  }

  async function runTerm(command) {
    const term = state.term;
    const value = String(command || "").trim();
    if (!value) return;
    if (!term.connected) {
      toast("请先连接终端。", "info");
      return;
    }
    if (term.busy) return;

    term.history.push(value);
    if (term.history.length > 200) term.history.splice(0, term.history.length - 200);
    term.cursor = term.history.length;
    appendEntries([{ kind: "cmd", text: value, prompt: promptText() }]);
    term.busy = true;
    updateTermChrome();

    try {
      const result = await api.execTerminalCommand(containerId, shellName(), value, term.cwd);
      if (state.destroyed) return;
      if (result && result.cleared) {
        term.lines = [];
      } else if (result && result.closed) {
        term.connected = false;
        appendEntries([{ kind: "note", text: "会话已退出（exit）。" }]);
      } else {
        if (result && result.cwd) term.cwd = result.cwd;
        const entries = [];
        const output = result && result.output !== undefined && result.output !== null ? String(result.output) : "";
        if (output) {
          for (const line of output.split(/\r?\n/)) entries.push({ kind: "out", text: line });
        }
        if (result && result.exitCode !== undefined) {
          entries.push({ kind: "exit", text: `退出码 ${result.exitCode}`, exitCode: result.exitCode });
        }
        appendEntries(entries);
      }
    } catch (error) {
      appendEntries([{ kind: "err", text: error && error.message ? error.message : "命令执行失败" }]);
    } finally {
      term.busy = false;
      updateTermChrome();
      schedulePaint();
      focusTermInput();
    }
  }

  async function connectTerminal(btn) {
    if (!canTerminal()) {
      toast("容器未运行，无法连接终端。", "warning");
      return;
    }
    const term = state.term;
    if (btn) buttonBusy(btn, true, "连接中…");
    try {
      const result = await api.execTerminalCommand(containerId, shellName(), "pwd", term.cwd);
      if (state.destroyed) return;
      term.connected = true;
      if (result && result.cwd) term.cwd = result.cwd;
      const entries = [{ kind: "note", text: `已连接到 ${c().name}（${term.shell}）` }];
      if (result && result.output) entries.push({ kind: "out", text: String(result.output) });
      appendEntries(entries, { paint: false });
    } catch (error) {
      term.connected = false;
      reportError("连接终端", error);
    } finally {
      if (btn) buttonBusy(btn, false);
      if (!state.destroyed) {
        remountPanel("terminal");
        if (term.connected) focusTermInput();
      }
    }
  }

  function disconnectTerminal() {
    state.term.connected = false;
    appendEntries([{ kind: "note", text: "已断开终端会话。" }], { paint: false });
    if (!state.destroyed) remountPanel("terminal");
  }

  function buildTerminal() {
    const data = c();
    const term = state.term;
    const running = canTerminal();

    const wrap = el("div", {
      style: {
        display: "flex",
        flexDirection: "column",
        flex: "1 1 auto",
        minHeight: "0",
        gap: "8px",
        padding: "10px 12px",
        overflow: "hidden",
      },
    });

    const shellField = selectField({
      options: [
        { value: "/bin/sh", label: "/bin/sh" },
        { value: "/bin/bash", label: "/bin/bash" },
      ],
      value: term.shell,
      ariaLabel: "终端 Shell",
      onChange: (value) => {
        term.shell = value === "/bin/bash" ? "/bin/bash" : "/bin/sh";
        if (term.connected) {
          appendEntries([{ kind: "note", text: `Shell 已切换为 ${term.shell}，下一条命令生效。` }]);
        }
        updateTermChrome();
      },
    });
    shellField.style.flex = "0 0 auto";
    shellField.style.minWidth = "128px";

    const connectBtn = button("连接", {
      variant: "primary",
      compact: true,
      icon: "plug",
      disabled: term.connected || !running,
      onClick: (event) => connectTerminal(event.currentTarget),
    });
    const disconnectBtn = button("断开", {
      variant: "secondary",
      compact: true,
      icon: "unlink",
      disabled: !term.connected,
      onClick: () => disconnectTerminal(),
    });
    const clearBtn = button("清屏", {
      variant: "ghost",
      compact: true,
      icon: "eraser",
      disabled: !running,
      onClick: () => {
        term.lines = [];
        paintTerminal();
      },
    });

    const status = el("span", { class: "cm-caption" }, term.connected ? `已连接 · ${term.shell}` : "未连接");

    const toolbar = el(
      "div",
      { class: "cm-row", style: { flexWrap: "wrap", rowGap: "6px", gap: "6px" } },
      shellField,
      connectBtn,
      disconnectBtn,
      clearBtn,
      helpTip("命令式终端：每次回车在容器内执行单条命令并保留工作目录；非交互式 PTY，不支持 vim/top 等全屏交互程序。", "终端命令"),
    );

    const quickHost = el("div", { class: "cm-row", style: { gap: "4px", flexWrap: "wrap" } });
    for (const command of ["ls -la", "ps aux", "env", "df -h", "uname -a"]) {
      const chipBtn = el(
        "button",
        {
          class: "cm-chip",
          type: "button",
          title: `执行 ${command}`,
          disabled: !running,
          style: { cursor: running ? "pointer" : "default" },
        },
        el("span", { class: "cm-chip-text cm-mono" }, command),
      );
      chipBtn.addEventListener("click", () => {
        if (!term.connected) {
          toast("请先连接终端，再执行快捷命令。", "info");
          return;
        }
        runTerm(command);
      });
      quickHost.append(chipBtn);
    }

    const terminalEl = el("div", { class: "cm-terminal" });
    const body = el("div", {
      class: "cm-terminal-body",
      tabindex: "0",
      "aria-label": "终端输出",
    });
    const promptEl = el("span", { class: "cm-terminal-prompt" }, promptText());
    const inputEl = el("input", {
      type: "text",
      placeholder: term.connected ? "输入命令，Enter 执行（↑ ↓ 浏览历史）" : "请先连接终端",
      "aria-label": "终端命令输入",
      autocomplete: "off",
      spellcheck: "false",
      disabled: !term.connected,
    });

    const runBtn = button("", {
      variant: "ghost",
      compact: true,
      className: "compact",
      icon: "arrow-right",
      disabled: !term.connected || term.busy,
      title: "执行命令",
      ariaLabel: "执行命令",
      onClick: () => {
        const value = inputEl.value;
        inputEl.value = "";
        runTerm(value);
      },
    });

    const inputRow = el(
      "div",
      { class: "cm-terminal-input" },
      promptEl,
      inputEl,
      runBtn,
    );

    terminalEl.append(
      el(
        "div",
        { class: "cm-terminal-header" },
        el("span", { class: "cm-terminal-title" }, `${(data.terminal && data.terminal.user) || "root"}@${data.name}`),
        el("span", { class: "cm-spacer" }),
        status,
      ),
      body,
      inputRow,
    );

    body.addEventListener("click", (event) => {
      const target = event.target;
      if (target && typeof target.closest === "function" && target.closest("button, a, input")) return;
      focusTermInput();
    });

    inputEl.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        const value = inputEl.value;
        inputEl.value = "";
        runTerm(value);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        if (term.history.length === 0) return;
        term.cursor = Math.max(0, (term.cursor < 0 ? term.history.length : term.cursor) - 1);
        inputEl.value = term.history[term.cursor] || "";
        try {
          inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length);
        } catch (error) {
          /* ignore */
        }
        return;
      }
      if (event.key === "ArrowDown") {
        event.preventDefault();
        if (term.history.length === 0) return;
        term.cursor = Math.min(term.history.length, term.cursor + 1);
        inputEl.value = term.cursor >= term.history.length ? "" : (term.history[term.cursor] || "");
        return;
      }
      if (event.key === "l" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        term.lines = [];
        paintTerminal();
      }
    });

    term.refs = {
      body,
      input: inputEl,
      prompt: promptEl,
      status,
      connectBtn,
      disconnectBtn,
      runBtn,
    };

    wrap.append(toolbar, quickHost, terminalEl);
    paintTerminal();
    updateTermChrome();
    return wrap;
  }

  /* ------------------------------------------------------------------------ */
  /* panels / tabs                                                            */
  /* ------------------------------------------------------------------------ */

  const builders = {
    info: buildInfo,
    ports: buildPorts,
    env: buildEnv,
    stats: buildStats,
    logs: buildLogs,
    terminal: buildTerminal,
  };

  function buildPanels() {
    const map = new Map();
    for (const item of TAB_ITEMS) {
      const node = builders[item.id]();
      node.hidden = item.id !== state.activeTab;
      map.set(item.id, node);
    }
    return map;
  }

  function remountPanel(id) {
    if (!state.container || !panels.has(id) || !builders[id]) return;
    const previous = panels.get(id);
    const next = builders[id]();
    next.hidden = previous.hidden;
    if (previous.parentNode) previous.parentNode.replaceChild(next, previous);
    panels.set(id, next);
    if (!next.hidden) {
      if (id === "stats" && !state.stats.snapshot) fetchSnapshot(false);
      if (id === "logs" && !state.logs.loaded) loadLogs();
    }
  }

  function ensureTabData() {
    if (state.activeTab === "stats" && !state.stats.snapshot && !state.stats.loading) {
      fetchSnapshot(false);
    }
    if (state.activeTab === "logs" && !state.logs.loaded && !state.logs.loading) {
      loadLogs();
    }
  }

  function setTab(id, config = {}) {
    if (!TAB_ITEMS.some((item) => item.id === id)) return;
    if (state.activeTab === id) return;
    const leaving = state.activeTab;

    if (leaving === "stats" && state.stats.sampling) stopSampling({ remount: false });
    if (leaving === "logs" && state.logs.follow) stopFollow();

    state.activeTab = id;
    tabSync = true;
    if (tabsEl && typeof tabsEl.select === "function") tabsEl.select(id);
    tabSync = false;

    panels.forEach((node, key) => {
      node.hidden = key !== id;
    });

    if ((id === "stats" || id === "logs") && panels.has(id)) remountPanel(id);
    ensureTabData();

    if (!config.silent && typeof opts.onTabChange === "function") {
      try {
        opts.onTabChange(id);
      } catch (error) {
        /* ignore */
      }
    }
  }

  function render() {
    if (!state.container) return;
    const header = buildHeader();
    tabsEl = tabs({
      items: TAB_ITEMS.map((item) => ({ id: item.id, label: item.label, icon: item.icon })),
      value: state.activeTab,
      label: "容器详情标签页",
      compact: true,
      onChange: (id) => {
        if (tabSync) return;
        setTab(id);
      },
    });
    tabsEl.style.flex = "none";

    const bodyHost = el("div", {
      style: {
        display: "flex",
        flexDirection: "column",
        flex: "1 1 auto",
        minHeight: "0",
        overflow: "hidden",
        background: "var(--godesk-surface)",
      },
    });
    panels = buildPanels();
    for (const item of TAB_ITEMS) {
      const node = panels.get(item.id);
      if (node) bodyHost.append(node);
    }

    host.replaceChildren(header, tabsEl, bodyHost);
    ensureTabData();
  }

  function renderLoading() {
    host.replaceChildren(
      el(
        "div",
        { style: { display: "flex", flex: "1 1 auto", alignItems: "center", justifyContent: "center", padding: "32px" } },
        loadingBlock("正在读取容器详情…"),
      ),
    );
  }

  function renderError(error) {
    const code = error && error.code ? String(error.code) : "";
    const notFound = code === "NOT_FOUND";
    host.replaceChildren(
      el(
        "div",
        { style: { display: "flex", flex: "1 1 auto", alignItems: "center", justifyContent: "center", padding: "24px", overflow: "auto" } },
        stateView({
          kind: "error",
          title: notFound ? "容器不存在" : "无法读取容器详情",
          message: notFound
            ? "该容器可能已被删除或重命名。返回列表并刷新后重新打开即可。"
            : (error && error.message) || "容器详情读取失败。",
          details: error && error.details,
          command: error && error.command,
          primaryAction: {
            label: "重新加载",
            variant: "primary",
            icon: "refresh-cw",
            onClick: () => load(),
          },
          secondaryAction: typeof opts.onClose === "function"
            ? { label: "返回容器列表", variant: "secondary", icon: "arrow-left", onClick: () => opts.onClose() }
            : null,
        }),
      ),
    );
  }

  function syncFromContainer() {
    const data = c();
    const term = state.term;
    if (term.lines.length === 0) {
      term.cwd = (data.terminal && data.terminal.cwd) || "/";
    }
    if (data.terminal && data.terminal.shell === "bash" && (opts.initialTab !== "terminal" || !term.connected)) {
      if (!term.connected) term.shell = "/bin/bash";
    }
  }

  async function load(config = {}) {
    const token = (loadSeq += 1);
    if (!state.container && !config.silent) renderLoading();
    try {
      const detail = await api.getContainer(containerId);
      if (state.destroyed || token !== loadSeq) return;
      state.container = detail;
      if (!TERMINAL_STATES.includes(detail.state)) {
        if (state.logs.follow) stopFollow();
        if (state.term.connected) {
          state.term.connected = false;
          state.term.lines.push({ kind: "note", text: "容器已停止，终端会话已断开。" });
        }
        if (state.stats.sampling) stopSampling({ remount: false });
      }
      syncFromContainer();
      render();
    } catch (error) {
      if (state.destroyed || token !== loadSeq) return;
      renderError(error);
    }
  }

  function destroy() {
    if (state.destroyed) return;
    state.destroyed = true;
    loadSeq += 1;
    stopSampling({ remount: false });
    stopFollow();
    if (logFilterTimer) {
      clearTimeout(logFilterTimer);
      logFilterTimer = null;
    }
    if (paintHandle) {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(paintHandle);
      else clearTimeout(paintHandle);
      paintHandle = 0;
    }
    panels.clear();
    state.stats.refs = null;
    state.logs.view = null;
    state.logs.meta = null;
    state.term.refs = null;
  }

  function selectTab(id) {
    if (!TAB_ITEMS.some((item) => item.id === id)) return;
    if (!state.container) {
      state.activeTab = id;
      return;
    }
    setTab(id);
  }

  load();

  return {
    destroy,
    selectTab,
    reload: () => load({ silent: true }),
    getActiveTab: () => state.activeTab,
  };
}
