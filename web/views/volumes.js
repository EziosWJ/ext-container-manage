/**
 * web/views/volumes.js — 存储卷视图
 *
 * 列表 + 右侧检查器（splitWorkspace）：卷属性、Labels、关联容器与容器内挂载点。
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
  icon,
  inputField,
  loadingBlock,
  metaGrid,
  openDialog,
  section,
  selectField,
  splitWorkspace,
  stateView,
  toast,
} from "../components.js";
import { fmtBytes, fmtDateTime, fmtRelative } from "../format.js";

const FILTERS = [
  { id: "all", label: "全部" },
  { id: "in-use", label: "使用中" },
  { id: "unused", label: "未使用" },
];

const DRIVERS = [
  { value: "local", label: "local（本地目录）" },
  { value: "nfs", label: "nfs（网络文件系统）" },
  { value: "tmpfs", label: "tmpfs（内存临时卷）" },
];

function dash(value) {
  return value === null || value === undefined || value === "" ? "—" : value;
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
  let volumes = [];
  let query = "";
  let filter = "all";
  let selectedName = null;
  let detail = null;
  let detailLoading = false;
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
      class: "cm-volumes-view",
      style: { display: "flex", flexDirection: "column", flex: "1 1 auto", minWidth: "0", minHeight: "0", height: "100%" },
    },
    toolbarHost,
    mainHost,
  );
  root.replaceChildren(page);
  ctx.setTitle?.("存储卷");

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

  function counts() {
    return {
      all: volumes.length,
      "in-use": volumes.filter((volume) => !volume.unused).length,
      unused: volumes.filter((volume) => volume.unused).length,
    };
  }

  function matchesFilter(volume, id) {
    if (id === "in-use") return !volume.unused;
    if (id === "unused") return volume.unused;
    return true;
  }

  function matchesQuery(volume) {
    const needle = query.trim().toLowerCase();
    if (!needle) return true;
    return [volume.name, volume.driver, volume.mountpoint, volume.scope]
      .filter(Boolean)
      .join(" ")
      .toLowerCase()
      .includes(needle);
  }

  function visibleVolumes() {
    const rows = volumes.filter((volume) => matchesFilter(volume, filter) && matchesQuery(volume));
    const dir = sort.dir === "desc" ? -1 : 1;
    const valueOf = (volume) => {
      switch (sort.key) {
        case "driver":
          return volume.driver || "";
        case "size":
          return volume.sizeBytes || 0;
        case "mountpoint":
          return volume.mountpoint || "";
        case "containers":
          return volume.containers.length;
        case "created":
          return Date.parse(volume.created) || 0;
        case "name":
        default:
          return volume.name || "";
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

  function nameCell(volume) {
    const labels = Object.keys(volume.labels || {}).length;
    return el(
      "div",
      { class: "cm-cell-title" },
      el("span", { class: "cm-cell-name cm-mono", title: volume.name }, volume.name),
      volume.unused ? badge("未使用", "neutral") : null,
      labels ? badge(`${labels} 标签`, "info", { mono: true, title: "卷标签数量" }) : null,
    );
  }

  function actionsCell(volume) {
    return el(
      "div",
      { class: "cm-row", style: { justifyContent: "flex-end", gap: "2px" } },
      button("", {
        variant: "ghost",
        icon: "eye",
        compact: true,
        ariaLabel: `查看存储卷 ${volume.name} 的详情`,
        title: "查看详情",
        onClick: () => selectVolume(volume.name),
      }),
      button("", {
        variant: "danger-ghost",
        icon: "trash",
        compact: true,
        ariaLabel: `删除存储卷 ${volume.name}`,
        title: `删除存储卷 ${volume.name}`,
        onClick: () => requestDelete(volume),
      }),
    );
  }

  function emptyNodeFor() {
    if (!volumes.length) {
      return stateView({
        kind: "empty",
        title: "还没有存储卷",
        message: "存储卷用于持久化容器数据。创建一个卷并挂载到容器，数据会在容器重建后保留。",
        primaryAction: {
          label: "新建存储卷",
          variant: "primary",
          icon: "plus",
          onClick: () => openCreateDialog(),
        },
        secondaryAction: {
          label: "刷新列表",
          icon: "refresh-cw",
          onClick: () => loadVolumes({ initial: true }),
        },
      });
    }
    return stateView({
      kind: "filter_empty",
      title: "没有匹配的存储卷",
      message: query
        ? `没有名称、驱动或挂载路径包含「${query}」的存储卷。`
        : `当前筛选「${FILTERS.find((item) => item.id === filter)?.label || filter}」下没有存储卷。`,
      secondaryAction: {
        label: "清除筛选",
        icon: "x",
        onClick: () => {
          query = "";
          filter = "all";
          paint();
        },
      },
    });
  }

  const columns = [
    {
      key: "name",
      label: "卷名",
      render: (volume) => nameCell(volume),
      sortable: true,
    },
    {
      key: "driver",
      label: "驱动",
      width: "92px",
      sortable: true,
      render: (volume) => badge(volume.driver || "—", "neutral", { mono: true }),
    },
    {
      key: "size",
      label: "体积",
      align: "right",
      width: "96px",
      sortable: true,
      render: (volume) => fmtBytes(volume.sizeBytes),
    },
    {
      key: "mountpoint",
      label: "挂载点",
      hideBelow: "md",
      mono: true,
      render: (volume) =>
        el(
          "span",
          {
            class: "cm-mono cm-truncate",
            title: volume.mountpoint || "",
            style: { display: "inline-block", maxWidth: "240px", verticalAlign: "bottom" },
          },
          dash(volume.mountpoint),
        ),
    },
    {
      key: "containers",
      label: "关联容器",
      align: "right",
      width: "92px",
      sortable: true,
      render: (volume) => {
        const count = volume.containers.length;
        if (!count) return el("span", { class: "cm-muted cm-num" }, "0");
        return button(String(count), {
          variant: "ghost",
          compact: true,
          className: "cm-num",
          title: `查看挂载此卷的 ${count} 个容器`,
          ariaLabel: `查看存储卷 ${volume.name} 的关联容器`,
          onClick: () => selectVolume(volume.name),
        });
      },
    },
    {
      key: "created",
      label: "创建时间",
      hideBelow: "md",
      sortable: true,
      render: (volume) => el("span", { title: fmtDateTime(volume.created) }, fmtRelative(volume.created)),
    },
    {
      key: "actions",
      label: "操作",
      width: "84px",
      sortable: false,
      render: (volume) => actionsCell(volume),
    },
  ];

  function tableScrollTop() {
    const wrap = tableHost.querySelector(".cm-table-wrap");
    return wrap ? wrap.scrollTop : 0;
  }

  function renderTable({ keepScroll = false } = {}) {
    const scroll = keepScroll ? tableScrollTop() : 0;
    const rows = visibleVolumes();
    const node = compactTable({
      columns,
      rows,
      rowKey: "name",
      selectedKey: selectedName || undefined,
      label: "存储卷列表",
      sortBy: sort.key,
      sortDir: sort.dir,
      onSort(key, dir) {
        sort = { key, dir };
        renderTable({ keepScroll: true });
      },
      onRowClick: (volume) => selectVolume(volume.name),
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
    const info = counts();
    const totalBytes = volumes.reduce((sum, volume) => sum + (volume.sizeBytes || 0), 0);
    ctx.setStatusHint?.(
      `${info.all} 个存储卷 · 未使用 ${info.unused} · 占用 ${fmtBytes(totalBytes)}` +
        (query || filter !== "all" ? ` · 当前显示 ${visibleVolumes().length} 个` : ""),
    );
  }

  function buildToolbar() {
    const info = counts();
    const toolbar = filterToolbar({
      search: {
        placeholder: "搜索卷名、驱动或挂载路径",
        value: query,
        label: "搜索存储卷",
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
        FILTERS.map((item) => ({
          id: item.id,
          label: item.label,
          count: info[item.id],
          active: filter === item.id,
          onClick: () => applyFilter(item.id),
        })),
      ),
      actions: [
        button("新建存储卷", {
          variant: "primary",
          icon: "plus",
          onClick: () => openCreateDialog(),
        }),
        button("清理未使用卷", {
          variant: "secondary",
          icon: "eraser",
          title: "删除所有未被容器挂载的存储卷",
          onClick: () => openPruneDialog(),
        }),
        button("", {
          variant: "ghost",
          icon: "refresh-cw",
          ariaLabel: "刷新存储卷列表",
          title: "刷新存储卷列表",
          onClick: (event) => {
            const btn = event && event.currentTarget;
            if (btn) buttonBusy(btn, true, "");
            loadVolumes({ quiet: true }).finally(() => {
              if (btn && btn.isConnected) buttonBusy(btn, false);
            });
          },
        }),
      ],
    });
    return tuneToolbar(toolbar);
  }

  function applyFilter(id) {
    filter = id;
    chipEls.forEach((chip, index) => {
      chip.setAttribute("aria-pressed", FILTERS[index].id === id ? "true" : "false");
    });
    renderTable({ keepScroll: true });
  }

  function paint() {
    toolbarHost.replaceChildren();
    mainHost.replaceChildren();
    if (loading) {
      mainHost.append(el("div", { class: "cm-loading-host" }, loadingBlock("正在读取存储卷列表…")));
      return;
    }
    if (error) {
      mainHost.append(
        errorToStateView(error, {
          onRetry: () => loadVolumes({ initial: true }),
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

  async function loadVolumes({ initial = false, quiet = false } = {}) {
    if (initial) {
      loading = true;
      error = null;
      paint();
    }
    try {
      const list = await api.listVolumes();
      if (!alive) return;
      volumes = list;
      loading = false;
      error = null;
      if (selectedName && !volumes.some((volume) => volume.name === selectedName)) {
        selectedName = null;
        detail = null;
        split.setDetailOpen(false);
      }
      paint();
      if (!initial && !quiet) toast("存储卷列表已刷新", "success");
      if (selectedName) loadDetail(selectedName, { silent: true });
    } catch (err) {
      if (!alive) return;
      if (initial) {
        loading = false;
        error = err;
        paint();
        return;
      }
      if (!quiet) toast(err && err.message ? err.message : "刷新存储卷失败", "danger");
    }
  }

  // -------------------------------------------------------------------------
  // 详情检查器
  // -------------------------------------------------------------------------

  function selectVolume(name) {
    selectedName = name;
    split.setDetailOpen(true);
    split.setDetailTitle(name);
    renderTable({ keepScroll: true });
    loadDetail(name);
  }

  function detailHeader(volume) {
    const stacked = split.root.dataset.stacked === "true";
    const closeBtn = button("", {
      variant: "ghost",
      icon: "x",
      compact: true,
      className: "cm-detail-close",
      ariaLabel: "关闭存储卷详情",
      title: "关闭详情",
      onClick: () => {
        selectedName = null;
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
        stacked ? null : el("h2", { class: "cm-detail-title cm-mono" }, volume.name),
        volume.unused ? badge("未使用", "neutral", { dot: true }) : badge("使用中", "success", { dot: true }),
        badge(volume.driver || "local", "neutral", { mono: true }),
        closeBtn,
      ),
      el("div", { class: "cm-detail-sub" }, `${fmtBytes(volume.sizeBytes)} · 创建于 ${fmtRelative(volume.created)}`),
      el(
        "div",
        { class: "cm-detail-actions" },
        button("刷新详情", {
          variant: "ghost",
          icon: "refresh-cw",
          compact: true,
          onClick: () => loadDetail(volume.name),
        }),
        button("删除卷", {
          variant: "danger-ghost",
          icon: "trash",
          compact: true,
          onClick: () => requestDelete(volume),
        }),
      ),
    );
  }

  function containersSection(volume) {
    const rows = Array.isArray(volume.containers) ? volume.containers : [];
    const table =
      rows.length === 0
        ? emptyState({
            title: "未被任何容器挂载",
            body: "该卷当前没有被使用，可用「清理未使用卷」回收它占用的空间。",
            icon: "database",
          })
        : compactTable({
            columns: [
              {
                key: "name",
                label: "容器名",
                render: (row) =>
                  el(
                    "div",
                    { class: "cm-row", style: { minWidth: "0", gap: "4px" } },
                    el("span", { class: "cm-cell-name cm-mono", title: row.name }, row.name),
                    el("span", { class: "cm-muted", "aria-hidden": "true" }, icon("external-link", 13)),
                  ),
              },
              {
                key: "destination",
                label: "容器内挂载路径",
                mono: true,
                render: (row) => el("span", { class: "cm-mono", title: row.destination }, dash(row.destination)),
              },
              {
                key: "mode",
                label: "权限",
                width: "72px",
                render: (row) => badge(row.mode || "rw", row.mode === "ro" ? "neutral" : "info", { mono: true }),
              },
            ],
            rows,
            rowKey: (row) => `${row.id}:${row.destination}`,
            label: `挂载存储卷 ${volume.name} 的容器`,
            onRowClick: (row) => {
              if (row && row.id) ctx.navigate(`#/containers/${row.id}`);
            },
          });
    return section({
      title: "关联容器与挂载点",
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
          title: "选择一个存储卷",
          body: "在左侧列表中选择存储卷，查看宿主机路径、Labels 与挂载它的容器。",
          icon: "database",
        }),
      );
      return;
    }
    const volume = detail;
    detailHost.append(detailHeader(volume));

    const labels = Object.entries(volume.labels || {});
    const metaItems = [
      { label: "驱动", value: badge(volume.driver || "local", "neutral", { mono: true }) },
      {
        label: "宿主机挂载路径",
        value: el("span", { class: "cm-mono", title: volume.mountpoint }, dash(volume.mountpoint)),
        copyText: volume.mountpoint || "",
      },
      { label: "作用域", value: volume.scope || "—" },
      { label: "体积", value: fmtBytes(volume.sizeBytes) },
      { label: "创建时间", value: `${fmtDateTime(volume.created)} · ${fmtRelative(volume.created)}` },
      { label: "关联容器", value: String((volume.containers || []).length) },
      {
        label: "Labels",
        value: labels.length
          ? chips(labels.map(([key, value]) => `${key}=${value}`), { limit: 4, mono: true })
          : el("span", { class: "cm-muted" }, "—"),
      },
    ];

    detailHost.append(
      section({
        title: "存储卷属性",
        help: "宿主机挂载路径是该卷在宿主上的真实目录；数据随卷持久化，删除卷即永久删除该目录。",
        children: metaGrid(metaItems, { compact: true }),
      }),
    );
    detailHost.append(containersSection(volume));
  }

  async function loadDetail(name, { silent = false } = {}) {
    const token = (detailToken += 1);
    detailLoading = true;
    if (!silent) {
      detail = null;
      split.setDetailOpen(true);
      detailHost.replaceChildren(
        el("div", { class: "cm-loading-host", style: { paddingBlock: "32px" } }, loadingBlock("正在读取存储卷详情…")),
      );
    }
    try {
      const data = await api.getVolume(name);
      if (!alive || token !== detailToken) return;
      detail = data;
      detailLoading = false;
      renderDetail();
    } catch (err) {
      if (!alive || token !== detailToken) return;
      detailLoading = false;
      detail = null;
      detailHost.replaceChildren(
        errorToStateView(err, {
          onRetry: () => loadDetail(name),
          onOpenSettings: () => ctx.navigate("#/settings"),
        }),
      );
      if (!silent) toast(err && err.message ? err.message : "读取存储卷详情失败", "danger");
    }
  }

  // -------------------------------------------------------------------------
  // 删除 / 清理
  // -------------------------------------------------------------------------

  async function requestDelete(volume) {
    const attached = volume.containers.length;
    if (attached) {
      const confirmed = await confirmDialog({
        title: "存储卷正在被挂载",
        message: el(
          "div",
          { class: "cm-stack", style: { gap: "6px" } },
          el(
            "p",
            null,
            `卷 ${volume.name} 正被 ${attached} 个容器挂载。强制删除会移除卷目录并把这些挂载从容器配置中剥离，容器数据将不可恢复。`,
          ),
          el(
            "p",
            { class: "cm-caption cm-mono cm-truncate", title: volume.containers.map((c) => `${c.name}:${c.destination}`).join("、") },
            volume.containers.map((c) => `${c.name}:${c.destination}`).join("、"),
          ),
        ),
        confirmLabel: "强制删除",
        danger: true,
      });
      if (!confirmed) return;
      await removeVolumeNow(volume, true);
      return;
    }
    const confirmed = await confirmDialog({
      title: "删除存储卷",
      message: `确定删除存储卷 ${volume.name}？其中的数据将被永久删除。`,
      confirmLabel: "删除",
      danger: true,
    });
    if (confirmed) await removeVolumeNow(volume, false);
  }

  async function removeVolumeNow(volume, force) {
    try {
      const res = await api.removeVolume(volume.name, { force });
      if (!alive) return;
      toast(
        `已删除存储卷 ${volume.name}${res && res.reclaimedBytes ? `，释放 ${fmtBytes(res.reclaimedBytes)}` : ""}`,
        "success",
      );
      if (selectedName === volume.name) {
        selectedName = null;
        detail = null;
        split.setDetailOpen(false);
      }
      await loadVolumes({ quiet: true });
      ctx.refreshShell?.();
    } catch (err) {
      if (!alive) return;
      toast(err && err.message ? err.message : "删除存储卷失败", "danger");
      if (selectedName === volume.name && detailHost) {
        detailHost.prepend(
          feedback(err && err.message ? err.message : "删除存储卷失败", "danger", {
            title: "无法删除存储卷",
            details: err && err.details,
            command: err && err.command,
          }),
        );
      }
    }
  }

  function openPruneDialog() {
    const unused = volumes.filter((volume) => volume.unused);
    const bytes = unused.reduce((sum, volume) => sum + (volume.sizeBytes || 0), 0);
    if (!unused.length) {
      toast("没有未使用的存储卷", "info");
      return;
    }
    confirmDialog({
      title: "清理未使用卷",
      message: el(
        "div",
        { class: "cm-stack", style: { gap: "6px" } },
        el("p", null, `将删除 ${unused.length} 个未被任何容器挂载的存储卷，预计释放 ${fmtBytes(bytes)}。`),
        el(
          "p",
          { class: "cm-caption cm-mono cm-truncate", title: unused.map((volume) => volume.name).join("、") },
          unused.map((volume) => volume.name).join("、"),
        ),
        el("p", { class: "cm-caption" }, "该操作不可撤销；正在运行的容器不会因此被停止。"),
      ),
      confirmLabel: "清理",
      danger: true,
    }).then(async (confirmed) => {
      if (!confirmed) return;
      try {
        const res = await api.pruneVolumes();
        if (!alive) return;
        toast(`已清理 ${res.removedCount} 个存储卷，释放 ${fmtBytes(res.reclaimedBytes)}`, "success");
        await loadVolumes({ quiet: true });
        ctx.refreshShell?.();
      } catch (err) {
        if (!alive) return;
        toast(err && err.message ? err.message : "清理存储卷失败", "danger");
      }
    });
  }

  // -------------------------------------------------------------------------
  // 新建存储卷
  // -------------------------------------------------------------------------

  function parseLabels(text) {
    const pairs = String(text || "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
    const invalid = [];
    const labels = {};
    for (const pair of pairs) {
      const index = pair.indexOf("=");
      if (index <= 0 || index === pair.length - 1) {
        invalid.push(pair);
        continue;
      }
      const key = pair.slice(0, index).trim();
      const value = pair.slice(index + 1).trim();
      if (!key) invalid.push(pair);
      else labels[key] = value;
    }
    return { labels, invalid };
  }

  function openCreateDialog() {
    const nameField = inputField({
      label: "卷名",
      placeholder: "例如 pgdata",
      required: true,
      mono: true,
      className: "is-wide",
      hint: "仅允许字母、数字、下划线、点与连字符。卷名全局唯一。",
      onInput: () => nameField.setError(""),
    });
    const driverField = selectField({
      label: "驱动",
      options: DRIVERS,
      value: "local",
      hint: "local 使用宿主目录；nfs / tmpfs 需要宿主已配置对应驱动。",
    });
    const labelsField = inputField({
      label: "Labels（可选）",
      placeholder: "com.example.purpose=database,team=ops",
      mono: true,
      className: "is-wide",
      hint: "多个 key=value 用英文逗号分隔，例如 a=1,b=2。",
      onInput: () => labelsField.setError(""),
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
        labelsField,
      ),
      errHost,
    );

    const cancelBtn = button("取消", { variant: "secondary" });
    const createBtn = button("创建存储卷", { variant: "primary", icon: "plus" });
    const handle = openTracked({
      title: "新建存储卷",
      help: "命名卷由引擎管理宿主目录，容器重建后数据仍在；删除卷后其中的数据不可恢复。",
      body,
      wide: true,
      actions: [cancelBtn, createBtn],
    });

    cancelBtn.addEventListener("click", () => handle.close());

    createBtn.addEventListener("click", async () => {
      const name = String(nameField.control.value || "").trim();
      let invalid = false;
      if (!name) {
        nameField.setError("卷名不能为空。");
        invalid = true;
      } else if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) {
        nameField.setError(`卷名 "${name}" 不合法：只能包含字母、数字、_ . -，且不能以符号开头。`);
        invalid = true;
      }
      const parsed = parseLabels(labelsField.control.value);
      if (parsed.invalid.length) {
        labelsField.setError(`标签 "${parsed.invalid[0]}" 不是合法的 key=value。`);
        invalid = true;
      }
      if (invalid) return;
      errHost.replaceChildren();
      buttonBusy(createBtn, true, "创建中");
      try {
        const created = await api.createVolume({
          name,
          driver: driverField.control.value,
          labels: parsed.labels,
        });
        if (!alive) return;
        handle.close();
        toast(`已创建存储卷 ${created.name}`, "success");
        selectedName = created.name;
        await loadVolumes({ quiet: true });
        if (selectedName) {
          split.setDetailOpen(true);
          loadDetail(selectedName);
        }
        ctx.refreshShell?.();
      } catch (err) {
        if (!alive) return;
        errHost.replaceChildren(
          feedback(err && err.message ? err.message : "创建存储卷失败", "danger", {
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

  await loadVolumes({ initial: true });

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
