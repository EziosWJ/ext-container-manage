/**
 * web/views/networks.js — 网络视图
 *
 * 列表 + 右侧检查器（splitWorkspace）：网络属性、关联容器与断开连接。
 * 无后台轮询；详情按用户选中一次性拉取。
 */
import api from "../api.js";
import {
  badge,
  button,
  buttonBusy,
  chips,
  compactTable,
  confirmDialog,
  el,
  emptyState,
  errorToStateView,
  feedback,
  filterToolbar,
  helpTip,
  inputField,
  loadingBlock,
  metaGrid,
  openDialog,
  section,
  selectField,
  splitWorkspace,
  stateView,
  switchField,
  toast,
} from "../components.js";
import { fmtDateTime, fmtRelative, shortId, statusLabel, statusTone } from "../format.js";

const DRIVERS = ["all", "bridge", "host", "macvlan", "overlay"];
const DRIVER_LABELS = { all: "全部", bridge: "bridge", host: "host", macvlan: "macvlan", overlay: "overlay" };
const CREATE_DRIVERS = [
  { value: "bridge", label: "bridge（默认桥接）" },
  { value: "macvlan", label: "macvlan（需要子网 / 网关）" },
  { value: "overlay", label: "overlay（Swarm / 多主机）" },
];

function dash(value) {
  return value === null || value === undefined || value === "" ? "—" : value;
}

function isBuiltin(network) {
  return Boolean(network.builtin) || ["bridge", "host", "none", "podman"].includes(network.name);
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

export async function mount(root, ctx, route) {
  let alive = true;
  let loading = true;
  let error = null;
  let networks = [];
  let query = "";
  let driver = "all";
  let selectedId = null;
  let detail = null;
  let detailLoading = false;
  let detailError = null;
  let detailToken = 0;
  let sort = { key: "name", dir: "asc" };
  let chipEls = [];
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
      class: "cm-networks-view",
      style: { display: "flex", flexDirection: "column", flex: "1 1 auto", minWidth: "0", minHeight: "0", height: "100%" },
    },
    toolbarHost,
    mainHost,
  );
  root.replaceChildren(page);
  ctx.setTitle?.("网络");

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
    onCloseDetail() {
      // 窄窗返回列表：保留选中行，重新点开即可恢复检查器。
    },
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

  function driverCounts() {
    const result = { all: networks.length };
    for (const id of DRIVERS.slice(1)) result[id] = networks.filter((n) => n.driver === id).length;
    return result;
  }

  function matchesQuery(network) {
    const needle = query.trim().toLowerCase();
    if (!needle) return true;
    return [network.name, network.driver, network.id, network.shortId, network.subnet, network.gateway]
      .filter(Boolean)
      .join(" ")
      .toLowerCase()
      .includes(needle);
  }

  function visibleNetworks() {
    const rows = networks.filter((network) => {
      if (driver !== "all" && network.driver !== driver) return false;
      return matchesQuery(network);
    });
    const dir = sort.dir === "desc" ? -1 : 1;
    const valueOf = (network) => {
      switch (sort.key) {
        case "driver":
          return network.driver || "";
        case "subnet":
          return network.subnet || "";
        case "containers":
          return network.containerCount || 0;
        case "scope":
          return network.scope || "";
        case "name":
        default:
          return network.name || "";
      }
    };
    rows.sort((a, b) => {
      const va = valueOf(a);
      const vb = valueOf(b);
      if (typeof va === "number" && typeof vb === "number") return (va - vb) * dir;
      return String(va).localeCompare(String(vb), "zh-Hans-CN", { numeric: true }) * dir;
    });
    return rows;
  }

  function nameCell(network) {
    const builtin = isBuiltin(network);
    return el(
      "div",
      { class: "cm-cell-title" },
      el("span", { class: "cm-cell-name cm-mono", title: network.name }, network.name),
      builtin ? badge("内置", "info", { title: "引擎内置网络，不可删除" }) : null,
      network.internal ? badge("internal", "neutral", { mono: true, title: "仅内部网络：没有对外网关" }) : null,
    );
  }

  function actionsCell(network) {
    const builtin = isBuiltin(network);
    const deleteBtn = button("", {
      variant: "danger-ghost",
      icon: "trash",
      compact: true,
      disabled: builtin,
      ariaLabel: builtin ? `${network.name} 是内置网络，不可删除` : `删除网络 ${network.name}`,
      title: builtin ? "内置网络不可删除" : `删除网络 ${network.name}`,
      onClick: () => requestRemove(network),
    });
    return el(
      "div",
      { class: "cm-row", style: { justifyContent: "flex-end", gap: "2px" } },
      button("", {
        variant: "ghost",
        icon: "eye",
        compact: true,
        ariaLabel: `查看网络 ${network.name} 的详情`,
        title: "查看详情",
        onClick: () => selectNetwork(network.id),
      }),
      deleteBtn,
    );
  }

  function emptyNodeFor() {
    if (!networks.length) {
      return stateView({
        kind: "empty",
        title: "还没有网络",
        message: "当前引擎只有内置网络。创建一个自定义网络，把需要互通的容器放进去。",
        primaryAction: {
          label: "新建网络",
          variant: "primary",
          icon: "plus",
          onClick: () => openCreateDialog(),
        },
        secondaryAction: {
          label: "刷新列表",
          icon: "refresh-cw",
          onClick: () => loadNetworks({ initial: true }),
        },
      });
    }
    return stateView({
      kind: "filter_empty",
      title: "没有匹配的网络",
      message: query
        ? `没有名称、驱动、子网或 ID 包含「${query}」的网络。`
        : `当前驱动筛选「${DRIVER_LABELS[driver] || driver}」下没有网络。`,
      secondaryAction: {
        label: "清除筛选",
        icon: "x",
        onClick: () => {
          query = "";
          driver = "all";
          paint();
        },
      },
    });
  }

  const columns = [
    {
      key: "name",
      label: "网络名称",
      render: (network) => nameCell(network),
      sortable: true,
    },
    {
      key: "driver",
      label: "驱动",
      width: "96px",
      sortable: true,
      render: (network) => badge(network.driver || "—", "neutral", { mono: true }),
    },
    {
      key: "subnet",
      label: "子网",
      mono: true,
      hideBelow: "md",
      render: (network) =>
        network.subnet
          ? el("span", { class: "cm-mono", title: network.subnet }, network.subnet)
          : el("span", { class: "cm-muted" }, "—"),
    },
    {
      key: "gateway",
      label: "网关",
      mono: true,
      hideBelow: "md",
      render: (network) =>
        network.gateway
          ? el("span", { class: "cm-mono" }, network.gateway)
          : el("span", { class: "cm-muted" }, "—"),
    },
    {
      key: "scope",
      label: "作用域",
      hideBelow: "sm",
      width: "84px",
      render: (network) => dash(network.scope),
    },
    {
      key: "containers",
      label: "关联容器",
      align: "right",
      width: "92px",
      sortable: true,
      render: (network) => {
        const count = network.containerCount || 0;
        if (!count) return el("span", { class: "cm-muted cm-num" }, "0");
        return button(String(count), {
          variant: "ghost",
          compact: true,
          className: "cm-num",
          title: `查看连接到此网络的 ${count} 个容器`,
          ariaLabel: `查看网络 ${network.name} 的关联容器`,
          onClick: () => selectNetwork(network.id),
        });
      },
    },
    {
      key: "actions",
      label: "操作",
      width: "84px",
      sortable: false,
      render: (network) => actionsCell(network),
    },
  ];

  function tableScrollTop() {
    const wrap = tableHost.querySelector(".cm-table-wrap");
    return wrap ? wrap.scrollTop : 0;
  }

  function renderTable({ keepScroll = false } = {}) {
    const scroll = keepScroll ? tableScrollTop() : 0;
    const rows = visibleNetworks();
    const node = compactTable({
      columns,
      rows,
      rowKey: "id",
      selectedKey: selectedId || undefined,
      label: "网络列表",
      sortBy: sort.key,
      sortDir: sort.dir,
      onSort(key, dir) {
        sort = { key, dir };
        renderTable({ keepScroll: true });
      },
      onRowClick: (network) => selectNetwork(network.id),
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
    const custom = networks.filter((network) => !isBuiltin(network)).length;
    ctx.setStatusHint?.(
      `${networks.length} 个网络 · 自定义 ${custom} 个` +
        (query || driver !== "all" ? ` · 当前显示 ${visibleNetworks().length} 个` : ""),
    );
  }

  function buildToolbar() {
    const counts = driverCounts();
    const toolbar = filterToolbar({
      search: {
        placeholder: "搜索网络名称、驱动、子网或 ID",
        value: query,
        label: "搜索网络",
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
        DRIVERS.map((id) => ({
          id,
          label: DRIVER_LABELS[id],
          count: counts[id],
          active: driver === id,
          onClick: () => applyDriver(id),
        })),
      ),
      actions: [
        button("新建网络", {
          variant: "primary",
          icon: "plus",
          onClick: () => openCreateDialog(),
        }),
        button("", {
          variant: "ghost",
          icon: "refresh-cw",
          ariaLabel: "刷新网络列表",
          title: "刷新网络列表",
          onClick: (event) => {
            const btn = event && event.currentTarget;
            if (btn) buttonBusy(btn, true, "");
            loadNetworks({ quiet: true }).finally(() => {
              if (btn && btn.isConnected) buttonBusy(btn, false);
            });
          },
        }),
      ],
    });
    return tuneToolbar(toolbar);
  }

  function applyDriver(id) {
    driver = id;
    chipEls.forEach((chip, index) => {
      chip.setAttribute("aria-pressed", DRIVERS[index] === id ? "true" : "false");
    });
    renderTable({ keepScroll: true });
  }

  function paint() {
    toolbarHost.replaceChildren();
    mainHost.replaceChildren();
    if (loading) {
      mainHost.append(el("div", { class: "cm-loading-host" }, loadingBlock("正在读取网络列表…")));
      return;
    }
    if (error) {
      mainHost.append(
        errorToStateView(error, {
          onRetry: () => loadNetworks({ initial: true }),
          onOpenSettings: () => ctx.navigate("#/settings"),
        }),
      );
      return;
    }
    const toolbar = buildToolbar();
    chipEls = Array.from(toolbar.querySelectorAll(".cm-filter-chip"));
    toolbarHost.append(toolbar);
    mainHost.append(split.root);
    renderTable();
  }

  async function loadNetworks({ initial = false, quiet = false } = {}) {
    if (initial) {
      loading = true;
      error = null;
      paint();
    }
    try {
      const list = await api.listNetworks();
      if (!alive) return;
      networks = list;
      loading = false;
      error = null;
      if (selectedId && !networks.some((network) => network.id === selectedId)) {
        selectedId = null;
        detail = null;
        split.setDetailOpen(false);
      }
      paint();
      if (!initial && !quiet) toast("网络列表已刷新", "success");
      if (selectedId) loadDetail(selectedId, { silent: true });
    } catch (err) {
      if (!alive) return;
      if (initial) {
        loading = false;
        error = err;
        paint();
        return;
      }
      if (!quiet) toast(err && err.message ? err.message : "刷新网络失败", "danger");
    }
  }

  // -------------------------------------------------------------------------
  // 详情检查器
  // -------------------------------------------------------------------------

  function selectNetwork(id) {
    selectedId = id;
    const summary = networks.find((network) => network.id === id);
    split.setDetailOpen(true);
    split.setDetailTitle(summary ? summary.name : "");
    renderTable({ keepScroll: true });
    loadDetail(id);
  }

  function detailHeader(network) {
    const builtin = isBuiltin(network);
    const stacked = split.root.dataset.stacked === "true";
    const deleteBtn = button("删除网络", {
      variant: "danger-ghost",
      icon: "trash",
      compact: true,
      disabled: builtin,
      title: builtin ? "内置网络不可删除" : "删除此网络",
      onClick: () => requestRemove(network),
    });
    const closeBtn = button("", {
      variant: "ghost",
      icon: "x",
      compact: true,
      className: "cm-detail-close",
      ariaLabel: "关闭网络详情",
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
        stacked ? null : el("h2", { class: "cm-detail-title cm-mono" }, network.name),
        isBuiltin(network) ? badge("内置网络", "info", { dot: true }) : badge("自定义", "neutral"),
        isBuiltin(network)
          ? helpTip(
              "bridge / host / none / podman 由引擎内置创建，不可删除，其 IPAM 配置只读。",
              "内置网络",
            )
          : null,
        network.internal ? badge("internal", "neutral") : null,
        closeBtn,
      ),
      el("div", { class: "cm-detail-sub" }, `${network.driver} · ${shortId(network.id, 16)} · ${network.scope || "local"}`),
      el(
        "div",
        { class: "cm-detail-actions" },
        button("刷新详情", {
          variant: "ghost",
          icon: "refresh-cw",
          compact: true,
          onClick: () => loadDetail(network.id),
        }),
        deleteBtn,
      ),
    );
  }

  function containersSection(network) {
    const rows = Array.isArray(network.containers) ? network.containers : [];
    const table =
      rows.length === 0
        ? emptyState({
            title: "暂无容器连接",
            body: "把容器连接到该网络后，它们会显示在这里，并附带分配到的 IPv4 地址。",
            icon: "network",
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
                  ),
              },
              {
                key: "ipv4",
                label: "IPv4",
                mono: true,
                render: (row) => (row.ipv4 ? row.ipv4 : el("span", { class: "cm-muted" }, "—")),
              },
              {
                key: "state",
                label: "状态",
                width: "88px",
                render: (row) => badge(statusLabel(row.state), statusTone(row.state), { dot: true }),
              },
              {
                key: "actions",
                label: "操作",
                width: "148px",
                render: (row) =>
                  el(
                    "div",
                    { class: "cm-row", style: { justifyContent: "flex-end", gap: "2px" } },
                    button("", {
                      variant: "ghost",
                      compact: true,
                      icon: "eye",
                      title: `查看容器 ${row.name} 详情`,
                      ariaLabel: `查看容器 ${row.name} 详情`,
                      onClick: () => ctx.navigate(`#/containers/${row.id}`),
                    }),
                    button("断开", {
                      variant: "danger-ghost",
                      compact: true,
                      icon: "unlink",
                      title: `断开 ${row.name} 与此网络的连接`,
                      ariaLabel: `断开容器 ${row.name} 与网络 ${network.name} 的连接`,
                      onClick: () => requestDisconnect(network, row),
                    }),
                  ),
              },
            ],
            rows,
            rowKey: "id",
            label: `网络 ${network.name} 的关联容器`,
          });
    return section({
      title: "关联容器",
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
          title: "选择一个网络",
          body: "在左侧列表中选择网络，查看子网、网关与关联容器。",
          icon: "network",
        }),
      );
      return;
    }
    const network = detail;
    detailHost.append(detailHeader(network));

    const labels = Object.entries(network.labels || {});
    const metaItems = [
      { label: "网络 ID", value: shortId(network.id, 16), mono: true, copyText: network.id },
      { label: "驱动", value: badge(network.driver || "—", "neutral", { mono: true }) },
      { label: "子网", value: network.subnet || "—", mono: true },
      { label: "网关", value: network.gateway || "—", mono: true },
      { label: "仅内部网络", value: badge(network.internal ? "是" : "否", network.internal ? "warning" : "neutral") },
      { label: "作用域", value: network.scope || "—" },
      { label: "创建时间", value: `${fmtDateTime(network.created)} · ${fmtRelative(network.created)}` },
      { label: "关联容器", value: String((network.containers || []).length) },
    ];
    if (labels.length) {
      metaItems.push({
        label: "标签",
        value: chips(labels.map(([key, value]) => `${key}=${value}`), { limit: 4, mono: true }),
      });
    }

    detailHost.append(
      section({
        title: "网络属性",
        help: "仅内部网络不提供对外网关，未接入该网络的容器无法访问外网。",
        children: metaGrid(metaItems, { compact: true }),
      }),
    );
    detailHost.append(containersSection(network));
  }

  function renderDetailLoading() {
    detailHost.replaceChildren(
      el("div", { class: "cm-loading-host", style: { paddingBlock: "32px" } }, loadingBlock("正在读取网络详情…")),
    );
  }

  async function loadDetail(id, { silent = false } = {}) {
    const token = (detailToken += 1);
    if (!silent) {
      detailLoading = true;
      detailError = null;
      detail = null;
      split.setDetailOpen(true);
      renderDetailLoading();
    } else {
      detailLoading = true;
    }
    try {
      const data = await api.getNetwork(id);
      if (!alive || token !== detailToken) return;
      detail = data;
      detailLoading = false;
      detailError = null;
      renderDetail();
    } catch (err) {
      if (!alive || token !== detailToken) return;
      detailLoading = false;
      detail = null;
      detailError = err;
      detailHost.replaceChildren(
        errorToStateView(err, {
          onRetry: () => loadDetail(id),
          onOpenSettings: () => ctx.navigate("#/settings"),
        }),
      );
      if (!silent) toast(err && err.message ? err.message : "读取网络详情失败", "danger");
    }
  }

  // -------------------------------------------------------------------------
  // 删除 / 断开连接
  // -------------------------------------------------------------------------

  async function requestRemove(network) {
    if (isBuiltin(network)) {
      toast("内置网络不可删除", "warning");
      return;
    }
    const attached = network.containerCount || 0;
    const confirmed = await confirmDialog({
      title: "删除网络",
      message: attached
        ? `网络 ${network.name} 仍有 ${attached} 个容器连接。删除会被引擎拒绝，请先在检查器中逐个断开连接。`
        : `确定删除网络 ${network.name}？依赖该网络名称的 Compose 文件将无法直接重新启动。`,
      confirmLabel: attached ? "仍然尝试" : "删除",
      danger: true,
    });
    if (!confirmed) return;
    try {
      await api.removeNetwork(network.id);
      if (!alive) return;
      toast(`已删除网络 ${network.name}`, "success");
      selectedId = null;
      detail = null;
      split.setDetailOpen(false);
      await loadNetworks({ quiet: true });
      ctx.refreshShell?.();
    } catch (err) {
      if (!alive) return;
      toast(err && err.message ? err.message : "删除网络失败", "danger");
      if (detailHost && selectedId === network.id) {
        detailHost.prepend(
          feedback(err && err.message ? err.message : "删除网络失败", "danger", {
            title: "无法删除网络",
            details: err && err.details,
            command: err && err.command,
          }),
        );
      }
    }
  }

  async function requestDisconnect(network, container) {
    const confirmed = await confirmDialog({
      title: "断开网络连接",
      message: `将容器 ${container.name} 从网络 ${network.name} 断开？容器内的其它网络连接不受影响。`,
      confirmLabel: "断开连接",
      danger: true,
    });
    if (!confirmed) return;
    try {
      await api.disconnectContainerFromNetwork(network.id, container.id);
      if (!alive) return;
      toast(`已断开 ${container.name} 与 ${network.name}`, "success");
      await loadNetworks({ quiet: true });
      ctx.refreshShell?.();
    } catch (err) {
      if (!alive) return;
      toast(err && err.message ? err.message : "断开连接失败", "danger");
    }
  }

  // -------------------------------------------------------------------------
  // 新建网络
  // -------------------------------------------------------------------------

  function openCreateDialog() {
    const nameField = inputField({
      label: "网络名称",
      placeholder: "例如 edge-net",
      required: true,
      className: "is-wide",
      mono: true,
      hint: "仅允许字母、数字、下划线、点与连字符，且以字母或数字开头。",
      onInput: () => nameField.setError(""),
    });
    const driverField = selectField({
      label: "驱动",
      options: CREATE_DRIVERS,
      value: "bridge",
      hint: "macvlan 需要与宿主网段一致的子网；overlay 用于 Swarm 或多主机。",
    });
    const subnetField = inputField({
      label: "子网 CIDR（可选）",
      placeholder: "10.20.0.0/24",
      mono: true,
      hint: "留空由引擎自动分配，例如 10.20.0.0/24。",
      onInput: () => subnetField.setError(""),
    });
    const gatewayField = inputField({
      label: "网关（可选）",
      placeholder: "10.20.0.1",
      mono: true,
      hint: "留空时默认取子网的第一个地址（如 10.20.0.1）。",
      onInput: () => gatewayField.setError(""),
    });
    const internalField = switchField({
      label: "仅内部网络（Internal）",
      checked: false,
      className: "is-wide",
      hint: "开启后，未显式连接该网络的容器无法访问外网。",
    });

    const errHost = el("div");
    const body = el(
      "div",
      { class: "cm-stack", style: { gap: "10px" } },
      el(
        "div",
        { class: "cm-field-grid" },
        nameField,
        el("div", { class: "cm-stack" }, driverField),
        el("div", { class: "cm-stack" }, subnetField),
        el("div", { class: "cm-stack" }, gatewayField),
      ),
      internalField,
      errHost,
    );

    const cancelBtn = button("取消", { variant: "secondary" });
    const createBtn = button("创建网络", { variant: "primary", icon: "plus" });
    const handle = openTracked({
      title: "新建网络",
      help: "bridge：NAT 桥接，容器经宿主出网；macvlan：容器直连宿主网段，需匹配子网与网关；overlay：跨主机（Swarm）。",
      body,
      wide: true,
      actions: [cancelBtn, createBtn],
    });

    cancelBtn.addEventListener("click", () => handle.close());

    createBtn.addEventListener("click", async () => {
      const name = String(nameField.control.value || "").trim();
      const subnet = String(subnetField.control.value || "").trim();
      const gateway = String(gatewayField.control.value || "").trim();
      let invalid = false;
      if (!name) {
        nameField.setError("网络名称不能为空。");
        invalid = true;
      } else if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) {
        nameField.setError(`名称 "${name}" 不合法：只能包含字母、数字、_ . -，且不能以符号开头。`);
        invalid = true;
      }
      if (subnet && !/^(\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/.test(subnet)) {
        subnetField.setError(`"${subnet}" 不是合法 CIDR，例如 10.20.0.0/24。`);
        invalid = true;
      }
      if (gateway && !/^(\d{1,3}\.){3}\d{1,3}$/.test(gateway)) {
        gatewayField.setError(`"${gateway}" 不是合法 IPv4 地址。`);
        invalid = true;
      }
      if (invalid) return;
      errHost.replaceChildren();
      buttonBusy(createBtn, true, "创建中");
      try {
        const created = await api.createNetwork({
          name,
          driver: driverField.control.value,
          subnet: subnet || "",
          gateway: gateway || "",
          internal: Boolean(internalField.control.checked),
        });
        if (!alive) return;
        handle.close();
        toast(`已创建网络 ${created.name}`, "success");
        selectedId = created.id;
        await loadNetworks({ quiet: true });
        if (selectedId) {
          split.setDetailOpen(true);
          loadDetail(selectedId);
        }
        ctx.refreshShell?.();
      } catch (err) {
        if (!alive) return;
        errHost.replaceChildren(
          feedback(err && err.message ? err.message : "创建网络失败", "danger", {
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

  // -------------------------------------------------------------------------
  // 生命周期
  // -------------------------------------------------------------------------

  await loadNetworks({ initial: true });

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
