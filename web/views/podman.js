/**
 * web/views/podman.js — Podman 专属视图
 *
 * 导出两个视图挂载函数：
 *   mountPods(root, ctx, route)    → { destroy, focusSearch }
 *   mountQuadlet(root, ctx, route) → { destroy, beforeLeave, focusSearch }
 *
 * 能力门控：当前引擎无 pods / quadlet 能力时给出 stateView 引导（切换 Podman 或前往设置）。
 * 无后台轮询；daemon-reload 为一次性用户动作，结果写入 streamConsole。
 */
import api from "../api.js";
import {
  actionMenu,
  badge,
  button,
  buttonBusy,
  chips,
  codeEditor,
  compactTable,
  confirmDialog,
  el,
  emptyState,
  errorToStateView,
  feedback,
  filterToolbar,
  helpTip,
  icon,
  inputField,
  linkButton,
  loadingBlock,
  metaGrid,
  openDialog,
  section,
  selectField,
  splitWorkspace,
  stateView,
  streamConsole,
  toast,
} from "../components.js";
import { fmtBytes, fmtDateTime, fmtRelative, shortId, statusLabel, statusTone } from "../format.js";

const POD_ACTION_LABELS = {
  start: "启动",
  stop: "停止",
  restart: "重启",
  pause: "暂停",
  unpause: "恢复",
};

const UNIT_KINDS = ["all", "container", "network", "volume", "kube"];
const UNIT_KIND_LABELS = {
  all: "全部",
  container: ".container",
  network: ".network",
  volume: ".volume",
  kube: ".kube",
};
const QUADLET_KINDS = ["container", "network", "volume", "kube"];

function dash(value) {
  return value === null || value === undefined || value === "" ? "—" : value;
}

function portLabel(port) {
  if (!port) return "";
  if (port.publicPort === null || port.publicPort === undefined) {
    return `${port.privatePort}/${port.type || "tcp"}`;
  }
  return `${port.ip || "0.0.0.0"}:${port.publicPort}->${port.privatePort}/${port.type || "tcp"}`;
}

/** Pod 的「成员容器」数：排除 infra 容器。 */
function podMemberCount(pod) {
  if (!pod) return 0;
  const members = Array.isArray(pod.members) ? pod.members : [];
  return members.filter((member) => member.name !== pod.infraName).length;
}

function podInfraId(pod) {
  if (!pod) return null;
  return (pod.infra && pod.infra.id) || pod.infraId || null;
}

function filterChipGroup(items) {
  const group = el("div", { class: "cm-filter-chips", role: "group", "aria-label": "快速筛选" });
  group.style.flex = "0 1 auto";
  for (const item of items) {
    const btn = el(
      "button",
      { class: "cm-filter-chip", type: "button", "aria-pressed": item.active ? "true" : "false" },
      el("span", { class: "cm-chip-text" }, item.label),
      item.count === undefined ? null : el("span", { class: "cm-filter-count" }, String(item.count)),
    );
    btn.addEventListener("click", () => item.onClick(item, btn));
    group.append(btn);
  }
  return group;
}

function tuneToolbar(toolbar) {
  const searchBox = toolbar.querySelector(".cm-search");
  if (searchBox) {
    searchBox.style.flex = "1 1 240px";
    searchBox.style.minWidth = "180px";
  }
  toolbar.style.flexWrap = "wrap";
  return toolbar;
}

function podmanEngineOf(context) {
  const engines = context && Array.isArray(context.engines) ? context.engines : [];
  return engines.find((engine) => engine.kind === "podman") || null;
}

function unitKind(filename) {
  const match = /\.([a-z0-9]+)$/i.exec(String(filename || ""));
  return match ? match[1].toLowerCase() : "";
}

function kindTone(kind) {
  switch (kind) {
    case "network":
      return "info";
    case "volume":
      return "neutral";
    case "kube":
      return "warning";
    default:
      return "neutral";
  }
}

function templateForUnit(filename, kind) {
  const base = String(filename).replace(/\.[a-z0-9]+$/i, "");
  if (kind === "network") {
    return [
      "[Unit]",
      `Description=${base} bridge network`,
      "",
      "[Network]",
      `NetworkName=${base}`,
      "Driver=bridge",
      "",
      "[Install]",
      "WantedBy=default.target",
    ].join("\n");
  }
  if (kind === "volume") {
    return [
      "[Unit]",
      `Description=${base} persistent volume`,
      "",
      "[Volume]",
      `VolumeName=${base}`,
      "Driver=local",
      "",
      "[Install]",
      "WantedBy=default.target",
    ].join("\n");
  }
  if (kind === "kube") {
    return [
      "[Unit]",
      `Description=${base} Kubernetes YAML`,
      "",
      "[Kube]",
      `Yaml=/home/wangjian/.config/containers/kubernetes/${base}.yaml`,
      "",
      "[Install]",
      "WantedBy=default.target",
    ].join("\n");
  }
  return [
    "[Unit]",
    `Description=${base} container (rootless Quadlet)`,
    "After=network-online.target",
    "",
    "[Container]",
    `ContainerName=${base}`,
    "Image=docker.io/library/alpine:3.20",
    "Exec=sh -c \"echo hello from quadlet && sleep infinity\"",
    "",
    "[Service]",
    "Restart=on-failure",
    "",
    "[Install]",
    "WantedBy=default.target",
  ].join("\n");
}

/* ========================================================================== */
/* Pods                                                                       */
/* ========================================================================== */

export async function mountPods(root, ctx, route) {
  let alive = true;
  let loading = true;
  let error = null;
  let context = null;
  let pods = [];
  let query = "";
  let selectedId = null;
  let detail = null;
  let detailToken = 0;
  let acting = false;
  const dialogs = new Set();

  if (ctx.signal) {
    ctx.signal.addEventListener("abort", () => {
      alive = false;
      detailToken += 1;
      closeDialogs();
    });
  }

  const toolbarHost = el("div", { style: { flex: "none" } });
  const mainHost = el("div", { style: { display: "flex", flex: "1 1 auto", minWidth: "0", minHeight: "0" } });
  const page = el(
    "div",
    {
      class: "cm-pods-view",
      style: { display: "flex", flexDirection: "column", flex: "1 1 auto", minWidth: "0", minHeight: "0", height: "100%" },
    },
    toolbarHost,
    mainHost,
  );
  root.replaceChildren(page);
  ctx.setTitle?.("Pods");

  const tableHost = el("div", { style: { display: "flex", flex: "1 1 auto", minWidth: "0", minHeight: "0" } });
  const listPane = el(
    "div",
    { style: { display: "flex", flexDirection: "column", flex: "1 1 auto", minWidth: "0", minHeight: "0" } },
    tableHost,
  );
  const detailHost = el("div", { class: "cm-detail-body", style: { gridAutoRows: "max-content" } });
  const split = splitWorkspace({
    listPane,
    detailPane: detailHost,
    detailOpen: false,
    detailTitle: "",
  });

  function closeDialogs() {
    for (const handle of dialogs) {
      try {
        handle.close();
      } catch {
        /* ignore */
      }
    }
    dialogs.clear();
  }

  function openTracked(options) {
    let handle = null;
    handle = openDialog({
      ...options,
      onClose(value) {
        dialogs.delete(handle);
        if (typeof options.onClose === "function") options.onClose(value);
      },
    });
    dialogs.add(handle);
    return handle;
  }

  function matchesQuery(pod) {
    const needle = query.trim().toLowerCase();
    if (!needle) return true;
    return [pod.name, pod.id, pod.shortId, pod.network, pod.portText, pod.infraId, pod.status]
      .filter(Boolean)
      .join(" ")
      .toLowerCase()
      .includes(needle);
  }

  function visiblePods() {
    const rows = pods.filter((pod) => matchesQuery(pod));
    rows.sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN", { numeric: true }));
    return rows;
  }

  function podMenu(pod) {
    const items = [];
    if (pod.state !== "running") {
      items.push({ label: "启动 Pod", icon: "play", onSelect: () => runPodAction(pod, "start") });
    }
    if (pod.state === "running" || pod.state === "paused") {
      items.push({ label: "停止 Pod", icon: "square", onSelect: () => runPodAction(pod, "stop") });
    }
    items.push({ label: "重启 Pod", icon: "rotate-cw", onSelect: () => runPodAction(pod, "restart") });
    if (pod.state === "paused") {
      items.push({ label: "恢复 Pod", icon: "play", onSelect: () => runPodAction(pod, "unpause") });
    } else if (pod.state === "running") {
      items.push({ label: "暂停 Pod", icon: "pause", onSelect: () => runPodAction(pod, "pause") });
    }
    items.push({ divider: true });
    items.push({ label: "删除 Pod", icon: "trash", danger: true, onSelect: () => requestRemovePod(pod) });
    return actionMenu({ ariaLabel: `Pod ${pod.name} 的操作`, items });
  }

  function emptyNodeFor() {
    if (!query.trim()) {
      return stateView({
        kind: "empty",
        title: "还没有 Pod",
        message: "Pod 是 Podman 的容器组：共享网络与端口映射。创建一个 Pod 后即可把容器加入其中。",
        primaryAction: {
          label: "新建 Pod",
          variant: "primary",
          icon: "plus",
          onClick: () => openCreateDialog(),
        },
        secondaryAction: {
          label: "刷新列表",
          icon: "refresh-cw",
          onClick: () => loadPods({ initial: true }),
        },
      });
    }
    return stateView({
      kind: "filter_empty",
      title: "没有匹配的 Pod",
      message: `没有名称、状态、网络或端口包含「${query.trim()}」的 Pod。`,
      secondaryAction: {
        label: "清除搜索",
        icon: "x",
        onClick: () => {
          query = "";
          paint();
        },
      },
    });
  }

  const columns = [
    {
      key: "name",
      label: "Pod 名称",
      render: (pod) =>
        el(
          "div",
          { class: "cm-cell-title" },
          el("span", { class: "cm-cell-name cm-mono", title: pod.name }, pod.name),
          el("span", { class: "cm-cell-sub" }, pod.network || "podman"),
        ),
    },
    {
      key: "state",
      label: "状态",
      width: "96px",
      render: (pod) => badge(statusLabel(pod.state), statusTone(pod.state), { dot: true }),
    },
    {
      key: "members",
      label: "成员容器",
      align: "right",
      width: "92px",
      render: (pod) => el("span", { class: "cm-num", title: "不含 infra 容器" }, String(podMemberCount(pod))),
    },
    {
      key: "ports",
      label: "共享端口映射",
      hideBelow: "md",
      mono: true,
      render: (pod) =>
        pod.portText
          ? el("span", { class: "cm-mono cm-truncate", title: pod.portText, style: { display: "inline-block", maxWidth: "220px", verticalAlign: "bottom" } }, pod.portText)
          : el("span", { class: "cm-muted" }, "未发布端口"),
    },
    {
      key: "created",
      label: "创建时间",
      hideBelow: "md",
      render: (pod) => el("span", { title: fmtDateTime(pod.createdAt) }, fmtRelative(pod.createdAt)),
    },
    {
      key: "actions",
      label: "操作",
      width: "48px",
      sortable: false,
      render: (pod) => podMenu(pod),
    },
  ];

  function tableScrollTop() {
    const wrap = tableHost.querySelector(".cm-table-wrap");
    return wrap ? wrap.scrollTop : 0;
  }

  function renderTable({ keepScroll = false } = {}) {
    const scroll = keepScroll ? tableScrollTop() : 0;
    const rows = visiblePods();
    const node = compactTable({
      columns,
      rows,
      rowKey: "id",
      selectedKey: selectedId || undefined,
      label: "Pod 列表",
      onRowClick: (pod) => selectPod(pod.id),
      emptyNode: rows.length ? null : emptyNodeFor(),
    });
    tableHost.replaceChildren(node);
    if (scroll) {
      const wrap = tableHost.querySelector(".cm-table-wrap");
      if (wrap) wrap.scrollTop = scroll;
    }
    updateStatusHint();
  }

  function updateStatusHint() {
    const running = pods.filter((pod) => pod.state === "running").length;
    ctx.setStatusHint?.(
      `${pods.length} 个 Pod · 运行 ${running}` +
        (query.trim() ? ` · 当前显示 ${visiblePods().length} 个` : ""),
    );
  }

  function buildToolbar() {
    const toolbar = filterToolbar({
      search: {
        placeholder: "搜索 Pod 名称、网络或端口",
        value: query,
        label: "搜索 Pod",
        clearable: true,
        onInput(value) {
          query = value;
          renderTable({ keepScroll: true });
        },
        onClear() {
          query = "";
          renderTable({ keepScroll: true });
        },
      },
      actions: [
        button("新建 Pod", {
          variant: "primary",
          icon: "plus",
          onClick: () => openCreateDialog(),
        }),
        button("", {
          variant: "ghost",
          icon: "refresh-cw",
          ariaLabel: "刷新 Pod 列表",
          title: "刷新 Pod 列表",
          onClick: (event) => {
            const btn = event && event.currentTarget;
            if (btn) buttonBusy(btn, true, "");
            loadPods({ quiet: true }).finally(() => {
              if (btn && btn.isConnected) buttonBusy(btn, false);
            });
          },
        }),
      ],
    });
    return tuneToolbar(toolbar);
  }

  function paint() {
    toolbarHost.replaceChildren();
    mainHost.replaceChildren();
    if (loading) {
      mainHost.append(el("div", { class: "cm-loading-host" }, loadingBlock("正在读取 Pod 列表…")));
      return;
    }
    if (error) {
      mainHost.append(
        errorToStateView(error, {
          onRetry: () => boot(),
          onOpenSettings: () => ctx.navigate("#/settings"),
        }),
      );
      return;
    }
    if (!context || !context.capabilities || !context.capabilities.pods) {
      renderUnsupported();
      return;
    }
    toolbarHost.append(buildToolbar());
    mainHost.append(split.root);
    renderTable();
  }

  function renderUnsupported() {
    const engine = (context && context.engine) || null;
    const podman = podmanEngineOf(context);
    const onlinePodman = podman && podman.status === "online" ? podman : null;
    const message = el(
      "div",
      { class: "cm-stack", style: { gap: "6px" } },
      el(
        "p",
        null,
        `${engine ? `${engine.name} ${engine.version}` : "当前引擎"} 不支持 Pods。Podman 5.x 的 Pod 提供共享网络命名空间与端口映射，可在「双引擎 / Podman」场景下管理。`,
      ),
      el("p", { class: "cm-caption" }, "切换后本页会重新加载 Pod 列表，Docker 数据不受影响。"),
    );
    const primaryAction = onlinePodman
      ? {
          label: "切换到 Podman 引擎",
          variant: "primary",
          icon: "refresh-cw",
          onClick: async () => {
            try {
              await api.switchEngine(onlinePodman.id);
              if (!alive) return;
              toast("已切换到 Podman 引擎", "success");
              ctx.refreshShell?.();
              await boot();
            } catch (err) {
              if (!alive) return;
              toast(err && err.message ? err.message : "切换引擎失败", "danger");
            }
          },
        }
      : {
          label: "打开设置",
          variant: "primary",
          icon: "settings",
          onClick: () => ctx.navigate("#/settings"),
        };
    mainHost.append(
      stateView({
        kind: "empty",
        title: "当前引擎不支持 Pod",
        message,
        primaryAction,
        secondaryAction: {
          label: "重新检测引擎",
          icon: "refresh-cw",
          onClick: () => boot(),
        },
      }),
    );
  }

  async function boot() {
    loading = true;
    error = null;
    context = null;
    pods = [];
    selectedId = null;
    detail = null;
    split.setDetailOpen(false);
    paint();
    try {
      context = await api.getEngineContext();
      if (!alive) return;
      if (!context.capabilities || !context.capabilities.pods) {
        loading = false;
        paint();
        return;
      }
      await loadPods({ initial: true, resetContext: false });
    } catch (err) {
      if (!alive) return;
      loading = false;
      error = err;
      paint();
    }
  }

  async function loadPods({ initial = false, quiet = false } = {}) {
    if (initial) {
      loading = true;
      error = null;
      paint();
    }
    try {
      const list = await api.listPods();
      if (!alive) return;
      pods = list;
      loading = false;
      error = null;
      if (selectedId && !pods.some((pod) => pod.id === selectedId)) {
        selectedId = null;
        detail = null;
        split.setDetailOpen(false);
      }
      paint();
      if (!initial && !quiet) toast("Pod 列表已刷新", "success");
      if (selectedId) loadDetail(selectedId, { silent: true });
    } catch (err) {
      if (!alive) return;
      if (initial) {
        loading = false;
        error = err;
        paint();
        return;
      }
      if (!quiet) toast(err && err.message ? err.message : "刷新 Pod 列表失败", "danger");
    }
  }

  // -------------------------------------------------------------------------
  // Pod 详情
  // -------------------------------------------------------------------------

  function selectPod(id) {
    selectedId = id;
    const summary = pods.find((pod) => pod.id === id);
    split.setDetailOpen(true);
    split.setDetailTitle(summary ? summary.name : "");
    renderTable({ keepScroll: true });
    loadDetail(id);
  }

  function actionButtons(pod) {
    const state = pod.state;
    return [
      button("启动", {
        variant: "secondary",
        icon: "play",
        compact: true,
        disabled: state === "running",
        title: state === "running" ? "Pod 已在运行" : "启动 Pod 及其成员容器",
        onClick: () => runPodAction(pod, "start"),
      }),
      button("停止", {
        variant: "secondary",
        icon: "square",
        compact: true,
        disabled: state === "exited" && (pod.members || []).length === 0,
        onClick: () => runPodAction(pod, "stop"),
      }),
      button("重启", {
        variant: "secondary",
        icon: "rotate-cw",
        compact: true,
        onClick: () => runPodAction(pod, "restart"),
      }),
      state === "paused"
        ? button("恢复", {
            variant: "secondary",
            icon: "play",
            compact: true,
            onClick: () => runPodAction(pod, "unpause"),
          })
        : button("暂停", {
            variant: "secondary",
            icon: "pause",
            compact: true,
            disabled: state !== "running",
            title: state !== "running" ? "只有运行中的 Pod 才能暂停" : "暂停 Pod 内所有容器",
            onClick: () => runPodAction(pod, "pause"),
          }),
      button("删除", {
        variant: "danger-ghost",
        icon: "trash",
        compact: true,
        onClick: () => requestRemovePod(pod),
      }),
    ];
  }

  function detailHeader(pod) {
    const stacked = split.root.dataset.stacked === "true";
    const closeBtn = button("", {
      variant: "ghost",
      icon: "x",
      compact: true,
      className: "cm-detail-close",
      ariaLabel: "关闭 Pod 详情",
      title: "关闭详情",
      onClick: () => {
        selectedId = null;
        detail = null;
        split.setDetailOpen(false);
        renderTable({ keepScroll: true });
      },
    });
    return el(
      "div",
      { class: "cm-detail-header" },
      el(
        "div",
        { class: "cm-detail-header-row" },
        stacked ? null : el("h2", { class: "cm-detail-title cm-mono" }, pod.name),
        badge(statusLabel(pod.state), statusTone(pod.state), { dot: true }),
        badge(`${podMemberCount(pod)} 个成员`, "neutral", { title: "不含 infra 容器" }),
        closeBtn,
      ),
      el("div", { class: "cm-detail-sub" }, `${pod.network || "podman"} · ${shortId(pod.id, 16)}`),
      el("div", { class: "cm-detail-actions" }, ...actionButtons(pod)),
    );
  }

  const POD_NETWORK_HELP =
    "Pod 内所有成员共享同一网络命名空间：端口映射在 Pod 级声明一次即对全部成员生效，成员之间可直接用 localhost 互访。";

  function portsSection(pod) {
    const ports = Array.isArray(pod.ports) ? pod.ports : [];
    if (!ports.length) {
      return section({
        title: "共享端口映射",
        help: POD_NETWORK_HELP,
        children: el("span", { class: "cm-muted" }, "未发布端口"),
      });
    }
    return section({
      title: "共享端口映射",
      subtitle: `${ports.length} 个映射`,
      help: POD_NETWORK_HELP,
      children: chips(ports.map(portLabel), { mono: true, copyable: true }),
    });
  }

  function membersSection(pod) {
    const rows = Array.isArray(pod.members) ? pod.members : [];
    const table =
      rows.length === 0
        ? emptyState({
            title: "暂无成员容器",
            body: "该 Pod 只有 infra 容器；用 podman run --pod 加入容器后会显示在这里。",
            icon: "box",
          })
        : compactTable({
            columns: [
              {
                key: "name",
                label: "容器名",
                render: (row) =>
                  el(
                    "div",
                    { class: "cm-cell-title" },
                    el("span", { class: "cm-cell-name cm-mono", title: row.name }, row.name),
                    row.name === pod.infraName ? badge("infra", "info", { mono: true }) : null,
                    el("span", { class: "cm-muted", "aria-hidden": "true" }, icon("external-link", 13)),
                  ),
              },
              {
                key: "state",
                label: "状态",
                width: "88px",
                render: (row) => badge(statusLabel(row.state), statusTone(row.state), { dot: true }),
              },
            ],
            rows,
            rowKey: "id",
            label: `Pod ${pod.name} 的成员容器`,
            onRowClick: (row) => {
              if (row && row.id) ctx.navigate(`#/containers/${row.id}`);
            },
          });
    return section({
      title: "成员容器",
      subtitle: `${rows.length} 个容器`,
      flush: true,
      children: table,
    });
  }

  function renderDetail() {
    detailHost.replaceChildren();
    if (!detail) {
      detailHost.append(
        emptyState({
          title: "选择一个 Pod",
          body: "在左侧列表中选择 Pod，查看共享端口、Infra 容器与成员容器。",
          icon: "blocks",
        }),
      );
      return;
    }
    const pod = detail;
    const infraId = podInfraId(pod);
    const infraName = (pod.infra && pod.infra.name) || pod.infraName || "—";
    detailHost.append(detailHeader(pod));
    detailHost.append(
      section({
        title: "Pod 属性",
        help: "Pod 由 infra 容器持有共享网络命名空间；成员容器加入后共用该命名空间与端口映射，成员容器数不含 infra。",
        children: metaGrid(
          [
            { label: "Pod ID", value: shortId(pod.id, 16), mono: true, copyText: pod.id },
            { label: "状态", value: badge(statusLabel(pod.state), statusTone(pod.state), { dot: true }) },
            { label: "网络", value: pod.network || "—", mono: true },
            { label: "成员容器数", value: String(podMemberCount(pod)), title: "不含 infra 容器" },
            {
              label: "Infra 容器",
              value: el(
                "span",
                {
                  class: "cm-row",
                  style: { display: "inline-flex", flexWrap: "wrap", gap: "4px", alignItems: "baseline", minWidth: "0" },
                },
                el("span", { class: "cm-mono" }, infraName),
                el("span", { class: "cm-caption cm-mono" }, infraId ? shortId(infraId, 12) : "ID 未知"),
              ),
              copyText: infraId || "",
            },
            { label: "创建时间", value: `${fmtDateTime(pod.createdAt)} · ${fmtRelative(pod.createdAt)}` },
            { label: "CPU", value: pod.cpuPercent !== undefined ? `${pod.cpuPercent}%` : "—" },
            { label: "内存", value: pod.memUsedBytes !== undefined ? fmtBytes(pod.memUsedBytes) : "—" },
          ],
          { compact: true },
        ),
        actions: infraId
          ? [
              linkButton("Infra 容器", `#/containers/${infraId}`, {
                variant: "ghost",
                compact: true,
                icon: "external-link",
              }),
            ]
          : null,
      }),
    );
    detailHost.append(portsSection(pod));
    detailHost.append(membersSection(pod));
  }

  async function loadDetail(id, { silent = false } = {}) {
    const token = (detailToken += 1);
    if (!silent) {
      detail = null;
      split.setDetailOpen(true);
      detailHost.replaceChildren(
        el("div", { class: "cm-loading-host", style: { paddingBlock: "32px" } }, loadingBlock("正在读取 Pod 详情…")),
      );
    }
    try {
      const data = await api.getPod(id);
      if (!alive || token !== detailToken) return;
      detail = data;
      renderDetail();
    } catch (err) {
      if (!alive || token !== detailToken) return;
      detail = null;
      detailHost.replaceChildren(
        errorToStateView(err, {
          onRetry: () => loadDetail(id),
          onOpenSettings: () => ctx.navigate("#/settings"),
        }),
      );
      if (!silent) toast(err && err.message ? err.message : "读取 Pod 详情失败", "danger");
    }
  }

  async function runPodAction(pod, action) {
    if (acting) return;
    acting = true;
    try {
      await api.podAction(pod.id, action);
      if (!alive) return;
      toast(`Pod ${pod.name} 已${POD_ACTION_LABELS[action] || "执行操作"}`, "success");
      await loadPods({ quiet: true });
      ctx.refreshShell?.();
    } catch (err) {
      if (!alive) return;
      toast(err && err.message ? err.message : `Pod ${POD_ACTION_LABELS[action] || "操作"}失败`, "danger");
    } finally {
      acting = false;
    }
  }

  async function requestRemovePod(pod) {
    const count = podMemberCount(pod);
    const confirmed = await confirmDialog({
      title: "删除 Pod",
      message: el(
        "div",
        { class: "cm-stack", style: { gap: "6px" } },
        el(
          "p",
          null,
          count
            ? `删除 Pod ${pod.name} 会同时删除其 infra 容器与 ${count} 个成员容器，容器内可写层的数据将丢失（命名卷数据保留）。`
            : `删除 Pod ${pod.name} 会同时删除其 infra 容器；容器内可写层的数据将丢失（命名卷数据保留）。`,
        ),
        pod.members && pod.members.length
          ? el(
              "p",
              { class: "cm-caption cm-mono cm-truncate", title: pod.members.map((member) => member.name).join("、") },
              `受影响容器：${pod.members.map((member) => member.name).join("、")}`,
            )
          : null,
        el("p", { class: "cm-caption" }, "该操作不可撤销。"),
      ),
      confirmLabel: "删除 Pod",
      danger: true,
    });
    if (!confirmed) return;
    try {
      await api.removePod(pod.id, { force: true });
      if (!alive) return;
      toast(`已删除 Pod ${pod.name}`, "success");
      if (selectedId === pod.id) {
        selectedId = null;
        detail = null;
        split.setDetailOpen(false);
      }
      await loadPods({ quiet: true });
      ctx.refreshShell?.();
    } catch (err) {
      if (!alive) return;
      toast(err && err.message ? err.message : "删除 Pod 失败", "danger");
    }
  }

  // -------------------------------------------------------------------------
  // 新建 Pod
  // -------------------------------------------------------------------------

  function parsePorts(text) {
    const items = String(text || "")
      .split(/[,\n]/)
      .map((item) => item.trim())
      .filter(Boolean);
    const invalid = [];
    for (const item of items) {
      if (!/^((\d{1,3}\.){3}\d{1,3}:)?(\d{1,5}:)?\d{1,5}(\/(tcp|udp|sctp))?$/.test(item)) invalid.push(item);
    }
    return { value: items.join(","), invalid };
  }

  async function openCreateDialog() {
    let networks = [];
    try {
      networks = await api.listNetworks();
      if (!alive) return;
    } catch (err) {
      if (!alive) return;
      toast(err && err.message ? err.message : "读取网络列表失败", "danger");
      return;
    }
    const defaultNetwork = networks.some((network) => network.name === "podman")
      ? "podman"
      : (networks[0] && networks[0].name) || "";

    const nameField = inputField({
      label: "Pod 名称",
      placeholder: "例如 web-pod",
      required: true,
      mono: true,
      className: "is-wide",
      hint: "仅允许字母、数字、下划线、点与连字符；创建后会附加 infra 容器。",
      onInput: () => nameField.setError(""),
    });
    const portsField = inputField({
      label: "端口映射（可选）",
      placeholder: "8080:80, 8443:443",
      mono: true,
      className: "is-wide",
      hint: "格式 宿主端口:容器端口，多个用英文逗号分隔，例如 8080:80。",
      onInput: () => portsField.setError(""),
    });
    const networkField = selectField({
      label: "网络",
      options: networks.map((network) => ({
        value: network.name,
        label: `${network.name} · ${network.driver}${network.builtin ? "（内置）" : ""}`,
      })),
      value: defaultNetwork,
      className: "is-wide",
      hint: "Pod 内所有容器共享该网络命名空间。",
    });

    const errHost = el("div");
    const body = el(
      "div",
      { class: "cm-stack", style: { gap: "10px" } },
      el("div", { class: "cm-field-grid" }, nameField, portsField, networkField),
      errHost,
    );

    const cancelBtn = button("取消", { variant: "secondary" });
    const createBtn = button("创建 Pod", { variant: "primary", icon: "plus" });
    const handle = openTracked({
      title: "新建 Pod",
      help: "创建 Pod 会一并创建 infra 容器来持有共享网络命名空间；端口映射在 Pod 级声明，所有成员容器共享。",
      body,
      wide: true,
      actions: [cancelBtn, createBtn],
    });

    cancelBtn.addEventListener("click", () => handle.close());

    createBtn.addEventListener("click", async () => {
      const name = String(nameField.control.value || "").trim();
      let invalid = false;
      if (!name) {
        nameField.setError("Pod 名称不能为空。");
        invalid = true;
      } else if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) {
        nameField.setError(`Pod 名称 "${name}" 不合法：只能包含字母、数字、_ . -，且不能以符号开头。`);
        invalid = true;
      }
      const ports = parsePorts(portsField.control.value);
      if (ports.invalid.length) {
        portsField.setError(`端口映射 "${ports.invalid[0]}" 不合法，应形如 8080:80 或 80。`);
        invalid = true;
      }
      if (!networkField.control.value) {
        errHost.replaceChildren(feedback("请选择 Pod 使用的网络。", "warning"));
        invalid = true;
      }
      if (invalid) return;
      errHost.replaceChildren();
      buttonBusy(createBtn, true, "创建中");
      try {
        const created = await api.createPod({
          name,
          ports: ports.value,
          network: networkField.control.value,
        });
        if (!alive) return;
        handle.close();
        toast(`已创建 Pod ${created.name}`, "success");
        selectedId = created.id;
        await loadPods({ quiet: true });
        if (selectedId) {
          split.setDetailOpen(true);
          loadDetail(selectedId);
        }
        ctx.refreshShell?.();
      } catch (err) {
        if (!alive) return;
        errHost.replaceChildren(
          feedback(err && err.message ? err.message : "创建 Pod 失败", "danger", {
            title: "创建失败",
            details: err && err.details,
            command: err && err.command,
          }),
        );
      } finally {
        if (createBtn.isConnected) buttonBusy(createBtn, false);
      }
    });
    nameField.control.focus();
  }

  await boot();

  return {
    destroy() {
      alive = false;
      detailToken += 1;
      closeDialogs();
      split.destroy();
      root.replaceChildren();
    },
    focusSearch() {
      const input = toolbarHost.querySelector(".cm-search-input");
      if (input) {
        input.focus({ preventScroll: true });
        try {
          input.select();
        } catch {
          /* ignore */
        }
      }
    },
  };
}

/* ========================================================================== */
/* Quadlet                                                                    */
/* ========================================================================== */

export async function mountQuadlet(root, ctx, route) {
  let alive = true;
  let loading = true;
  let error = null;
  let context = null;
  let units = [];
  let query = "";
  let kindFilter = "all";
  let selectedFilename = null;
  let currentUnit = null;
  let editor = null;
  let saveBtn = null;
  let statusSlot = null;
  let reloadBtn = null;
  let reloading = false;
  let chipEls = [];
  const dialogs = new Set();

  if (ctx.signal) {
    ctx.signal.addEventListener("abort", () => {
      alive = false;
      closeDialogs();
    });
  }

  const toolbarHost = el("div", { style: { flex: "none" } });
  const mainHost = el("div", { style: { display: "flex", flex: "1 1 auto", minWidth: "0", minHeight: "0" } });
  const consoleApi = streamConsole({ title: "systemctl --user daemon-reload", collapsible: true });
  consoleApi.root.hidden = true;
  consoleApi.root.style.minHeight = "0";
  consoleApi.setOpen(false);
  const page = el(
    "div",
    {
      class: "cm-quadlet-view",
      style: { display: "flex", flexDirection: "column", flex: "1 1 auto", minWidth: "0", minHeight: "0", height: "100%" },
    },
    toolbarHost,
    mainHost,
    consoleApi.root,
  );
  root.replaceChildren(page);
  ctx.setTitle?.("Quadlet");

  const tableHost = el("div", { style: { display: "flex", flex: "1 1 auto", minWidth: "0", minHeight: "0" } });
  const listPane = el(
    "div",
    { style: { display: "flex", flexDirection: "column", flex: "1 1 auto", minWidth: "0", minHeight: "0" } },
    tableHost,
  );
  const workbench = el(
    "div",
    {
      class: "cm-quadlet-workbench",
      style: { display: "flex", flexDirection: "column", flex: "1 1 auto", minWidth: "0", minHeight: "0", overflow: "hidden" },
    },
    el(
      "div",
      {
        class: "cm-quadlet-editor-slot",
        style: { display: "flex", flexDirection: "column", flex: "1 1 auto", minWidth: "0", minHeight: "0", gap: "8px", padding: "12px", overflow: "auto" },
      },
    ),
  );
  const workbenchBody = workbench.firstElementChild;
  const split = splitWorkspace({
    listPane,
    detailPane: workbench,
    detailOpen: false,
    detailTitle: "Quadlet 工作台",
  });

  // 宽窗时预先把工作台展开（显示“选择单元”引导），窄窗保持列表优先。
  requestAnimationFrame(() => {
    if (!alive) return;
    if (split.root.dataset.stacked !== "true") split.setDetailOpen(true, { focus: false });
  });

  function closeDialogs() {
    for (const handle of dialogs) {
      try {
        handle.close();
      } catch {
        /* ignore */
      }
    }
    dialogs.clear();
  }

  function openTracked(options) {
    let handle = null;
    handle = openDialog({
      ...options,
      onClose(value) {
        dialogs.delete(handle);
        if (typeof options.onClose === "function") options.onClose(value);
      },
    });
    dialogs.add(handle);
    return handle;
  }

  function kindCounts() {
    const result = { all: units.length };
    for (const kind of QUADLET_KINDS) {
      result[kind] = units.filter((unit) => (unit.kind || unitKind(unit.filename)) === kind).length;
    }
    return result;
  }

  function matchesQuery(unit) {
    const needle = query.trim().toLowerCase();
    if (!needle) return true;
    return [unit.filename, unit.service, unit.path, unit.kind, unit.containerName]
      .filter(Boolean)
      .join(" ")
      .toLowerCase()
      .includes(needle);
  }

  function visibleUnits() {
    const rows = units.filter((unit) => {
      const kind = unit.kind || unitKind(unit.filename);
      if (kindFilter !== "all" && kind !== kindFilter) return false;
      return matchesQuery(unit);
    });
    rows.sort((a, b) => a.filename.localeCompare(b.filename, "zh-Hans-CN", { numeric: true }));
    return rows;
  }

  function unitStatusBadge(unit) {
    const status = unit.status || "inactive";
    return badge(statusLabel(status), statusTone(status), { dot: Boolean(status === "active") });
  }

  function emptyNodeFor() {
    if (!units.length) {
      return stateView({
        kind: "empty",
        title: "还没有 Quadlet 单元",
        message: "Quadlet 把 .container / .network / .volume / .kube 文件转换为 systemd 单元。新建一个单元，编辑后执行 daemon-reload 即可被 systemd 接管。",
        primaryAction: {
          label: "新建单元",
          variant: "primary",
          icon: "plus",
          onClick: () => openNewUnitDialog(),
        },
        secondaryAction: {
          label: "刷新列表",
          icon: "refresh-cw",
          onClick: () => loadQuadlets({ initial: true }),
        },
      });
    }
    return stateView({
      kind: "filter_empty",
      title: "没有匹配的单元",
      message: query
        ? `没有文件名、service 或路径包含「${query.trim()}」的单元。`
        : `当前类型筛选「${UNIT_KIND_LABELS[kindFilter] || kindFilter}」下没有单元。`,
      secondaryAction: {
        label: "清除筛选",
        icon: "x",
        onClick: () => {
          query = "";
          kindFilter = "all";
          paint();
        },
      },
    });
  }

  const columns = [
    {
      key: "filename",
      label: "单元文件",
      render: (unit) => {
        const kind = unit.kind || unitKind(unit.filename);
        const dirty = selectedFilename === unit.filename && editor && editor.isDirty();
        return el(
          "div",
          { class: "cm-stack", style: { gap: "2px", minWidth: "0" } },
          el(
            "div",
            { class: "cm-cell-title" },
            el("span", { class: "cm-cell-name cm-mono", title: unit.filename }, unit.filename),
            badge(`.${kind}`, kindTone(kind), { mono: true }),
            dirty ? badge("未保存", "warning", { dot: true }) : null,
          ),
          el(
            "span",
            { class: "cm-cell-sub cm-mono cm-truncate", title: unit.path || "" },
            unit.path || unit.service || "",
          ),
        );
      },
    },
    {
      key: "status",
      label: "活动状态",
      width: "92px",
      render: (unit) => unitStatusBadge(unit),
    },
    {
      key: "modified",
      label: "修改时间",
      hideBelow: "md",
      render: (unit) => el("span", { title: fmtDateTime(unit.modified) }, fmtRelative(unit.modified)),
    },
  ];

  function tableScrollTop() {
    const wrap = tableHost.querySelector(".cm-table-wrap");
    return wrap ? wrap.scrollTop : 0;
  }

  function renderTable({ keepScroll = false } = {}) {
    const scroll = keepScroll ? tableScrollTop() : 0;
    const rows = visibleUnits();
    const node = compactTable({
      columns,
      rows,
      rowKey: "filename",
      selectedKey: selectedFilename || undefined,
      label: "Quadlet 单元列表",
      onRowClick: (unit) => selectUnit(unit),
      emptyNode: rows.length ? null : emptyNodeFor(),
    });
    tableHost.replaceChildren(node);
    if (scroll) {
      const wrap = tableHost.querySelector(".cm-table-wrap");
      if (wrap) wrap.scrollTop = scroll;
    }
    updateStatusHint();
  }

  function updateStatusHint() {
    const active = units.filter((unit) => unit.status === "active").length;
    ctx.setStatusHint?.(
      `Quadlet ${units.length} 个单元 · active ${active}` +
        (query.trim() || kindFilter !== "all" ? ` · 当前显示 ${visibleUnits().length} 个` : ""),
    );
  }

  function buildToolbar() {
    const counts = kindCounts();
    const reloadButton = button("执行 daemon-reload", {
      variant: "primary",
      icon: "rotate-cw",
      title: "systemctl --user daemon-reload",
      onClick: () => reloadQuadlets(),
    });
    const toolbar = filterToolbar({
      search: {
        placeholder: "搜索单元文件、service 或路径",
        value: query,
        label: "搜索 Quadlet 单元",
        clearable: true,
        onInput(value) {
          query = value;
          renderTable({ keepScroll: true });
        },
        onClear() {
          query = "";
          renderTable({ keepScroll: true });
        },
      },
      chips: filterChipGroup(
        UNIT_KINDS.map((kind) => ({
          id: kind,
          label: UNIT_KIND_LABELS[kind],
          count: counts[kind],
          active: kindFilter === kind,
          onClick: () => applyKind(kind),
        })),
      ),
      actions: [
        button("新建单元", {
          variant: "secondary",
          icon: "plus",
          onClick: () => openNewUnitDialog(),
        }),
        button("", {
          variant: "ghost",
          icon: "refresh-cw",
          ariaLabel: "刷新 Quadlet 列表",
          title: "重新读取 Quadlet 文件",
          onClick: (event) => {
            const btn = event && event.currentTarget;
            if (btn) buttonBusy(btn, true, "");
            loadQuadlets({ quiet: true }).finally(() => {
              if (btn && btn.isConnected) buttonBusy(btn, false);
            });
          },
        }),
        reloadButton,
      ],
    });
    reloadBtn = reloadButton;
    return tuneToolbar(toolbar);
  }

  function applyKind(kind) {
    kindFilter = kind;
    chipEls.forEach((chip, index) => {
      chip.setAttribute("aria-pressed", UNIT_KINDS[index] === kind ? "true" : "false");
    });
    renderTable({ keepScroll: true });
  }

  function paint() {
    toolbarHost.replaceChildren();
    mainHost.replaceChildren();
    if (loading) {
      consoleApi.root.hidden = true;
      mainHost.append(el("div", { class: "cm-loading-host" }, loadingBlock("正在读取 Quadlet 单元…")));
      return;
    }
    if (error) {
      consoleApi.root.hidden = true;
      mainHost.append(
        errorToStateView(error, {
          onRetry: () => boot(),
          onOpenSettings: () => ctx.navigate("#/settings"),
        }),
      );
      return;
    }
    if (!context || !context.capabilities || !context.capabilities.quadlet) {
      consoleApi.root.hidden = true;
      renderUnsupported();
      return;
    }
    const toolbar = buildToolbar();
    chipEls = Array.from(toolbar.querySelectorAll(".cm-filter-chip"));
    toolbarHost.append(toolbar);
    mainHost.append(split.root);
    renderTable();
  }

  function renderUnsupported() {
    const engine = (context && context.engine) || null;
    const podman = podmanEngineOf(context);
    const onlinePodman = podman && podman.status === "online" ? podman : null;
    const message = el(
      "div",
      { class: "cm-stack", style: { gap: "6px" } },
      el(
        "p",
        null,
        `${engine ? `${engine.name} ${engine.version}` : "当前引擎"} 不支持 Quadlet。Quadlet 是 Podman 将 .container/.network/.volume/.kube 文件生成 systemd 单元的机制。`,
      ),
      el("p", { class: "cm-caption" }, "切换到 Podman 引擎后可读取 ~/.config/containers/systemd 下的单元。"),
    );
    const primaryAction = onlinePodman
      ? {
          label: "切换到 Podman 引擎",
          variant: "primary",
          icon: "refresh-cw",
          onClick: async () => {
            try {
              await api.switchEngine(onlinePodman.id);
              if (!alive) return;
              toast("已切换到 Podman 引擎", "success");
              ctx.refreshShell?.();
              await boot();
            } catch (err) {
              if (!alive) return;
              toast(err && err.message ? err.message : "切换引擎失败", "danger");
            }
          },
        }
      : {
          label: "打开设置",
          variant: "primary",
          icon: "settings",
          onClick: () => ctx.navigate("#/settings"),
        };
    mainHost.append(
      stateView({
        kind: "empty",
        title: "当前引擎不支持 Quadlet",
        message,
        primaryAction,
        secondaryAction: {
          label: "重新检测引擎",
          icon: "refresh-cw",
          onClick: () => boot(),
        },
      }),
    );
  }

  async function boot() {
    loading = true;
    error = null;
    context = null;
    units = [];
    selectedFilename = null;
    currentUnit = null;
    editor = null;
    statusSlot = null;
    saveBtn = null;
    paint();
    try {
      context = await api.getEngineContext();
      if (!alive) return;
      if (!context.capabilities || !context.capabilities.quadlet) {
        loading = false;
        paint();
        return;
      }
      await loadQuadlets({ initial: true });
    } catch (err) {
      if (!alive) return;
      loading = false;
      error = err;
      paint();
    }
  }

  async function loadQuadlets({ initial = false, quiet = false } = {}) {
    if (initial) {
      loading = true;
      error = null;
      paint();
    }
    try {
      const list = await api.listQuadlets();
      if (!alive) return;
      units = list;
      loading = false;
      error = null;
      if (selectedFilename && !units.some((unit) => unit.filename === selectedFilename)) {
        selectedFilename = null;
        currentUnit = null;
        editor = null;
        split.setDetailOpen(false);
        renderWorkbench();
      } else if (initial && !selectedFilename && units.length > 0 && (root.clientWidth || window.innerWidth) >= 960) {
        selectedFilename = units[0].filename;
        currentUnit = units[0];
        split.setDetailOpen(true);
        renderWorkbench();
      }
      paint();
      if (!initial && !quiet) toast("Quadlet 单元列表已刷新", "success");
      if (currentUnit && editor && !editor.isDirty()) {
        const fresh = units.find((unit) => unit.filename === currentUnit.filename);
        if (fresh) {
          currentUnit = fresh;
          editor.setBaseline(fresh.content);
        }
      }
    } catch (err) {
      if (!alive) return;
      if (initial) {
        loading = false;
        error = err;
        paint();
        return;
      }
      if (!quiet) toast(err && err.message ? err.message : "刷新 Quadlet 失败", "danger");
    }
  }

  // -------------------------------------------------------------------------
  // 编辑器工作台
  // -------------------------------------------------------------------------

  function renderWorkbench() {
    workbenchBody.replaceChildren();
    statusSlot = null;
    saveBtn = null;
    editor = null;

    if (!currentUnit) {
      const placeholder = el(
        "div",
        { style: { display: "flex", flex: "1 1 auto", minHeight: "0", flexDirection: "column", justifyContent: "center" } },
        emptyState({
          title: "选择一个 Quadlet 单元",
          body: "左侧列表选择单元后，这里会加载 INI 原文；保存后执行 daemon-reload 即可被 systemd 接管。",
          icon: "file-text",
        }),
        el(
          "div",
          { class: "cm-caption", style: { textAlign: "center", paddingBlockEnd: "12px" } },
          "源目录：~/.config/containers/systemd/ · 生成单元：~/.config/systemd/user/",
        ),
      );
      workbenchBody.append(placeholder);
      return;
    }

    const unit = currentUnit;
    const kind = unit.kind || unitKind(unit.filename);
    saveBtn = button("保存", { variant: "primary", icon: "save", compact: true, disabled: true });
    saveBtn.addEventListener("click", () => saveUnit());

    statusSlot = el("span", { class: "cm-row", style: { gap: "4px" } }, unitStatusBadge(unit));

    const head = el(
      "div",
      { class: "cm-detail-header", style: { margin: "-12px -12px 0", marginBlockEnd: "0", padding: "10px 12px" } },
      el(
        "div",
        { class: "cm-detail-header-row" },
        split.root.dataset.stacked === "true"
          ? null
          : el("h2", { class: "cm-detail-title cm-mono", style: { fontSize: "0.9375rem" } }, unit.filename),
        badge(`.${kind}`, kindTone(kind), { mono: true }),
        helpTip(
          "源文件位于 ~/.config/containers/systemd/；执行 daemon-reload 时 systemd-generator 按文件名生成 .service 到 ~/.config/systemd/user/。",
          "Quadlet 机制",
        ),
        statusSlot,
      ),
      el(
        "div",
        {
          class: "cm-detail-sub cm-mono",
          title: unit.path || "",
          style: { minWidth: "0", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
        },
        unit.path || "~/.config/containers/systemd/",
      ),
      el(
        "div",
        { class: "cm-detail-actions", style: { justifyContent: "space-between" } },
        el(
          "div",
          { class: "cm-row", style: { gap: "4px" } },
          saveBtn,
          button("恢复", {
            variant: "ghost",
            icon: "rotate-cw",
            compact: true,
            title: "丢弃未保存修改，恢复到上次保存的内容",
            onClick: () => {
              if (!editor) return;
              if (!editor.isDirty()) {
                toast("没有未保存的修改", "info");
                return;
              }
              editor.setValue(editor.getBaseline());
              updateDirtyState();
              toast("已恢复为上次保存的内容", "info");
            },
          }),
        ),
        copyButtonFor(unit.path || ""),
      ),
    );

    const metaRow = el(
      "div",
      { class: "cm-caption", style: { display: "flex", flexWrap: "wrap", gap: "6px 12px" } },
      el("span", null, "生成单元："),
      el("span", { class: "cm-mono" }, unit.service || "—"),
    );

    const editorHost = el(
      "div",
      { style: { display: "flex", flexDirection: "column", flex: "1 1 auto", minHeight: "220px", minWidth: "0" } },
    );
    editor = codeEditor({
      value: unit.content,
      baseline: unit.content,
      language: kind,
      ariaLabel: `${unit.filename} Quadlet 内容`,
      onChange: () => updateDirtyState(),
      onDiff: (current, base) => ({
        title: `差异 · ${unit.filename}`,
        before: base,
        after: current,
      }),
    });
    editor.root.style.flex = "1 1 auto";
    editor.root.style.minHeight = "0";
    editorHost.append(editor.root);

    workbenchBody.append(head, metaRow, editorHost);
    updateDirtyState();
    split.setDetailOpen(true);
  }

  function copyButtonFor(text) {
    const btn = button("", {
      variant: "ghost",
      icon: "copy",
      compact: true,
      ariaLabel: "复制单元路径",
      title: "复制单元路径",
      disabled: !text,
    });
    btn.addEventListener("click", async () => {
      try {
        if (!navigator.clipboard) throw new Error("clipboard unavailable");
        await navigator.clipboard.writeText(text);
        toast("已复制单元路径", "success");
      } catch {
        toast("复制失败，请手动选择文本", "danger");
      }
    });
    return btn;
  }

  function updateDirtyState() {
    if (saveBtn) saveBtn.disabled = !editor || !editor.isDirty();
  }

  function confirmDiscard(nextFilename) {
    return confirmDialog({
      title: "有未保存的修改",
      message: nextFilename
        ? `切换到 ${nextFilename} 会丢弃对 ${currentUnit.filename} 的未保存修改。`
        : `离开 Quadlet 视图会丢弃对 ${currentUnit.filename} 的未保存修改。`,
      confirmLabel: "放弃修改",
      cancelLabel: "继续编辑",
      danger: true,
    });
  }

  async function selectUnit(unit, { skipDirtyCheck = false } = {}) {
    if (!unit) return;
    if (!skipDirtyCheck && editor && currentUnit && editor.isDirty() && unit.filename !== currentUnit.filename) {
      const discard = await confirmDiscard(unit.filename);
      if (!discard) return;
    }
    selectedFilename = unit.filename;
    currentUnit = unit;
    split.setDetailOpen(true);
    split.setDetailTitle(unit.filename);
    renderTable({ keepScroll: true });
    renderWorkbench();
  }

  async function saveUnit() {
    if (!editor || !currentUnit) return;
    const content = editor.getValue();
    buttonBusy(saveBtn, true, "保存中");
    try {
      const updated = await api.saveQuadlet(currentUnit.filename, content);
      if (!alive) return;
      const index = units.findIndex((unit) => unit.filename === updated.filename);
      if (index >= 0) units[index] = updated;
      else units.push(updated);
      currentUnit = updated;
      editor.setBaseline(updated.content);
      if (statusSlot) statusSlot.replaceChildren(unitStatusBadge(updated));
      editor.setDiagnostics({ ok: true, errors: [], warnings: [] });
      renderTable({ keepScroll: true });
      updateDirtyState();
      toast(`已保存 ${updated.filename}`, "success");
      ctx.refreshShell?.();
    } catch (err) {
      if (!alive) return;
      if (editor) {
        editor.setDiagnostics({
          ok: false,
          errors: [{ line: null, message: `${err && err.message ? err.message : "保存失败"}${err && err.details ? ` — ${err.details}` : ""}` }],
          warnings: [],
        });
      }
      toast(err && err.message ? err.message : "保存 Quadlet 失败", "danger");
    } finally {
      if (saveBtn && saveBtn.isConnected) buttonBusy(saveBtn, false);
      updateDirtyState();
    }
  }

  function updateUnitStatuses(nextUnits) {
    units = nextUnits;
    renderTable({ keepScroll: true });
    if (currentUnit) {
      const fresh = units.find((unit) => unit.filename === currentUnit.filename);
      if (fresh) {
        currentUnit = fresh;
        if (statusSlot) statusSlot.replaceChildren(unitStatusBadge(fresh));
      }
    }
  }

  async function reloadQuadlets() {
    if (reloading) return;
    reloading = true;
    if (reloadBtn) buttonBusy(reloadBtn, true, "重载中");
    consoleApi.root.hidden = false;
    consoleApi.root.style.minHeight = "120px";
    consoleApi.start("systemctl --user daemon-reload");
    consoleApi.setOpen(true);
    consoleApi.append("$ systemctl --user daemon-reload", "muted");
    try {
      const res = await api.reloadQuadlets();
      if (!alive) return;
      const lines = String(res.output || "").split(/\r?\n/);
      for (const line of lines) {
        if (!line.trim()) continue;
        const text = line.replace(/^>\s*/, "");
        consoleApi.append(text, line.startsWith(">") ? "info" : "muted");
      }
      consoleApi.finish(Boolean(res.ok), `已应用 ${res.units ? res.units.length : units.length} 个 Quadlet 单元`);
      if (Array.isArray(res.units)) updateUnitStatuses(res.units);
      toast("Quadlet 单元已重载", "success");
      ctx.refreshShell?.();
    } catch (err) {
      if (!alive) return;
      consoleApi.append(err && err.message ? err.message : "daemon-reload 执行失败", "error");
      if (err && err.details) consoleApi.append(String(err.details), "muted");
      if (err && err.command) consoleApi.append(`$ ${err.command}`, "muted");
      consoleApi.finish(false, "daemon-reload 执行失败");
      toast(err && err.message ? err.message : "daemon-reload 执行失败", "danger");
    } finally {
      reloading = false;
      if (reloadBtn && reloadBtn.isConnected) buttonBusy(reloadBtn, false);
    }
  }

  // -------------------------------------------------------------------------
  // 新建单元
  // -------------------------------------------------------------------------

  function openNewUnitDialog() {
    const nameField = inputField({
      label: "单元文件名",
      placeholder: "例如 demo.container",
      required: true,
      mono: true,
      className: "is-wide",
      hint: "支持 .container / .network / .volume / .kube 后缀；文件名即 systemd 单元名的基础。",
      onInput: () => nameField.setError(""),
    });
    const errHost = el("div");
    const body = el(
      "div",
      { class: "cm-stack", style: { gap: "10px" } },
      el("div", { class: "cm-field-grid" }, nameField),
      errHost,
    );

    const cancelBtn = button("取消", { variant: "secondary" });
    const createBtn = button("创建并编辑", { variant: "primary", icon: "plus" });
    const handle = openTracked({
      title: "新建 Quadlet 单元",
      help: "按扩展名写入对应 [Container] / [Network] / [Volume] / [Kube] 段模板，保存到 ~/.config/containers/systemd/；执行 daemon-reload 后才会生效。",
      body,
      wide: true,
      actions: [cancelBtn, createBtn],
    });

    cancelBtn.addEventListener("click", () => handle.close());

    createBtn.addEventListener("click", async () => {
      const filename = String(nameField.control.value || "").trim();
      if (!filename) {
        nameField.setError("请输入单元文件名，例如 demo.container。");
        return;
      }
      const match = /^([a-z0-9][a-z0-9.-]*)\.(container|network|volume|kube)$/i.exec(filename);
      if (!match) {
        nameField.setError("文件名不合法：应为小写字母/数字开头，并以 .container/.network/.volume/.kube 结尾。");
        return;
      }
      if (units.some((unit) => unit.filename === filename)) {
        nameField.setError(`单元 ${filename} 已存在，请在左侧列表中选择编辑。`);
        return;
      }
      const kind = match[2].toLowerCase();
      errHost.replaceChildren();
      buttonBusy(createBtn, true, "创建中");
      try {
        const created = await api.saveQuadlet(filename, templateForUnit(filename, kind));
        if (!alive) return;
        handle.close();
        units = units.slice();
        const index = units.findIndex((unit) => unit.filename === created.filename);
        if (index >= 0) units[index] = created;
        else units.push(created);
        toast(`已创建 ${created.filename}`, "success");
        paint();
        await selectUnit(created, { skipDirtyCheck: true });
        ctx.refreshShell?.();
      } catch (err) {
        if (!alive) return;
        errHost.replaceChildren(
          feedback(err && err.message ? err.message : "创建 Quadlet 失败", "danger", {
            title: "创建失败",
            details: err && err.details,
            command: err && err.command,
          }),
        );
      } finally {
        if (createBtn.isConnected) buttonBusy(createBtn, false);
      }
    });
    nameField.control.focus();
  }

  await boot();
  renderWorkbench();

  return {
    destroy() {
      alive = false;
      closeDialogs();
      split.destroy();
      editor = null;
      saveBtn = null;
      statusSlot = null;
      root.replaceChildren();
    },
    async beforeLeave() {
      if (!editor || !currentUnit || !editor.isDirty()) return true;
      return confirmDiscard("");
    },
    focusSearch() {
      const input = toolbarHost.querySelector(".cm-search-input");
      if (input) {
        input.focus({ preventScroll: true });
        try {
          input.select();
        } catch {
          /* ignore */
        }
      }
    },
  };
}
