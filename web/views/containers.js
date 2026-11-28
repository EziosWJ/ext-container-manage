/**
 * web/views/containers.js — 容器列表主从工作台
 *
 * 视图契约（contract.md §6）：export async function mount(root, ctx, route)
 * 返回 { destroy, focusSearch }。
 *
 * 交互要点：
 *  - ≥960px 并排列表 + 非模态详情；<960px 详情作为顺序子视图（带返回）。
 *  - 行选择不重渲染列表，只切换选中底色，因此滚动位置不丢。
 *  - 路由写入使用 history.replaceState：URL 保持可深链，但不会触发宿主
 *    的 hashchange 重挂载，避免每次选行都整页闪一下。
 */

import api from "../api.js";
import {
  fmtBytes,
  fmtDateTime,
  fmtPercent,
  fmtRelative,
  shortId,
  statusLabel,
  statusTone,
} from "../format.js";
import {
  actionMenu,
  badge,
  button,
  buttonBusy,
  chips,
  compactTable,
  confirmDialog,
  emptyState,
  el,
  errorToStateView,
  feedback,
  filterToolbar,
  inputField,
  loadingBlock,
  openDialog,
  section,
  selectField,
  splitWorkspace,
  stateView,
  switchField,
  toast,
  uid,
} from "../components.js";
import { mountContainerDetail } from "./container-detail.js";

const TAB_IDS = ["info", "ports", "env", "stats", "logs", "terminal"];
const RUNNING_STATES = ["running", "paused", "restarting"];
const STOPPED_STATES = ["exited", "created", "dead"];

/* -------------------------------------------------------------------------- */
/* helpers                                                                    */
/* -------------------------------------------------------------------------- */

function writeHash(hash) {
  try {
    if (typeof window === "undefined") return;
    if (window.location.hash === hash) return;
    window.history.replaceState(null, "", hash);
  } catch (error) {
    /* 宿主若禁止 replaceState，保持当前地址即可。 */
  }
}

function parseRoute(route) {
  const out = { id: null, tab: null, query: Object.create(null) };
  let hash = "";
  if (typeof route === "string") {
    hash = route;
  } else if (route && typeof route === "object") {
    hash = route.hash || route.path || route.pathname || "";
    if (!hash && Array.isArray(route.segments)) hash = `#/${route.segments.join("/")}`;
  }
  if (!hash && typeof window !== "undefined") hash = window.location.hash || "";

  let path = String(hash).replace(/^#/, "");
  const qIndex = path.indexOf("?");
  let queryString = "";
  if (qIndex >= 0) {
    queryString = path.slice(qIndex + 1);
    path = path.slice(0, qIndex);
  }
  const segments = path.split("/").filter(Boolean);
  if (segments[0] === "containers") {
    if (segments[1]) out.id = decodeURIComponent(segments[1]);
    if (segments[2]) out.tab = segments[2];
  }

  if (route && typeof route === "object" && route.params) {
    const params = route.params;
    if (params.id) out.id = String(params.id);
    else if (params.containerId) out.id = String(params.containerId);
    if (params.tab) out.tab = String(params.tab);
  }

  let search = null;
  try {
    search = new URLSearchParams(queryString);
  } catch (error) {
    search = null;
  }
  if (search) {
    for (const [key, value] of search.entries()) out.query[key] = value;
  }
  const rq = route && typeof route === "object" ? route.query : null;
  if (rq) {
    if (typeof rq === "string") {
      try {
        const s = new URLSearchParams(rq.replace(/^\?/, ""));
        for (const [key, value] of s.entries()) out.query[key] = value;
      } catch (error) {
        /* ignore */
      }
    } else if (typeof rq.forEach === "function") {
      rq.forEach((value, key) => {
        out.query[key] = String(value);
      });
    } else {
      for (const [key, value] of Object.entries(rq)) {
        if (value !== undefined && value !== null) out.query[key] = String(value);
      }
    }
  }

  if (!TAB_IDS.includes(out.tab)) out.tab = null;
  return out;
}

function normalizeStatusFilter(value) {
  const raw = String(value || "").toLowerCase();
  if (raw === "running" || raw === "active") return "running";
  if (raw === "stopped" || raw === "exited") return "stopped";
  if (raw === "unhealthy" || raw === "error") return "unhealthy";
  return "all";
}

function healthLabel(health) {
  if (health === "healthy") return "健康";
  if (health === "unhealthy") return "异常";
  if (health === "starting") return "检查中";
  return String(health || "");
}

function healthTone(health) {
  if (health === "healthy") return "success";
  if (health === "unhealthy") return "danger";
  if (health === "starting") return "warning";
  return "neutral";
}

function uniqueStrings(values) {
  return Array.from(new Set(values.map((value) => String(value)).filter(Boolean)));
}

function centerBlock(node) {
  return el(
    "div",
    {
      style: {
        display: "flex",
        flex: "1 1 auto",
        minHeight: "0",
        padding: "24px",
        alignItems: "center",
        justifyContent: "center",
        overflow: "auto",
      },
    },
    node,
  );
}

/* -------------------------------------------------------------------------- */
/* mount                                                                      */
/* -------------------------------------------------------------------------- */

export async function mount(root, ctx, route) {
  const parsed = parseRoute(route);
  const options = ctx && typeof ctx === "object" ? ctx : {};

  const state = {
    items: [],
    loading: true,
    error: null,
    q: "",
    status: normalizeStatusFilter(parsed.query.status),
    source: "all",
    sortBy: "name",
    sortDir: "asc",
    selectedId: null,
    selectedKeys: new Set(),
    activeTab: parsed.tab || "info",
    expanded: false,
    detail: null,
    engineKind: "",
    podAvailable: false,
    prefillImage: parsed.query.image || "",
    listWidth: 0,
    columnProfile: "",
  };

  let destroyed = false;
  let createHandle = null;
  let loadToken = 0;
  let searchTimer = null;
  let filtersSignature = "";

  // DOM hosts
  let toolbarEl = null;
  let searchInput = null;
  let chipsGroup = null;
  let filtersHost = null;
  let refreshBtn = null;
  let createBtn = null;
  let moreMenu = null;
  let batchEl = null;
  let tableHost = null;
  let detailHost = null;
  let split = null;
  let tableObserver = null;

  const engine = options.engineContext && options.engineContext.engine
    ? options.engineContext.engine
    : null;
  state.engineKind = engine && engine.kind ? engine.kind : "";
  state.podAvailable = Boolean(
    options.engineContext
    && ((options.engineContext.capabilities && options.engineContext.capabilities.pods)
      || (options.engineContext.engine && options.engineContext.engine.capabilities
        && options.engineContext.engine.capabilities.pods)),
  );

  /* ----------------------------- filtering ------------------------------- */

  function isRunningState(value) {
    return RUNNING_STATES.includes(value);
  }

  function matchesStatus(row) {
    if (state.status === "all") return true;
    if (state.status === "running") return isRunningState(row.state);
    if (state.status === "stopped") return STOPPED_STATES.includes(row.state);
    if (state.status === "unhealthy") {
      return row.displayState === "unhealthy" || row.state === "dead";
    }
    if (state.status === "pod") return Boolean(row.pod);
    return true;
  }

  function matchesSource(row) {
    if (state.source === "all") return true;
    if (state.source === "solo") return !row.composeProject && !row.pod;
    if (state.source.startsWith("compose:")) {
      return row.composeProject === state.source.slice("compose:".length);
    }
    if (state.source.startsWith("pod:")) {
      return row.pod === state.source.slice("pod:".length);
    }
    return true;
  }

  function matchesQuery(row) {
    if (!state.q) return true;
    const haystack = [
      row.name,
      row.id,
      row.shortId,
      row.image,
      row.portText,
      row.composeProject,
      row.composeService,
      row.pod,
      Array.isArray(row.networks) ? row.networks.join(" ") : "",
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return haystack.includes(state.q);
  }

  function statusRank(row) {
    if (row.displayState === "unhealthy") return 0;
    if (row.state === "restarting") return 1;
    if (row.state === "running") return 2;
    if (row.state === "paused") return 3;
    if (row.state === "created") return 4;
    if (row.state === "exited") return 5;
    if (row.state === "dead") return 6;
    return 7;
  }

  function compareRows(a, b) {
    let diff = 0;
    switch (state.sortBy) {
      case "state":
        diff = statusRank(a) - statusRank(b);
        break;
      case "cpu":
        diff = Number(a.cpuPercent || 0) - Number(b.cpuPercent || 0);
        break;
      case "mem":
        diff = Number(a.memUsedBytes || 0) - Number(b.memUsedBytes || 0);
        break;
      case "created":
        diff = new Date(a.created).getTime() - new Date(b.created).getTime();
        break;
      case "name":
      default:
        diff = String(a.name).localeCompare(String(b.name), "zh-Hans-CN", { numeric: true });
        break;
    }
    if (diff === 0) diff = String(a.name).localeCompare(String(b.name), "zh-Hans-CN");
    return state.sortDir === "desc" ? -diff : diff;
  }

  function visibleRows() {
    return state.items.filter((row) => matchesStatus(row) && matchesSource(row) && matchesQuery(row)).sort(compareRows);
  }

  function counts() {
    const result = { all: state.items.length, running: 0, stopped: 0, unhealthy: 0, pod: 0 };
    for (const row of state.items) {
      if (isRunningState(row.state)) result.running += 1;
      if (STOPPED_STATES.includes(row.state)) result.stopped += 1;
      if (row.displayState === "unhealthy" || row.state === "dead") result.unhealthy += 1;
      if (row.pod) result.pod += 1;
    }
    return result;
  }

  function hashForList() {
    const params = new URLSearchParams();
    if (state.status !== "all") params.set("status", state.status);
    const qs = params.toString();
    return `#/containers${qs ? `?${qs}` : ""}`;
  }

  /* ------------------------------- shell --------------------------------- */

  function buildShell() {
    root.replaceChildren();
    root.style.display = "flex";
    root.style.flexDirection = "column";
    root.style.flex = "1 1 auto";
    root.style.height = "100%";
    root.style.minHeight = "0";
    root.style.overflow = "hidden";

    chipsGroup = el("div", { class: "cm-filter-chips", role: "group", "aria-label": "按状态筛选容器" });
    filtersHost = el("div", { style: { display: "flex", minWidth: "0" } });

    refreshBtn = button("", {
      variant: "ghost",
      icon: "refresh-cw",
      compact: true,
      title: "刷新容器列表",
      ariaLabel: "刷新容器列表",
      onClick: () => refresh(),
    });
    createBtn = button("创建容器", {
      variant: "primary",
      icon: "plus",
      onClick: () => openCreateDialog(),
    });
    moreMenu = actionMenu({
      ariaLabel: "更多容器操作",
      items: [
        { label: "刷新列表", icon: "refresh-cw", onSelect: () => refresh() },
        { label: "清除筛选条件", icon: "filter", onSelect: () => clearFilters() },
        { divider: true },
        { label: "按名称排序", onSelect: () => applySort("name") },
        { label: "按状态排序", onSelect: () => applySort("state") },
        { label: "按 CPU 排序", onSelect: () => applySort("cpu") },
        { label: "按内存排序", onSelect: () => applySort("mem") },
        { label: "按创建时间排序", onSelect: () => applySort("created") },
        { divider: true },
        { label: "清理已停止容器", icon: "eraser", danger: true, onSelect: () => openPruneDialog() },
      ],
    });

    toolbarEl = filterToolbar({
      search: {
        placeholder: "搜索名称 / ID / 镜像 / 端口 / Compose 项目…",
        label: "搜索容器",
        clearable: true,
        onInput: (value) => {
          state.q = String(value || "").trim().toLowerCase();
          scheduleSearchRender();
        },
        onClear: () => {
          state.q = "";
          scheduleSearchRender();
        },
      },
      chips: chipsGroup,
      filters: filtersHost,
      actions: [refreshBtn, createBtn, moreMenu],
    });
    toolbarEl.style.flexWrap = "wrap";
    toolbarEl.style.rowGap = "6px";
    searchInput = toolbarEl.querySelector(".cm-search-input");

    batchEl = el("div", { class: "cm-batch-bar", hidden: true });

    tableHost = el("div", {
      style: {
        display: "flex",
        flexDirection: "column",
        flex: "1 1 auto",
        minHeight: "0",
        overflow: "hidden",
      },
    });

    detailHost = el("div", {
      style: {
        display: "flex",
        flexDirection: "column",
        flex: "1 1 auto",
        minHeight: "0",
        overflow: "hidden",
      },
    });

    split = splitWorkspace({
      listPane: [toolbarEl, batchEl, tableHost],
      detailPane: detailHost,
      detailOpen: false,
      detailTitle: "",
      onCloseDetail: () => closeDetail({ fromSplit: true }),
    });
    root.append(split.root);

    // 列表窗格宽度决定可见列：详情展开后列表通常只剩 500–800px，
    // 若强行铺满 8 列会把名称挤成一两个字符并让操作列滚出可视区。
    if (typeof ResizeObserver !== "undefined" && tableHost) {
      tableObserver = new ResizeObserver((entries) => {
        if (destroyed) return;
        const width = Math.round(entries[0] && entries[0].contentRect ? entries[0].contentRect.width : 0);
        updateListWidth(width);
      });
      tableObserver.observe(tableHost);
    }
  }

  function updateListWidth(width) {
    const nextWidth = Math.max(0, Number(width) || 0);
    if (!nextWidth) return;
    state.listWidth = nextWidth;
    const profile = columnProfile(nextWidth);
    if (profile === state.columnProfile) return;
    state.columnProfile = profile;
    if (tableHost && !state.loading && !state.error && state.items.length) renderBody();
  }

  function scheduleSearchRender() {
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      searchTimer = null;
      if (destroyed) return;
      renderChips();
      renderBody();
    }, 140);
  }

  /* ------------------------------ toolbar -------------------------------- */

  function buildChip(id, label, count) {
    const chipBtn = el(
      "button",
      {
        class: "cm-filter-chip",
        type: "button",
        "aria-pressed": state.status === id ? "true" : "false",
      },
      el("span", { class: "cm-chip-text" }, label),
      el("span", { class: "cm-filter-count" }, String(count)),
    );
    chipBtn.addEventListener("click", () => {
      state.status = id;
      renderChips();
      renderBody();
    });
    return chipBtn;
  }

  function renderChips() {
    if (!chipsGroup) return;
    const c = counts();
    const list = [
      buildChip("all", "全部", c.all),
      buildChip("running", "运行中", c.running),
      buildChip("stopped", "已停止", c.stopped),
      buildChip("unhealthy", "异常", c.unhealthy),
    ];
    if (state.podAvailable && c.pod > 0) list.push(buildChip("pod", "Pods", c.pod));
    chipsGroup.replaceChildren(...list);
  }

  function sourceOptions() {
    const options = [{ value: "all", label: `全部来源 (${state.items.length})` }];
    let solo = 0;
    const projects = new Map();
    const pods = new Map();
    for (const row of state.items) {
      if (row.composeProject) projects.set(row.composeProject, (projects.get(row.composeProject) || 0) + 1);
      if (row.pod) pods.set(row.pod, (pods.get(row.pod) || 0) + 1);
      if (!row.composeProject && !row.pod) solo += 1;
    }
    options.push({ value: "solo", label: `独立容器 (${solo})` });
    for (const [name, count] of projects) {
      options.push({ value: `compose:${name}`, label: `Compose · ${name} (${count})` });
    }
    for (const [name, count] of pods) {
      options.push({ value: `pod:${name}`, label: `Pod · ${name} (${count})` });
    }
    return options;
  }

  function renderFilters() {
    if (!filtersHost) return;
    const options = sourceOptions();
    if (!options.some((option) => option.value === state.source)) state.source = "all";
    const signature = options.map((option) => `${option.value}:${option.label}`).join("|");
    if (signature === filtersSignature && filtersHost.childElementCount > 0) return;
    filtersSignature = signature;
    const field = selectField({
      options,
      value: state.source,
      ariaLabel: "按来源筛选容器",
      onChange: (value) => {
        state.source = value;
        renderBody();
      },
    });
    field.style.flex = "0 1 200px";
    field.style.minWidth = "150px";
    filtersHost.replaceChildren(field);
  }

  function renderBatch() {
    if (!batchEl) return;
    const keys = Array.from(state.selectedKeys);
    batchEl.hidden = keys.length === 0;
    if (keys.length === 0) {
      batchEl.replaceChildren();
      return;
    }
    const runBtn = button("启动", {
      variant: "secondary",
      icon: "play",
      compact: true,
      onClick: (event) => batchAction("start", event.currentTarget),
    });
    const stopBtn = button("停止", {
      variant: "secondary",
      icon: "square",
      compact: true,
      onClick: (event) => batchAction("stop", event.currentTarget),
    });
    const restartBtn = button("重启", {
      variant: "secondary",
      icon: "rotate-cw",
      compact: true,
      onClick: (event) => batchAction("restart", event.currentTarget),
    });
    const removeBtn = button("删除", {
      variant: "danger-ghost",
      icon: "trash",
      compact: true,
      onClick: (event) => batchAction("remove", event.currentTarget),
    });
    const clearBtn = button("", {
      variant: "ghost",
      icon: "x",
      compact: true,
      title: "取消选择",
      ariaLabel: "取消选择",
      onClick: () => {
        state.selectedKeys = new Set();
        renderBatch();
        renderBody();
      },
    });
    batchEl.replaceChildren(
      el("span", { class: "cm-batch-count" }, `已选 ${keys.length} 个容器`),
      el("span", { class: "cm-spacer" }),
      runBtn,
      stopBtn,
      restartBtn,
      removeBtn,
      clearBtn,
    );
  }

  /* -------------------------------- table -------------------------------- */

  function rowIconButton(iconName, title, onClick) {
    return button("", {
      variant: "ghost",
      icon: iconName,
      compact: true,
      title,
      ariaLabel: title,
      onClick,
    });
  }

  function rowActionMenu(row) {
    const running = isRunningState(row.state);
    const items = [
      {
        label: "打开终端",
        icon: "terminal",
        disabled: !["running", "paused"].includes(row.state),
        onSelect: () => openDetail(row.id, { tab: "terminal" }),
      },
      {
        label: row.state === "paused" ? "恢复运行" : "暂停容器",
        icon: row.state === "paused" ? "play" : "pause",
        disabled: !["running", "paused"].includes(row.state),
        onSelect: (item, event) => {
          runAction(row, row.state === "paused" ? "unpause" : "pause", row.state === "paused" ? "恢复" : "暂停");
        },
      },
      { label: "查看详情", icon: "panel-right", onSelect: () => openDetail(row.id, { tab: state.activeTab }) },
      { divider: true },
      {
        label: running ? "强制删除" : "删除容器",
        icon: "trash",
        danger: true,
        onSelect: () => requestRemove(row),
      },
    ];
    return actionMenu({ ariaLabel: `容器 ${row.name} 的更多操作`, items });
  }

  function renderActions(row) {
    const wrap = el("div", { class: "cm-row", style: { gap: "2px", justifyContent: "flex-end" } });
    if (isRunningState(row.state)) {
      wrap.append(
        rowIconButton("square", "停止容器", (event) => runAction(row, "stop", "停止", event.currentTarget)),
        rowIconButton("rotate-cw", "重启容器", (event) => runAction(row, "restart", "重启", event.currentTarget)),
      );
    } else {
      wrap.append(
        rowIconButton("play", "启动容器", (event) => runAction(row, "start", "启动", event.currentTarget)),
      );
    }
    wrap.append(rowIconButton("file-text", "查看日志", () => openDetail(row.id, { tab: "logs" })));
    wrap.append(rowActionMenu(row));
    return wrap;
  }

  const COLUMN_HIDDEN_BY_PROFILE = {
    full: [],
    "no-created": ["created"],
    "no-created-image": ["created", "image"],
    "no-created-image-cpu": ["created", "image", "cpu"],
    "no-created-image-cpu-mem": ["created", "image", "cpu", "mem"],
    compact: ["created", "image", "cpu", "mem"],
    narrow: ["created", "image", "cpu", "mem", "ports"],
  };

  function columnProfile(width) {
    const w = Number(width) || 1000;
    if (w >= 920) return "full";
    if (w >= 840) return "no-created";
    if (w >= 740) return "no-created-image";
    if (w >= 680) return "no-created-image-cpu";
    if (w >= 600) return "no-created-image-cpu-mem";
    if (w >= 520) return "compact";
    return "narrow";
  }

  function portChip(mapping) {
    const label = String(mapping)
      .replace(/^0\.0\.0\.0:/, "")
      .replace(/->/g, "→")
      .replace(/\/(tcp|udp)$/i, "");
    const chip = el(
      "button",
      {
        class: "cm-chip cm-chip-copy cm-mono",
        type: "button",
        title: `复制端口映射 ${mapping}`,
        "aria-label": `复制端口映射 ${mapping}`,
        style: {
          flex: "0 1 auto",
          maxWidth: "116px",
          minWidth: "0",
          overflow: "hidden",
        },
      },
      el(
        "span",
        {
          class: "cm-chip-text cm-truncate",
          style: { display: "block", maxWidth: "100%" },
        },
        label,
      ),
    );
    chip.addEventListener("click", (event) => {
      event.stopPropagation();
      copyToClipboard(mapping, "端口映射已复制");
    });
    return chip;
  }

  async function copyToClipboard(text, message) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const area = document.createElement("textarea");
        area.value = text;
        area.setAttribute("readonly", "");
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        document.execCommand("copy");
        area.remove();
      }
      toast(message || "已复制", "success");
    } catch (error) {
      toast("复制失败，请手动选择文本复制", "warning");
    }
  }

  function tableColumns() {
    const columns = [
      {
        key: "name",
        label: "容器名称",
        sortable: true,
        width: state.columnProfile === "narrow"
          ? (state.listWidth && state.listWidth < 430 ? "110px" : "150px")
          : "200px",
        render: (row) => {
          const tags = [];
          if (row.composeProject) {
            tags.push(el(
              "span",
              {
                class: "cm-chip",
                title: `Compose 项目：${row.composeProject}`,
                style: {
                  flex: "0 1 auto",
                  minWidth: "0",
                  maxWidth: "120px",
                  overflow: "hidden",
                },
              },
              el(
                "span",
                {
                  class: "cm-chip-text cm-truncate",
                  style: { display: "block", maxWidth: "100%" },
                },
                row.composeProject,
              ),
            ));
          }
          if (row.pod) {
            tags.push(el(
              "span",
              {
                class: "cm-chip",
                title: `Pod：${row.pod}`,
                style: {
                  flex: "0 1 auto",
                  minWidth: "0",
                  maxWidth: "120px",
                  overflow: "hidden",
                },
              },
              el(
                "span",
                {
                  class: "cm-chip-text cm-truncate",
                  style: { display: "block", maxWidth: "100%" },
                },
                row.pod,
              ),
            ));
          }
          return el(
            "div",
            { class: "cm-stack", style: { gap: "4px", paddingBlock: "3px", minWidth: "0" } },
            el("span", { class: "cm-cell-name cm-truncate", title: row.name, style: { display: "block" } }, row.name),
            el(
              "div",
              {
                class: "cm-cell-sub",
                style: { display: "flex", alignItems: "center", gap: "4px", minWidth: "0" },
              },
              el("span", { class: "cm-mono", title: row.id, style: { flex: "none" } }, String(row.shortId || shortId(row.id)).slice(0, 8)),
              tags.length ? el("span", { class: "cm-muted", "aria-hidden": "true", style: { flex: "none" } }, "·") : null,
              ...tags,
            ),
          );
        },
      },
      {
        key: "state",
        label: "状态",
        sortable: true,
        render: (row) => {
          const tone = row.displayState === "unhealthy" ? "danger" : statusTone(row.displayState || row.state);
          const primary = badge(statusLabel(row.displayState || row.state), tone, {
            dot: true,
            pulse: row.state === "running" && row.health !== "unhealthy",
            title: row.health ? `${row.status} · 健康：${healthLabel(row.health)}` : row.status,
          });
          const health = row.health && row.health !== "healthy" && row.displayState !== "unhealthy"
            ? el(
              "span",
              { class: "cm-hide-sm" },
              badge(healthLabel(row.health), healthTone(row.health), { mono: false, title: "健康检查状态" }),
            )
            : null;
          return el("div", { class: "cm-row", style: { gap: "4px" } }, primary, health);
        },
        titleOf: (row) => row.status || "",
      },
      {
        key: "image",
        label: "镜像",
        sortable: false,
        render: (row) => el(
          "span",
          {
            class: "cm-mono",
            title: row.image,
            style: {
              display: "block",
              maxWidth: "80px",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            },
          },
          row.image,
        ),
      },
      {
        key: "ports",
        label: "端口映射",
        sortable: false,
        width: "144px",
        hideBelow: "sm",
        render: (row) => {
          const list = String(row.portText || "").split(",").map((item) => item.trim()).filter(Boolean);
          if (!list.length) return el("span", { class: "cm-muted" }, "—");
          const wrap = el("div", { class: "cm-row", style: { gap: "4px", minWidth: "0", flexWrap: "nowrap" } });
          wrap.append(portChip(list[0]));
          if (list.length > 1) {
            wrap.append(
              el(
                "span",
                { class: "cm-chip cm-mono", title: list.join("\n"), style: { flex: "none" } },
                el("span", { class: "cm-chip-text" }, `+${list.length - 1}`),
              ),
            );
          }
          return wrap;
        },
        titleOf: (row) => row.portText || "",
      },
      {
        key: "cpu",
        label: "CPU",
        sortable: true,
        align: "right",
        mono: true,
        hideBelow: "md",
        width: "52px",
        render: (row) => fmtPercent(row.cpuPercent),
        titleOf: (row) => `${fmtPercent(row.cpuPercent, 2)} · ${row.state}`,
      },
      {
        key: "mem",
        label: "内存",
        sortable: true,
        align: "right",
        mono: true,
        hideBelow: "md",
        width: "68px",
        render: (row) => fmtBytes(row.memUsedBytes),
        titleOf: (row) => `${fmtPercent(row.memPercent)} / ${fmtBytes(row.memLimitBytes)}`,
      },
      {
        key: "created",
        label: "创建",
        sortable: true,
        hideBelow: "md",
        width: "56px",
        render: (row) => el("span", { title: fmtDateTime(row.created), style: { whiteSpace: "nowrap" } }, fmtRelative(row.created)),
        titleOf: (row) => fmtDateTime(row.created),
      },
      {
        key: "actions",
        label: "操作",
        sortable: false,
        align: "right",
        width: "124px",
        render: (row) => renderActions(row),
      },
    ];
    const hidden = COLUMN_HIDDEN_BY_PROFILE[state.columnProfile] || [];
    return columns.filter((column) => !hidden.includes(column.key));
  }

  function applySort(key) {
    if (state.sortBy === key) {
      state.sortDir = state.sortDir === "asc" ? "desc" : "asc";
    } else {
      state.sortBy = key;
      state.sortDir = key === "name" || key === "state" ? "asc" : "desc";
    }
    renderBody();
  }

  function highlightRows() {
    if (!tableHost) return;
    const wrap = tableHost.querySelector(".cm-table-wrap");
    if (!wrap) return;
    const rows = wrap.querySelectorAll("tbody tr[data-row-key]");
    rows.forEach((tr) => {
      const key = tr.dataset.rowKey;
      const on = key === state.selectedId || state.selectedKeys.has(key);
      tr.classList.toggle("is-selected", on);
      if (on) tr.dataset.selected = "true";
      else delete tr.dataset.selected;
      tr.setAttribute("aria-selected", on ? "true" : "false");
    });
  }

  function renderBody() {
    if (!tableHost) return;
    if (state.loading) {
      tableHost.replaceChildren(centerBlock(loadingBlock("正在加载容器列表…")));
      return;
    }
    if (state.error) {
      const err = state.error;
      tableHost.replaceChildren(
        centerBlock(
          errorToStateView(err, {
            onRetry: () => refresh(),
            onOpenSettings: options.navigate ? () => options.navigate("#/settings") : undefined,
          }),
        ),
      );
      return;
    }
    if (state.items.length === 0) {
      tableHost.replaceChildren(
        centerBlock(
          emptyState({
            title: "还没有任何容器",
            icon: "box",
            action: button("创建第一个容器", {
              variant: "primary",
              icon: "plus",
              onClick: () => openCreateDialog(),
            }),
          }),
        ),
      );
      return;
    }

    const rows = visibleRows();
    if (rows.length === 0) {
      tableHost.replaceChildren(
        centerBlock(
          stateView({
            kind: "filter_empty",
            title: "没有匹配的容器",
            primaryAction: {
              label: "清除筛选",
              variant: "secondary",
              icon: "filter",
              onClick: () => clearFilters(),
            },
          }),
        ),
      );
      return;
    }

    const wrap = compactTable({
      columns: tableColumns(),
      rows,
      rowKey: "id",
      selectable: true,
      selectedKey: state.selectedId,
      selectedKeys: state.selectedKeys,
      onSelectChange: (keys) => {
        state.selectedKeys = new Set(keys);
        renderBatch();
        highlightRows();
      },
      onRowClick: (row) => openDetail(row.id, { tab: state.activeTab }),
      sortBy: state.sortBy,
      sortDir: state.sortDir,
      onSort: (key, direction) => {
        state.sortBy = key;
        state.sortDir = direction;
        renderBody();
      },
      label: "容器列表",
    });

    const previousScroll = tableHost.querySelector(".cm-table-wrap");
    const scrollTop = previousScroll ? previousScroll.scrollTop : 0;
    tableHost.replaceChildren(wrap);
    wrap.scrollTop = scrollTop;
    highlightRows();
  }

  function clearFilters() {
    state.q = "";
    state.status = "all";
    state.source = "all";
    filtersSignature = "";
    if (searchInput) searchInput.value = "";
    renderChips();
    renderFilters();
    renderBody();
    focusSearch();
  }

  /* -------------------------------- refresh ------------------------------ */

  function updateStatusHint() {
    if (!options.setStatusHint) return;
    try {
      const c = counts();
      options.setStatusHint(`${c.all} 个容器 · ${c.running} 运行中 · ${c.unhealthy} 异常`);
    } catch (error) {
      /* ignore */
    }
  }

  async function refresh({ silent = false } = {}) {
    const token = (loadToken += 1);
    if (!state.items.length && !silent) {
      state.loading = true;
      renderBody();
    }
    try {
      const items = await api.listContainers();
      if (destroyed || token !== loadToken) return;
      state.items = Array.isArray(items) ? items : [];
      state.error = null;
      state.loading = false;

      const ids = new Set(state.items.map((item) => item.id));
      state.selectedKeys = new Set(Array.from(state.selectedKeys).filter((id) => ids.has(id)));
      if (state.selectedId && !ids.has(state.selectedId)) {
        closeDetail({ silent: true });
        writeHash(hashForList());
      }

      renderChips();
      renderFilters();
      renderBatch();
      renderBody();
      updateStatusHint();
    } catch (error) {
      if (destroyed || token !== loadToken) return;
      state.loading = false;
      if (state.items.length > 0) {
        // 静默刷新失败时保留列表，只提示一次，避免整页切换成错误态。
        toast(error && error.message ? error.message : "刷新容器列表失败", "danger", { duration: 8000 });
      } else {
        state.error = error;
        renderBody();
      }
    }
  }

  /* -------------------------------- detail ------------------------------- */

  function updateTitle() {
    if (!options.setTitle) return;
    try {
      if (state.selectedId) {
        const item = state.items.find((row) => row.id === state.selectedId);
        options.setTitle(item ? `${item.name} · 容器管理` : "容器管理");
      } else {
        options.setTitle("容器管理");
      }
    } catch (error) {
      /* ignore */
    }
  }

  function toggleExpand() {
    state.expanded = !state.expanded;
    if (split) split.setExpanded(state.expanded);
    return state.expanded;
  }

  function closeDetail({ silent = false, fromSplit = false } = {}) {
    const hadDetail = Boolean(state.detail);
    if (state.detail) {
      try {
        state.detail.destroy();
      } catch (error) {
        /* ignore */
      }
      state.detail = null;
    }
    if (detailHost) detailHost.replaceChildren();
    state.selectedId = null;
    state.expanded = false;
    if (split && !fromSplit) split.setDetailOpen(false, { focus: false });
    if (split) split.setExpanded(false);
    highlightRows();
    updateTitle();
    if (!silent) {
      writeHash(hashForList());
      try {
        if (split && split.listPane && typeof split.listPane.focus === "function") split.listPane.focus();
      } catch (error) {
        /* ignore */
      }
    }
  }

  function resolveContainerRef(ref) {
    if (!ref) return null;
    const value = String(ref);
    const exact = state.items.find(
      (row) => row.id === value || row.shortId === value || row.name === value,
    );
    if (exact) return exact;
    if (value.length >= 6) {
      return state.items.find((row) => String(row.id).startsWith(value)) || null;
    }
    return null;
  }

  function relabelBackButton() {
    if (!split || !split.root) return;
    const back = split.root.querySelector(".cm-split-back");
    if (!back) return;
    const label = back.querySelector("span");
    if (label) label.textContent = "返回容器列表";
    back.setAttribute("aria-label", "返回容器列表");
    back.title = "返回容器列表";
  }

  function openDetail(id, config = {}) {
    const item = state.items.find((row) => row.id === id);
    if (!item) {
      toast("该容器已不存在，正在刷新列表。", "warning");
      refresh({ silent: true });
      return;
    }
    const nextTab = TAB_IDS.includes(config.tab) ? config.tab : state.activeTab;
    if (state.detail && state.selectedId === id) {
      state.activeTab = nextTab;
      state.detail.selectTab(nextTab);
      if (split) split.setDetailOpen(true);
      relabelBackButton();
      if (!config.fromRoute) writeHash(`#/containers/${encodeURIComponent(id)}/${nextTab}`);
      return;
    }

    if (state.detail) {
      try {
        state.detail.destroy();
      } catch (error) {
        /* ignore */
      }
      state.detail = null;
    }
    if (detailHost) detailHost.replaceChildren();

    state.selectedId = id;
    state.activeTab = nextTab;
    state.expanded = false;
    if (split) {
      split.setExpanded(false);
      split.setDetailTitle(item.name);
    }

    state.detail = mountContainerDetail(detailHost, {
      containerId: id,
      initialTab: nextTab,
      ctx: options,
      onMutated: () => refresh({ silent: true }),
      onClose: () => closeDetail(),
      onTabChange: (tabId) => {
        state.activeTab = tabId;
        writeHash(`#/containers/${encodeURIComponent(id)}/${tabId}`);
      },
      onToggleExpand: () => toggleExpand(),
      getExpanded: () => state.expanded,
    });

    if (split) split.setDetailOpen(true);
    relabelBackButton();
    highlightRows();
    updateTitle();
    if (!config.fromRoute) writeHash(`#/containers/${encodeURIComponent(id)}/${nextTab}`);
  }

  /* -------------------------------- actions ------------------------------ */

  async function runAction(row, action, label, btn) {
    if (btn) buttonBusy(btn, true, `${label}中…`);
    let ok = false;
    try {
      await api.containerAction(row.id, action);
      ok = true;
      toast(`${row.name} 已${label}`, "success");
    } catch (error) {
      const message = error && error.message ? error.message : `${label}失败`;
      toast(`${label}失败：${message}`, "danger", { duration: 8000 });
    } finally {
      if (btn) buttonBusy(btn, false);
      await refresh({ silent: true });
      if (ok && state.detail && state.selectedId === row.id && typeof state.detail.reload === "function") {
        state.detail.reload();
      }
      if (ok && options.refreshShell) {
        try {
          options.refreshShell();
        } catch (error) {
          /* ignore */
        }
      }
    }
  }

  async function batchAction(action, btn) {
    const ids = Array.from(state.selectedKeys);
    if (ids.length === 0) return;

    if (action === "remove") {
      const result = await confirmDialog({
        title: `删除 ${ids.length} 个容器？`,
        message: el(
          "div",
          { class: "cm-stack", style: { gap: "6px" } },
          el("p", null, "所选容器将被永久删除，可写层会一并移除；镜像与命名卷保留。"),
          el("p", { class: "cm-caption" }, "运行中的容器会被强制停止后删除。"),
        ),
        confirmLabel: "删除所选容器",
        danger: true,
      });
      if (!result) return;
    }

    if (btn) buttonBusy(btn, true, "处理中…");
    try {
      const res = await api.batchContainerAction(ids, action);
      if (res.failed > 0) {
        toast(`批量操作完成：成功 ${res.succeeded} 个，失败 ${res.failed} 个。`, "warning", { duration: 8000 });
      } else {
        toast(`已对 ${res.succeeded} 个容器执行批量操作。`, "success");
      }
      if (action === "remove") {
        if (state.selectedId && ids.includes(state.selectedId)) {
          closeDetail({ silent: true });
          writeHash(hashForList());
        }
        state.selectedKeys = new Set();
      }
    } catch (error) {
      toast(error && error.message ? error.message : "批量操作失败", "danger", { duration: 8000 });
    } finally {
      if (btn) buttonBusy(btn, false);
      await refresh({ silent: true });
      if (options.refreshShell) {
        try {
          options.refreshShell();
        } catch (error) {
          /* ignore */
        }
      }
    }
  }

  async function requestRemove(row) {
    const active = ["running", "paused", "restarting"].includes(row.state);
    const result = await confirmDialog({
      title: `删除容器「${row.name}」？`,
      message: el(
        "div",
        { class: "cm-stack", style: { gap: "6px" } },
        el("p", null, "容器及其可写层会被永久删除，该操作不可撤销。"),
        active
          ? el("p", null, "该容器正在运行；确认后将先强制停止，再执行删除。")
          : el("p", { class: "cm-caption" }, "容器当前未运行，可直接删除。"),
        el("p", { class: "cm-caption" }, `镜像 ${row.image} 不会被删除。`),
      ),
      confirmLabel: "删除容器",
      cancelLabel: "取消",
      danger: true,
      checkbox: { label: "同时移除关联匿名卷", defaultChecked: false },
    });
    const confirmed = typeof result === "object" ? result.confirmed : Boolean(result);
    if (!confirmed) return;
    const removeVolumes = typeof result === "object" ? Boolean(result.checked) : false;

    try {
      await api.removeContainer(row.id, { force: active, removeVolumes });
      toast(`已删除容器 ${row.name}`, "success");
      if (state.selectedId === row.id) {
        closeDetail({ silent: true });
        writeHash(hashForList());
      }
      state.selectedKeys.delete(row.id);
      await refresh({ silent: true });
      if (options.refreshShell) {
        try {
          options.refreshShell();
        } catch (error) {
          /* ignore */
        }
      }
    } catch (error) {
      toast(error && error.message ? error.message : "删除失败", "danger", { duration: 8000 });
    }
  }

  async function openPruneDialog() {
    const stopped = state.items.filter((row) => STOPPED_STATES.includes(row.state));
    if (stopped.length === 0) {
      toast("当前没有可清理的已停止容器。", "info");
      return;
    }
    const result = await confirmDialog({
      title: "清理已停止容器？",
      message: el(
        "div",
        { class: "cm-stack", style: { gap: "6px" } },
        el("p", null, `将删除 ${stopped.length} 个已停止 / 已创建 / 已中止的容器。`),
        el("p", { class: "cm-caption" }, "命名卷与镜像不会被移除；运行中的容器不受影响。"),
      ),
      confirmLabel: "清理容器",
      danger: true,
    });
    if (!result) return;
    try {
      const res = await api.pruneContainers();
      toast(`已清理 ${res.removedCount} 个容器，释放 ${fmtBytes(res.reclaimedBytes)}`, "success");
      if (state.selectedId && stopped.some((row) => row.id === state.selectedId)) {
        closeDetail({ silent: true });
        writeHash(hashForList());
      }
      await refresh({ silent: true });
      if (options.refreshShell) {
        try {
          options.refreshShell();
        } catch (error) {
          /* ignore */
        }
      }
    } catch (error) {
      toast(error && error.message ? error.message : "清理失败", "danger", { duration: 8000 });
    }
  }

  /* ------------------------------ create form ---------------------------- */

  async function openCreateDialog(preset = {}) {
    if (createHandle) return;
    const prefill = preset.image !== undefined ? String(preset.image || "") : state.prefillImage;

    let images = [];
    let networks = [];
    try {
      const [imageResult, networkResult] = await Promise.all([api.listImages(), api.listNetworks()]);
      images = Array.isArray(imageResult) ? imageResult : [];
      networks = Array.isArray(networkResult) ? networkResult : [];
    } catch (error) {
      toast(error && error.message ? error.message : "无法读取镜像与网络列表", "danger", { duration: 8000 });
    }

    const imageTags = uniqueStrings(images.flatMap((item) => (Array.isArray(item.repoTags) ? item.repoTags : [])));
    const networkOptions = networks
      .map((item) => ({
        value: item.name,
        label: `${item.name} · ${item.driver}${item.internal ? " · 内部" : ""}`,
      }))
      .filter((item) => item.value);
    const preferredNetwork = state.engineKind === "podman" ? "podman" : "bridge";
    const defaultNetwork = networkOptions.some((item) => item.value === preferredNetwork)
      ? preferredNetwork
      : (networkOptions[0] ? networkOptions[0].value : preferredNetwork);

    /* fields */
    const nameField = inputField({
      label: "容器名称",
      placeholder: "例如 web-api",
      required: true,
      mono: true,
      hint: "仅允许字母、数字、下划线、点与连字符，且以字母或数字开头。",
    });

    const imageListId = uid("image-options");
    const imageField = inputField({
      label: "镜像名称",
      placeholder: "例如 nginx:1.27-alpine",
      required: true,
      mono: true,
      value: prefill,
      hint: "可以直接输入任意镜像引用，或从本地已拉取的镜像中选择。",
    });
    const dataList = el("datalist", { id: imageListId });
    for (const tag of imageTags) dataList.append(el("option", { value: tag }));
    imageField.append(dataList);
    imageField.control.setAttribute("list", imageListId);
    imageField.control.spellcheck = false;

    const networkField = selectField({
      label: "网络",
      options: networkOptions.length
        ? networkOptions
        : [{ value: defaultNetwork, label: `${defaultNetwork} · 默认网络` }],
      value: defaultNetwork,
    });

    const restartField = selectField({
      label: "重启策略",
      hint: "unless-stopped：除手动停止外自动重启；always：始终自动重启；on-failure：非零退出时重启；no：不自动重启。",
      options: [
        { value: "unless-stopped", label: "unless-stopped" },
        { value: "always", label: "always" },
        { value: "on-failure", label: "on-failure" },
        { value: "no", label: "no" },
      ],
      value: "unless-stopped",
    });

    const commandField = inputField({
      label: "启动命令（可选）",
      placeholder: "/bin/sh",
      mono: true,
      className: "is-wide",
      hint: "留空则使用镜像默认 CMD。",
    });

    const startSwitch = switchField({
      label: "创建后立即启动",
      checked: true,
      className: "is-wide",
      hint: "关闭后将先创建容器，再立刻停止，便于先检查配置。",
    });

    const formErrors = el("div");

    /* ---- dynamic port rows ---- */
    const portRows = [];
    const portsHost = el("div", { class: "cm-stack", style: { gap: "6px" } });
    const addPortRow = (initial = {}) => {
      const hostField = inputField({
        ariaLabel: "宿主机端口",
        placeholder: "8080",
        mono: true,
        inputMode: "numeric",
        value: initial.hostPort || "",
        inputClassName: "cm-control",
      });
      const containerField = inputField({
        ariaLabel: "容器端口",
        placeholder: "80",
        mono: true,
        inputMode: "numeric",
        value: initial.privatePort || "",
        inputClassName: "cm-control",
      });
      const protocolField = selectField({
        ariaLabel: "端口协议",
        options: [{ value: "tcp", label: "TCP" }, { value: "udp", label: "UDP" }],
        value: initial.type || "tcp",
      });
      hostField.style.flex = "1 1 90px";
      containerField.style.flex = "1 1 90px";
      protocolField.style.flex = "0 0 88px";

      const entry = { host: hostField, container: containerField, protocol: protocolField };
      const row = el(
        "div",
        { class: "cm-row", style: { alignItems: "flex-start", gap: "6px" } },
        hostField,
        el("span", { class: "cm-caption", style: { alignSelf: "center" } }, ":"),
        containerField,
        protocolField,
        button("", {
          variant: "ghost",
          icon: "trash",
          compact: true,
          title: "移除该端口映射",
          ariaLabel: "移除该端口映射",
          onClick: () => {
            const index = portRows.indexOf(entry);
            if (index >= 0) portRows.splice(index, 1);
            row.remove();
          },
        }),
      );
      entry.row = row;
      portRows.push(entry);
      portsHost.append(row);
    };
    addPortRow();

    /* ---- dynamic mount rows ---- */
    const mountRows = [];
    const mountsHost = el("div", { class: "cm-stack", style: { gap: "6px" } });
    const addMountRow = () => {
      const sourceField = inputField({
        ariaLabel: "宿主机路径或卷名",
        placeholder: "/data 或 media-vol",
        mono: true,
        inputClassName: "cm-control",
      });
      const destField = inputField({
        ariaLabel: "容器内路径",
        placeholder: "/app/data",
        mono: true,
        inputClassName: "cm-control",
      });
      const modeField = selectField({
        ariaLabel: "挂载权限",
        options: [{ value: "rw", label: "rw 读写" }, { value: "ro", label: "ro 只读" }],
        value: "rw",
      });
      sourceField.style.flex = "1 1 140px";
      destField.style.flex = "1 1 120px";
      modeField.style.flex = "0 0 96px";

      const entry = { source: sourceField, dest: destField, mode: modeField };
      const row = el(
        "div",
        { class: "cm-row", style: { alignItems: "flex-start", gap: "6px" } },
        sourceField,
        el("span", { class: "cm-caption", style: { alignSelf: "center" } }, "→"),
        destField,
        modeField,
        button("", {
          variant: "ghost",
          icon: "trash",
          compact: true,
          title: "移除该挂载",
          ariaLabel: "移除该挂载",
          onClick: () => {
            const index = mountRows.indexOf(entry);
            if (index >= 0) mountRows.splice(index, 1);
            row.remove();
          },
        }),
      );
      entry.row = row;
      mountRows.push(entry);
      mountsHost.append(row);
    };

    /* ---- dynamic env rows ---- */
    const envRowList = [];
    const envHost = el("div", { class: "cm-stack", style: { gap: "6px" } });
    const addEnvRow = () => {
      const keyField = inputField({
        ariaLabel: "环境变量名",
        placeholder: "DATABASE_URL",
        mono: true,
        inputClassName: "cm-control",
      });
      const valueField = inputField({
        ariaLabel: "环境变量值",
        placeholder: "postgres://user:pass@host/db",
        mono: true,
        inputClassName: "cm-control",
      });
      keyField.style.flex = "0 1 200px";
      valueField.style.flex = "1 1 240px";

      const entry = { key: keyField, value: valueField };
      const row = el(
        "div",
        { class: "cm-row", style: { alignItems: "flex-start", gap: "6px" } },
        keyField,
        el("span", { class: "cm-caption", style: { alignSelf: "center" } }, "="),
        valueField,
        button("", {
          variant: "ghost",
          icon: "trash",
          compact: true,
          title: "移除该环境变量",
          ariaLabel: "移除该环境变量",
          onClick: () => {
            const index = envRowList.indexOf(entry);
            if (index >= 0) envRowList.splice(index, 1);
            row.remove();
          },
        }),
      );
      entry.row = row;
      envRowList.push(entry);
      envHost.append(row);
    };
    addEnvRow();

    const portSection = section({
      title: "端口映射",
      help: "宿主端口留空时由引擎随机分配；容器端口必填，范围为 1-65535。",
      compact: true,
      actions: button("添加映射", {
        variant: "ghost",
        icon: "plus",
        compact: true,
        onClick: () => addPortRow(),
      }),
      children: portsHost,
    });

    const mountSection = section({
      title: "存储挂载",
      help: "以 / 开头的源按宿主机路径 bind 挂载，其余视为命名卷；容器内路径必须以 / 开头。",
      compact: true,
      actions: button("添加挂载", {
        variant: "ghost",
        icon: "plus",
        compact: true,
        onClick: () => addMountRow(),
      }),
      children: mountsHost,
    });

    const envSection = section({
      title: "环境变量",
      help: "变量名仅允许字母、数字与下划线，且不能以数字开头。",
      compact: true,
      actions: button("添加变量", {
        variant: "ghost",
        icon: "plus",
        compact: true,
        onClick: () => addEnvRow(),
      }),
      children: envHost,
    });

    const form = el(
      "div",
      { class: "cm-stack", style: { gap: "14px" } },
      formErrors,
      el(
        "div",
        { class: "cm-field-grid" },
        nameField,
        imageField,
        networkField,
        restartField,
        commandField,
        startSwitch,
      ),
      portSection,
      mountSection,
      envSection,
    );

    /* ---- validation ---- */
    function validate() {
      const issues = [];
      nameField.setError("");
      imageField.setError("");
      portRows.forEach((entry) => {
        entry.host.setError("");
        entry.container.setError("");
      });
      mountRows.forEach((entry) => {
        entry.source.setError("");
        entry.dest.setError("");
      });
      envRowList.forEach((entry) => {
        entry.key.setError("");
      });

      const name = nameField.control.value.trim();
      if (!name) {
        nameField.setError("请填写容器名称。");
        issues.push({ field: nameField, message: "容器名称为必填项。" });
      } else if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) {
        nameField.setError("名称仅允许字母、数字、下划线、点与连字符，且以字母或数字开头。");
        issues.push({ field: nameField, message: "容器名称格式不合法。" });
      }

      const imageValue = imageField.control.value.trim();
      if (!imageValue) {
        imageField.setError("请填写镜像名称。");
        issues.push({ field: imageField, message: "镜像名称为必填项。" });
      }

      const ports = [];
      for (const entry of portRows) {
        const hostRaw = entry.host.control.value.trim();
        const containerRaw = entry.container.control.value.trim();
        if (!hostRaw && !containerRaw) continue;
        const containerPort = Number(containerRaw);
        if (!containerRaw) {
          entry.container.setError("请填写容器端口。");
          issues.push({ field: entry.container });
        } else if (!Number.isInteger(containerPort) || containerPort < 1 || containerPort > 65535) {
          entry.container.setError("容器端口需为 1-65535 的整数。");
          issues.push({ field: entry.container });
        }
        let hostPort = null;
        if (hostRaw) {
          hostPort = Number(hostRaw);
          if (!Number.isInteger(hostPort) || hostPort < 1 || hostPort > 65535) {
            entry.host.setError("宿主机端口需为 1-65535 的整数。");
            issues.push({ field: entry.host });
          }
        }
        ports.push({
          ip: "0.0.0.0",
          publicPort: hostPort,
          privatePort: containerPort,
          type: entry.protocol.control.value === "udp" ? "udp" : "tcp",
        });
      }

      const volumes = [];
      for (const entry of mountRows) {
        const source = entry.source.control.value.trim();
        const destination = entry.dest.control.value.trim();
        if (!source && !destination) continue;
        if (!source) {
          entry.source.setError("请填写宿主机路径或卷名。");
          issues.push({ field: entry.source });
          continue;
        }
        if (!destination) {
          entry.dest.setError("请填写容器内路径。");
          issues.push({ field: entry.dest });
          continue;
        }
        if (!destination.startsWith("/")) {
          entry.dest.setError("容器内路径必须以 / 开头。");
          issues.push({ field: entry.dest });
        }
        const mode = entry.mode.control.value === "ro" ? "ro" : "rw";
        volumes.push(
          source.startsWith("/")
            ? { type: "bind", source, destination, mode }
            : { type: "volume", name: source, destination, mode },
        );
      }

      const env = Object.create(null);
      for (const entry of envRowList) {
        const key = entry.key.control.value.trim();
        if (!key) continue;
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
          entry.key.setError("变量名只能包含字母、数字与下划线，且不能以数字开头。");
          issues.push({ field: entry.key });
          continue;
        }
        if (Object.prototype.hasOwnProperty.call(env, key)) {
          entry.key.setError("变量名重复，请合并为一行。");
          issues.push({ field: entry.key });
          continue;
        }
        env[key] = entry.value.control.value;
      }

      if (issues.length > 0) {
        const messages = issues.map((issue) => issue.message || "请检查该字段。");
        formErrors.replaceChildren(
          feedback("", "danger", {
            title: `有 ${issues.length} 项需要修正`,
            details: messages.join("\n"),
          }),
        );
        const first = issues[0];
        if (first && first.field && first.field.control) {
          try {
            first.field.control.focus();
          } catch (error) {
            /* ignore */
          }
        }
        return null;
      }

      formErrors.replaceChildren();
      return {
        name,
        image: imageValue,
        networks: [networkField.control.value || defaultNetwork],
        restartPolicy: restartField.control.value || "unless-stopped",
        command: commandField.control.value.trim() || undefined,
        labels: {},
        ports,
        volumes,
        env,
      };
    }

    /* ---- submit ---- */
    let submitting = false;
    const submitBtn = button("创建容器", {
      variant: "primary",
      icon: "plus",
      onClick: () => {
        submit();
      },
    });

    createHandle = openDialog({
      title: "创建容器",
      body: form,
      wide: true,
      initialFocus: () => nameField.control,
      onClose: () => {
        createHandle = null;
      },
      actions: [
        { label: "取消", variant: "secondary", onClick: (handle) => handle.close("cancel") },
        submitBtn,
      ],
    });

    async function submit() {
      if (submitting) return;
      const payload = validate();
      if (!payload) return;
      submitting = true;
      buttonBusy(submitBtn, true, "创建中…");
      const startNow = Boolean(startSwitch.getValue());
      try {
        const created = await api.createContainer(payload);
        if (!startNow) {
          try {
            await api.containerAction(created.id, "stop");
          } catch (error) {
            /* 已经创建成功，停止失败只提示。 */
            toast(error && error.message ? error.message : "创建成功，但停止失败。", "warning");
          }
        }
        if (createHandle) createHandle.close("created");
        toast(`${created.name} 已${startNow ? "创建并启动" : "创建"}`, "success");
        await refresh({ silent: true });
        openDetail(created.id, { tab: "info" });
        if (options.refreshShell) {
          try {
            options.refreshShell();
          } catch (error) {
            /* ignore */
          }
        }
      } catch (error) {
        formErrors.replaceChildren(
          feedback(error && error.message ? error.message : "创建失败", "danger", {
            title: "创建失败",
            details: error && error.details,
            command: error && error.command,
          }),
        );
        toast(error && error.message ? error.message : "创建失败", "danger", { duration: 8000 });
      } finally {
        submitting = false;
        buttonBusy(submitBtn, false);
      }
    }
  }

  /* ------------------------------ focus etc ------------------------------ */

  function beforeLeave() {
    if (createHandle) {
      try {
        createHandle.close("leave");
      } catch (error) {
        /* ignore */
      }
      createHandle = null;
    }
    return true;
  }

  function focusSearch() {
    if (searchInput && typeof searchInput.focus === "function") {
      searchInput.focus();
      try {
        searchInput.select();
      } catch (error) {
        /* ignore */
      }
    }
  }

  function destroy() {
    if (createHandle) {
      try {
        createHandle.close("teardown");
      } catch (error) {
        /* ignore */
      }
      createHandle = null;
    }
    destroyed = true;
    loadToken += 1;
    if (searchTimer) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    if (state.detail) {
      try {
        state.detail.destroy();
      } catch (error) {
        /* ignore */
      }
      state.detail = null;
    }
    if (split) {
      try {
        split.destroy();
      } catch (error) {
        /* ignore */
      }
      split = null;
    }
    if (tableObserver) {
      try {
        tableObserver.disconnect();
      } catch (error) {
        /* ignore */
      }
      tableObserver = null;
    }
  }

  /* --------------------------------- boot -------------------------------- */

  buildShell();
  renderChips();
  renderFilters();
  renderBatch();
  renderBody();
  updateStatusHint();

  await refresh();

  if (destroyed) return { destroy, focusSearch, beforeLeave };

  const consumeQuery = () => {
    const params = new URLSearchParams();
    if (state.status !== "all") params.set("status", state.status);
    writeHash(`#/containers${params.toString() ? `?${params.toString()}` : ""}`);
  };

  if (parsed.id) {
    const target = resolveContainerRef(parsed.id);
    if (target) {
      openDetail(target.id, { tab: parsed.tab || "info", fromRoute: true });
      if (parsed.tab) state.activeTab = parsed.tab;
      writeHash(`#/containers/${encodeURIComponent(target.id)}/${parsed.tab || "info"}`);
    } else {
      toast("要打开的容器已不存在，已返回容器列表。", "warning");
      consumeQuery();
    }
  }

  if (!state.error && !parsed.id && (parsed.query.action === "create" || parsed.query.image)) {
    const image = parsed.query.image || "";
    state.prefillImage = image;
    consumeQuery();
    openCreateDialog({ image });
  }

  return { destroy, focusSearch, beforeLeave };
}
