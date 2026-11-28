/**
 * web/views/images.js — 镜像视图
 *
 * 契约（contract.md §6）：`mount(root, ctx, route)` → { destroy, focusSearch }。
 * 所有可变文本一律经 textContent（components 原语）渲染，禁止 innerHTML。
 * 无后台轮询：唯一的时间驱动是用户主动发起的 pullImage 进度回调，随弹窗关闭/视图销毁而取消。
 */
import api from "../api.js";
import {
  actionMenu,
  badge,
  button,
  buttonBusy,
  chips,
  compactTable,
  confirmDialog,
  copyButton,
  el,
  emptyState,
  errorToStateView,
  feedback,
  filterToolbar,
  helpTip,
  inputField,
  linkButton,
  loadingBlock,
  metaGrid,
  openDialog,
  selectField,
  stateView,
  toast,
} from "../components.js";
import { fmtBytes, fmtDateTime, fmtRelative, shortId } from "../format.js";

const FILTERS = [
  { id: "all", label: "全部" },
  { id: "in-use", label: "使用中" },
  { id: "unused", label: "未使用" },
  { id: "dangling", label: "悬空" },
];

const SUGGESTIONS = ["nginx:alpine", "redis:7-alpine", "postgres:16-alpine", "caddy:2.8-alpine"];

const REGISTRIES = [
  { value: "docker.io", label: "Docker Hub · docker.io" },
  { value: "ghcr.io", label: "GitHub Container Registry · ghcr.io" },
  { value: "quay.io", label: "Quay · quay.io" },
  { value: "registry.cn-hangzhou.aliyuncs.com", label: "阿里云容器镜像服务" },
];

function dash(value) {
  return value === null || value === undefined || value === "" ? "—" : value;
}

function imageLabel(img) {
  return img.repoTags && img.repoTags.length
    ? img.repoTags[0]
    : `<none> (${shortId(img.id, 8)})`;
}

function imageRef(img) {
  return img.dangling ? img.id : img.repoTags[0];
}

function layerTone(status) {
  const text = String(status || "").toLowerCase();
  if (text.includes("complete") || text.includes("done") || text.includes("already")) return "success";
  if (text.includes("extract")) return "warning";
  if (text.includes("download") || text.includes("pull") || text.includes("wait")) return "info";
  return "neutral";
}

/** 设置中的仓库 URL → 可用于镜像引用的 host（去掉协议与尾部斜杠）。 */
function registryHost(value) {
  return String(value || "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
}

async function copyText(value, label = "内容") {
  try {
    if (!navigator.clipboard) throw new Error("clipboard unavailable");
    await navigator.clipboard.writeText(String(value));
    toast(`已复制${label}`, "success");
  } catch {
    toast("复制失败，请手动选择文本", "danger");
  }
}

/** 自绘筛选芯片组：允许与搜索框共用单行，窄窗时整组换行而非挤压搜索框。 */
function filterChipGroup(items) {
  const group = el("div", { class: "cm-filter-chips", role: "group", "aria-label": "快速筛选" });
  group.style.flex = "0 1 auto";
  for (const item of items) {
    const btn = el(
      "button",
      {
        class: "cm-filter-chip",
        type: "button",
        "aria-pressed": item.active ? "true" : "false",
      },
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
  let images = [];
  let query = "";
  let filter = "all";
  let sort = { key: "repo", dir: "asc" };
  let activePull = null;
  let chipEls = [];
  const dialogs = new Set();
  const containerIndex = new Map();

  if (ctx.signal) {
    ctx.signal.addEventListener("abort", () => {
      alive = false;
      if (activePull) {
        try {
          activePull.cancel();
        } catch {
          /* ignore */
        }
        activePull = null;
      }
      closeDialogs();
    });
  }

  const page = el("div", {
    class: "cm-images-view",
    style: { display: "flex", flexDirection: "column", flex: "1 1 auto", minWidth: "0", minHeight: "0", height: "100%" },
  });
  const tableHost = el("div", {
    style: { display: "flex", flex: "1 1 auto", minWidth: "0", minHeight: "0" },
  });
  root.replaceChildren(page);
  ctx.setTitle?.("镜像");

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
      all: images.length,
      "in-use": images.filter((img) => img.inUse).length,
      unused: images.filter((img) => img.unused).length,
      dangling: images.filter((img) => img.dangling).length,
    };
  }

  function matchesFilter(img, id) {
    if (id === "in-use") return img.inUse;
    if (id === "unused") return img.unused;
    if (id === "dangling") return img.dangling;
    return true;
  }

  function matchesQuery(img) {
    const needle = query.trim().toLowerCase();
    if (!needle) return true;
    const haystack = [
      img.id,
      img.shortId,
      img.repoTags.join(" "),
      img.repoDigests.join(" "),
    ].join(" ").toLowerCase();
    return haystack.includes(needle);
  }

  function visibleImages() {
    const rows = images.filter((img) => matchesFilter(img, filter) && matchesQuery(img));
    const dir = sort.dir === "desc" ? -1 : 1;
    const valueOf = (img) => {
      switch (sort.key) {
        case "id":
          return img.id;
        case "arch":
          return img.architecture || "";
        case "size":
          return img.sizeBytes || 0;
        case "created":
          return img.createdMs || 0;
        case "containers":
          return img.containers.length;
        case "repo":
        default:
          return img.repoTags[0] || `\u0000${img.id}`;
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

  function repoCell(img) {
    if (img.dangling) {
      return el(
        "div",
        { class: "cm-cell-title" },
        badge("<none>", "warning", { dot: true, mono: true, title: "悬空镜像：不含任何 repo:tag" }),
        el("span", { class: "cm-cell-sub cm-mono" }, shortId(img.id, 12)),
      );
    }
    const [first, ...rest] = img.repoTags;
    if (!rest.length) {
      return el(
        "div",
        { class: "cm-cell-title" },
        el("span", { class: "cm-cell-name cm-mono", title: first }, first),
      );
    }
    return el(
      "div",
      { class: "cm-stack", style: { gap: "3px", minWidth: "0" } },
      el("span", { class: "cm-cell-name cm-mono", title: img.repoTags.join("\n") }, first),
      chips(rest, { limit: 2, mono: true }),
    );
  }

  function containerCountCell(img) {
    if (!img.containers.length) {
      return el("span", { class: "cm-muted cm-num" }, "0");
    }
    return button(String(img.containers.length), {
      variant: "ghost",
      compact: true,
      className: "cm-num",
      title: `查看引用此镜像的 ${img.containers.length} 个容器`,
      ariaLabel: `查看引用镜像 ${imageLabel(img)} 的容器`,
      onClick: () => openReferences(img),
    });
  }

  function actionCell(img) {
    const href = `#/containers?action=create&image=${encodeURIComponent(imageRef(img))}`;
    const items = [
      {
        label: "复制镜像名",
        icon: "copy",
        onSelect: () => copyText(imageRef(img), "镜像名"),
      },
      { divider: true },
      {
        label: img.inUse ? "强制删除" : "删除镜像",
        icon: "trash",
        danger: true,
        onSelect: () => requestDelete(img),
      },
    ];
    return el(
      "div",
      { class: "cm-row", style: { justifyContent: "flex-end", gap: "4px" } },
      linkButton("创建容器", href, { variant: "secondary", compact: true, icon: "plus" }),
      button("标签管理", {
        variant: "ghost",
        compact: true,
        icon: "tag",
        title: `管理 ${imageLabel(img)} 的标签`,
        onClick: () => openTagDialog(img),
      }),
      actionMenu({ ariaLabel: `镜像 ${imageLabel(img)} 的更多操作`, items }),
    );
  }

  function emptyNodeFor() {
    if (!images.length) {
      return stateView({
        kind: "empty",
        title: "还没有镜像",
        message: "本地镜像库为空。拉取一个镜像后即可基于它创建容器。",
        primaryAction: {
          label: "拉取镜像",
          variant: "primary",
          icon: "download",
          onClick: () => openPullDialog(),
        },
        secondaryAction: {
          label: "刷新列表",
          icon: "refresh-cw",
          onClick: () => loadImages({ initial: true }),
        },
      });
    }
    return stateView({
      kind: "filter_empty",
      title: "没有匹配的镜像",
      message: query
        ? `没有仓库、标签或 ID 包含「${query}」的镜像。`
        : `当前筛选「${FILTERS.find((item) => item.id === filter)?.label || filter}」下没有镜像。`,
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
      key: "repo",
      label: "仓库与标签",
      render: (img) => repoCell(img),
      sortable: true,
    },
    {
      key: "id",
      label: "镜像 ID",
      mono: true,
      hideBelow: "md",
      render: (img) =>
        el(
          "div",
          { class: "cm-row", style: { gap: "2px" } },
          el("span", { class: "cm-mono cm-truncate", title: img.id }, shortId(img.id, 12)),
          copyButton(img.id, ""),
        ),
    },
    {
      key: "arch",
      label: "架构",
      align: "center",
      hideBelow: "md",
      width: "88px",
      render: (img) => badge(img.architecture || "—", "neutral", { mono: true }),
    },
    {
      key: "size",
      label: "体积",
      align: "right",
      width: "96px",
      hideBelow: "md",
      sortable: true,
      render: (img) => fmtBytes(img.sizeBytes),
    },
    {
      key: "created",
      label: "创建时间",
      hideBelow: "md",
      sortable: true,
      render: (img) =>
        el("span", { title: fmtDateTime(img.created) }, fmtRelative(img.created)),
    },
    {
      key: "containers",
      label: "关联容器",
      align: "right",
      width: "96px",
      sortable: true,
      render: (img) => containerCountCell(img),
    },
    {
      key: "actions",
      label: "操作",
      width: "238px",
      sortable: false,
      render: (img) => actionCell(img),
    },
  ];

  function renderTable() {
    const rows = visibleImages();
    const node = compactTable({
      columns,
      rows,
      rowKey: "id",
      label: "镜像列表",
      sortBy: sort.key,
      sortDir: sort.dir,
      onSort(key, dir) {
        sort = { key, dir };
        renderTable();
      },
      emptyNode: rows.length ? null : emptyNodeFor(),
    });
    tableHost.replaceChildren(node);
    updateStatusHint();
  }

  function updateStatusHint() {
    const info = counts();
    const totalBytes = images.reduce((sum, img) => sum + (img.sizeBytes || 0), 0);
    ctx.setStatusHint?.(
      `${info.all} 个镜像 · 悬空 ${info.dangling} · 占用 ${fmtBytes(totalBytes)}` +
        (filter === "all" && !query ? "" : ` · 当前显示 ${visibleImages().length} 个`),
    );
  }

  function buildToolbar() {
    const info = counts();
    const toolbar = filterToolbar({
      search: {
        placeholder: "搜索仓库、标签或镜像 ID",
        value: query,
        label: "搜索镜像",
        clearable: true,
        onInput(value) {
          query = value;
          renderTable();
        },
        onClear() {
          query = "";
          renderTable();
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
        button("拉取镜像", {
          variant: "primary",
          icon: "download",
          onClick: () => openPullDialog(),
        }),
        button("清理镜像", {
          variant: "secondary",
          icon: "eraser",
          title: "清理悬空镜像与未使用镜像",
          onClick: () => openPruneDialog(),
        }),
        button("", {
          variant: "ghost",
          icon: "refresh-cw",
          ariaLabel: "刷新镜像列表",
          title: "刷新镜像列表",
          onClick: (event) => {
            const btn = event && event.currentTarget;
            if (btn) buttonBusy(btn, true, "");
            refresh(true).finally(() => {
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
    renderTable();
  }

  function paint() {
    page.replaceChildren();
    if (loading) {
      page.append(el("div", { class: "cm-loading-host" }, loadingBlock("正在读取镜像列表…")));
      return;
    }
    if (error) {
      page.append(
        errorToStateView(error, {
          onRetry: () => loadImages({ initial: true }),
          onOpenSettings: () => ctx.navigate("#/settings"),
        }),
      );
      return;
    }
    const toolbar = buildToolbar();
    chipEls = Array.from(toolbar.querySelectorAll(".cm-filter-chip"));
    page.append(toolbar, tableHost);
    renderTable();
  }

  async function loadImages({ initial = false } = {}) {
    if (initial) {
      loading = true;
      error = null;
      paint();
    }
    try {
      const list = await api.listImages();
      if (!alive) return;
      images = list;
      containerIndex.clear();
      loading = false;
      error = null;
      paint();
    } catch (err) {
      if (!alive) return;
      loading = false;
      error = err;
      if (!initial) {
        toast(err && err.message ? err.message : "读取镜像列表失败", "danger");
        error = null;
        paint();
        return;
      }
      paint();
    }
  }

  async function refresh(quiet = false) {
    try {
      const list = await api.listImages();
      if (!alive) return;
      images = list;
      containerIndex.clear();
      paint();
      ctx.refreshShell?.();
      if (!quiet) toast("镜像列表已刷新", "success");
    } catch (err) {
      if (!alive) return;
      if (!quiet) toast(err && err.message ? err.message : "刷新失败", "danger");
    }
  }

  // -------------------------------------------------------------------------
  // 引用容器
  // -------------------------------------------------------------------------

  async function openReferences(img) {
    let fetchError = null;
    if (!containerIndex.size) {
      try {
        const list = await api.listContainers();
        if (!alive) return;
        for (const container of list) containerIndex.set(container.name, container.id);
      } catch (err) {
        fetchError = err;
      }
    }
    const rows = img.containers.map((name) => ({
      name,
      id: containerIndex.get(name) || null,
    }));
    let body;
    if (!rows.length) {
      body = emptyState({
        title: "没有容器引用此镜像",
        body: "该镜像当前未被任何容器使用，可以安全删除。",
        icon: "inbox",
      });
    } else {
      body = compactTable({
        columns: [
          { key: "name", label: "容器名", render: (row) => el("span", { class: "cm-mono" }, row.name) },
          {
            key: "id",
            label: "容器 ID",
            mono: true,
            render: (row) => (row.id ? shortId(row.id, 12) : el("span", { class: "cm-muted" }, "无法解析")),
          },
          {
            key: "actions",
            label: "操作",
            width: "96px",
            render: (row) =>
              row.id
                ? linkButton("详情", `#/containers/${row.id}`, {
                    variant: "ghost",
                    compact: true,
                    icon: "external-link",
                  })
                : el("span", { class: "cm-caption" }, "已删除"),
          },
        ],
        rows,
        rowKey: "name",
        label: "引用容器列表",
      });
    }
    if (fetchError) body = feedback(fetchError.message || "读取容器列表失败", "warning", { details: fetchError.details });
    const closeBtn = button("关闭", { variant: "secondary" });
    const handle = openTracked({
      title: "引用此镜像的容器",
      subtitle: `${imageLabel(img)} · ${rows.length} 个容器`,
      body,
      actions: [closeBtn],
    });
    closeBtn.addEventListener("click", () => handle.close());
  }

  // -------------------------------------------------------------------------
  // 拉取镜像 + 多 Layer 实时进度
  // -------------------------------------------------------------------------

  function createProgressPanel() {
    const stageText = el("span", { class: "cm-caption" }, "准备中…");
    const percentText = el("span", { class: "cm-num", style: { fontWeight: "600", fontSize: "1rem" } }, "0%");
    const bar = el("span", { class: "cm-progress-bar", style: { width: "0%" } });
    const barWrap = el("div", { class: "cm-progress", "aria-hidden": "true" }, bar);
    const layerHost = el("div", {
      class: "cm-stack",
      style: { gap: "0", maxHeight: "260px", overflow: "auto", overscrollBehavior: "contain" },
    });
    const latest = el("div", { class: "cm-caption cm-mono cm-truncate" }, "等待引擎响应…");
    const rowMap = new Map();

    const root = el(
      "div",
      { class: "cm-stack", style: { gap: "6px" } },
      el(
        "div",
        { class: "cm-row", style: { justifyContent: "space-between" } },
        stageText,
        el("span", { class: "cm-row", style: { gap: "8px" } }, el("span", { class: "cm-caption" }, "总进度"), percentText),
      ),
      barWrap,
      el("div", { class: "cm-caption" }, "等待镜像层信息…"),
      layerHost,
      latest,
    );
    const layerCaption = root.children[2];

    function ensureRow(layer) {
      let entry = rowMap.get(layer.id);
      if (entry) return entry;
      const statusSlot = el("span", { class: "cm-row" });
      const layerBar = el("span", { class: "cm-progress-bar", style: { width: "0%" } });
      const meta = el("span", { class: "cm-layer-meta" }, "");
      const row = el(
        "div",
        { class: "cm-layer-row" },
        el(
          "div",
          { class: "cm-row", style: { minWidth: "0", gap: "6px" } },
          statusSlot,
          el("span", { class: "cm-layer-name", title: layer.id }, shortId(layer.id, 12)),
        ),
        el("div", { class: "cm-progress", "aria-hidden": "true" }, layerBar),
        meta,
      );
      entry = { row, statusSlot, layerBar, meta, lastStatus: null, lastPct: -1, lastMeta: "" };
      rowMap.set(layer.id, entry);
      layerHost.append(row);
      return entry;
    }

    function update(event) {
      const percent = Math.max(0, Math.min(100, Math.round(Number(event.percent) || 0)));
      stageText.textContent = event.stage || "拉取中";
      percentText.textContent = `${percent}%`;
      bar.style.width = `${percent}%`;
      barWrap.dataset.tone = percent >= 100 ? "success" : "";
      const layers = Array.isArray(event.layers) ? event.layers : [];
      layerCaption.textContent = layers.length === 0
        ? "等待镜像层信息…"
        : `镜像分层（共 ${layers.length} 层）`;
      for (const layer of layers) {
        const entry = ensureRow(layer);
        const status = layer.status || "Pulling fs layer";
        if (entry.lastStatus !== status) {
          entry.lastStatus = status;
          entry.statusSlot.replaceChildren(badge(status, layerTone(status), { dot: true }));
        }
        const pct = Math.max(0, Math.min(100, Math.round(Number(layer.percent) || 0)));
        if (entry.lastPct !== pct) {
          entry.lastPct = pct;
          entry.layerBar.style.width = `${pct}%`;
        }
        // 非 TTY 的 docker/podman pull 往往不提供层大小，此时只显示百分比。
        const sizeBytes = Number(layer.sizeBytes) > 0 ? Number(layer.sizeBytes) : 0;
        const metaText = sizeBytes > 0 ? `${pct}% · ${fmtBytes(sizeBytes)}` : `${pct}%`;
        if (entry.lastMeta !== metaText) {
          entry.lastMeta = metaText;
          entry.meta.textContent = metaText;
        }
      }
      if (event.line) latest.textContent = String(event.line);
    }

    return { root, update };
  }

  function openPullDialog() {
    const form = el("div", { class: "cm-field-grid" });
    let registryTouched = false;
    let dialogClosed = false;
    const refField = inputField({
      label: "镜像引用",
      value: SUGGESTIONS[0],
      placeholder: "例如 nginx:alpine 或 ghcr.io/org/app:v1",
      mono: true,
      required: true,
      className: "is-wide",
      hint: "省略标签时默认 :latest；引用已含仓库前缀（如 ghcr.io/…）时忽略下方仓库选择。",
      onInput: () => refField.setError(""),
    });
    form.append(refField);
    const registryField = selectField({
      label: "镜像仓库",
      options: REGISTRIES,
      value: "docker.io",
      className: "is-wide",
      hint: "仅对不含仓库前缀的引用生效。",
      onChange: () => {
        registryTouched = true;
      },
    });
    form.append(registryField);

    // 合并内置仓库与设置中的自定义仓库；仅在用户尚未手动切换时应用默认项。
    function applyRegistryOptions(saved) {
      const options = REGISTRIES.map((item) => ({ value: item.value, label: item.label }));
      const seen = new Set(options.map((item) => item.value));
      let defaultHost = "";
      for (const reg of Array.isArray(saved) ? saved : []) {
        if (!reg || typeof reg !== "object") continue;
        const host = registryHost(reg.url);
        if (!host) continue;
        if (reg.isDefault) defaultHost = host;
        if (seen.has(host)) continue;
        seen.add(host);
        options.push({ value: host, label: `${reg.name || host} · ${host}` });
      }
      if (!options.length) return;
      const control = registryField.control;
      const current = control.value;
      control.replaceChildren(...options.map((item) => el("option", { value: item.value }, item.label)));
      const keep = options.some((item) => item.value === current) ? current : options[0].value;
      control.value = !registryTouched && defaultHost && options.some((item) => item.value === defaultHost)
        ? defaultHost
        : keep;
    }

    const contextRegistries = ctx && ctx.engineContext && ctx.engineContext.settings
      ? ctx.engineContext.settings.registries
      : null;
    if (Array.isArray(contextRegistries) && contextRegistries.length) {
      applyRegistryOptions(contextRegistries);
    }

    const quickWrap = el(
      "div",
      { class: "cm-chips", style: { marginBlock: "2px" } },
      el("span", { class: "cm-caption", style: { alignSelf: "center" } }, "常用推荐："),
      ...SUGGESTIONS.map((text) =>
        el(
          "button",
          {
            class: "cm-chip cm-mono",
            type: "button",
            title: `填入 ${text}`,
            "aria-label": `填入镜像引用 ${text}`,
            onClick: () => {
              refField.control.value = text;
              refField.setError("");
              refField.control.focus();
            },
          },
          el("span", { class: "cm-chip-text" }, text),
        ),
      ),
    );

    const feedbackHost = el("div");
    const progressHost = el("div");

    const body = el(
      "div",
      { class: "cm-stack", style: { gap: "10px" } },
      form,
      quickWrap,
      feedbackHost,
      progressHost,
    );

    const closeBtn = button("关闭", { variant: "secondary", onClick: () => handle.close() });
    const pullBtn = button("开始拉取", { variant: "primary", icon: "download" });
    const cancelBtn = button("取消拉取", {
      variant: "danger-ghost",
      icon: "x",
      onClick: () => {
        if (!activePull) return;
        try {
          activePull.cancel();
        } catch {
          /* ignore */
        }
      },
    });
    cancelBtn.hidden = true;

    const handle = openTracked({
      title: "拉取镜像",
      help: "按镜像层（layer）逐层展示 Downloading 下载、Extracting 解压、Complete 完成。",
      body,
      wide: true,
      actions: [closeBtn, cancelBtn, pullBtn],
      onClose: () => {
        dialogClosed = true;
        if (activePull) {
          try {
            activePull.cancel();
          } catch {
            /* ignore */
          }
          activePull = null;
        }
      },
    });

    // 非阻塞刷新设置中的仓库列表（默认加速仓库会预先选中）。
    api.getSettings()
      .catch(() => null)
      .then((settings) => {
        if (!alive || dialogClosed) return;
        const saved = settings && Array.isArray(settings.registries) ? settings.registries : [];
        if (saved.length) applyRegistryOptions(saved);
      });

    function setRunning(running) {
      pullBtn.hidden = running;
      cancelBtn.hidden = !running;
      closeBtn.disabled = false;
      refField.control.disabled = running;
      registryField.control.disabled = running;
    }

    async function startPull() {
      const reference = String(refField.control.value || "").trim();
      if (!reference) {
        refField.setError("请输入要拉取的镜像引用，例如 nginx:alpine。");
        refField.control.focus();
        return;
      }
      refField.setError("");
      feedbackHost.replaceChildren();
      progressHost.replaceChildren();
      const panel = createProgressPanel();
      progressHost.append(panel.root);

      buttonBusy(pullBtn, true, "拉取中");
      setRunning(true);
      activePull = api.pullImage(reference, registryField.control.value, (event) => {
        if (!alive) return;
        panel.update(event || {});
      });

      try {
        const result = await activePull.promise;
        activePull = null;
        if (!alive) return;
        const finalLayers = (Array.isArray(result.layers) ? result.layers : []).map((layer) => ({
          ...layer,
          status: "Pull complete",
          percent: 100,
        }));
        panel.update({ stage: "完成", percent: 100, layers: finalLayers, line: `已拉取 ${result.reference}` });
        feedbackHost.replaceChildren(
          feedback(
            `镜像 ${result.reference} 拉取完成${result.image ? ` · ${fmtBytes(result.image.sizeBytes)}` : ""}。`,
            "success",
            { title: "拉取成功" },
          ),
        );
        setRunning(false);
        buttonBusy(pullBtn, false);
        pullBtn.hidden = false;
        const idleLabel = pullBtn.querySelector(".cm-btn-label");
        if (idleLabel) idleLabel.textContent = "再次拉取";
        else pullBtn.append(el("span", { class: "cm-btn-label" }, "再次拉取"));
        toast(`已拉取 ${result.reference}`, "success");
        await refresh(true);
      } catch (err) {
        activePull = null;
        if (!alive) return;
        setRunning(false);
        buttonBusy(pullBtn, false);
        if (err && err.code === "CANCELLED") {
          feedbackHost.replaceChildren(feedback("已取消拉取。", "warning"));
          return;
        }
        feedbackHost.replaceChildren(
          feedback(err && err.message ? err.message : "拉取失败", "danger", {
            title: "拉取失败",
            details: err && err.details,
            command: err && err.command,
          }),
        );
      }
    }

    pullBtn.addEventListener("click", startPull);
    refField.control.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        startPull();
      }
    });
  }

  // -------------------------------------------------------------------------
  // 标签管理
  // -------------------------------------------------------------------------

  function openTagDialog(image) {
    let current = image;
    const tagHost = el("div", { class: "cm-stack", style: { gap: "4px" } });

    const addField = inputField({
      label: "新增标签",
      placeholder: "repo:tag，例如 myteam/nginx:1.27",
      mono: true,
      className: "is-wide",
      hint: "形如 repo:tag，可带仓库前缀。",
      onInput: () => addField.setError(""),
    });
    const addBtn = button("添加标签", { variant: "secondary", icon: "plus" });

    function renderTags() {
      tagHost.replaceChildren();
      subtitleEl.textContent = `${current.repoTags.length} 个标签`;
      if (!current.repoTags.length) {
        tagHost.append(
          emptyState({
            title: "没有标签（悬空镜像）",
            body: "可以添加一个 repo:tag 让镜像重新可被引用，或直接删除该镜像。",
            icon: "tag",
          }),
        );
        return;
      }
      for (const tag of current.repoTags.slice()) {
        const removeBtn = button("", {
          variant: "danger-ghost",
          icon: "trash",
          compact: true,
          ariaLabel: `移除标签 ${tag}`,
          title: current.repoTags.length === 1 ? "移除最后一个标签会使镜像变为悬空" : `移除标签 ${tag}`,
        });
        removeBtn.addEventListener("click", async () => {
          buttonBusy(removeBtn, true, "");
          try {
            const updated = await api.removeImageTag(current.id, tag);
            if (!alive) return;
            applyImageUpdate(updated);
            current = updated;
            renderTags();
            toast(`已移除标签 ${tag}`, "success");
            ctx.refreshShell?.();
          } catch (err) {
            if (!alive) return;
            toast(err && err.message ? err.message : "移除标签失败", "danger");
          } finally {
            if (removeBtn.isConnected) buttonBusy(removeBtn, false);
          }
        });
        tagHost.append(
          el(
            "div",
            { class: "cm-row", style: { minWidth: "0", gap: "6px", padding: "2px 0" } },
            el("span", { class: "cm-mono cm-truncate", title: tag, style: { flex: "1 1 auto", minWidth: "0" } }, tag),
            copyButton(tag, ""),
            removeBtn,
          ),
        );
      }
    }

    const subtitleEl = el("span", { class: "cm-caption" }, `${image.repoTags.length} 个标签`);
    const meta = metaGrid(
      [
        { label: "镜像 ID", value: shortId(image.id, 16), mono: true, copyText: image.id },
        { label: "架构", value: image.architecture || "—", mono: true },
        { label: "体积", value: fmtBytes(image.sizeBytes) },
        { label: "创建时间", value: fmtDateTime(image.created) },
      ],
      { compact: true, columns: 2 },
    );

    const body = el(
      "div",
      { class: "cm-stack", style: { gap: "10px" } },
      meta,
      el("div", { class: "cm-row", style: { justifyContent: "space-between" } }, subtitleEl),
      tagHost,
      el(
        "div",
        { class: "cm-field-grid", style: { alignItems: "end" } },
        addField,
        el("div", { class: "cm-row", style: { alignItems: "flex-end", paddingBlockEnd: "2px" } }, addBtn),
      ),
    );

    addBtn.addEventListener("click", async () => {
      const tag = String(addField.control.value || "").trim();
      if (!tag) {
        addField.setError("请输入形如 repo:tag 的标签。");
        addField.control.focus();
        return;
      }
      if (!/^[A-Za-z0-9][A-Za-z0-9_.\-/]*:\S+$/.test(tag)) {
        addField.setError(`标签 "${tag}" 不合法，应形如 repo:tag。`);
        return;
      }
      buttonBusy(addBtn, true, "添加中");
      try {
        const updated = await api.addImageTag(current.id, tag);
        if (!alive) return;
        applyImageUpdate(updated);
        current = updated;
        addField.control.value = "";
        addField.setError("");
        renderTags();
        toast(`已添加标签 ${tag}`, "success");
        ctx.refreshShell?.();
      } catch (err) {
        if (!alive) return;
        addField.setError(err && err.message ? err.message : "添加标签失败");
      } finally {
        if (addBtn.isConnected) buttonBusy(addBtn, false);
      }
    });

    const closeBtn = button("关闭", { variant: "secondary" });
    const handle = openTracked({
      title: "标签管理",
      help: "docker tag 让同一镜像再指向一个 repo:tag；移除最后一个标签后镜像会变为悬空（<none>），只能按镜像 ID 引用。",
      body,
      actions: [closeBtn],
      wide: true,
    });
    closeBtn.addEventListener("click", () => handle.close());

    renderTags();
  }

  function applyImageUpdate(updated) {
    const index = images.findIndex((item) => item.id === updated.id);
    if (index >= 0) images[index] = updated;
    paint();
  }

  // -------------------------------------------------------------------------
  // 删除 / 清理
  // -------------------------------------------------------------------------

  async function removeImageNow(img, force) {
    try {
      const result = await api.removeImage(img.id, { force });
      if (!alive) return;
      toast(
        `已删除镜像 ${imageLabel(img)}${result && result.reclaimedBytes ? `，回收 ${fmtBytes(result.reclaimedBytes)}` : ""}`,
        "success",
      );
      await refresh(true);
    } catch (err) {
      if (!alive) return;
      toast(err && err.message ? err.message : "删除镜像失败", "danger");
    }
  }

  async function requestDelete(img, alreadyForce = false) {
    if (img.inUse && !alreadyForce) {
      const confirmed = await confirmDialog({
        title: "镜像正在被使用",
        message: el(
          "div",
          { class: "cm-stack", style: { gap: "6px" } },
          el(
            "p",
            null,
            `镜像 ${imageLabel(img)} 正被 ${img.containers.length} 个容器使用。强制删除会移除本地镜像记录，这些容器将无法再用它重建。`,
          ),
          el("p", { class: "cm-caption" }, `引用容器：${img.containers.join("、")}`),
        ),
        confirmLabel: "强制删除",
        cancelLabel: "取消",
        danger: true,
      });
      if (confirmed) await removeImageNow(img, true);
      return;
    }
    const confirmed = await confirmDialog({
      title: "删除镜像",
      message: `确定删除镜像 ${imageLabel(img)}？该操作不可撤销。`,
      confirmLabel: "删除",
      danger: true,
    });
    if (confirmed) await removeImageNow(img, alreadyForce);
  }

  function openPruneDialog() {
    const dangling = images.filter((img) => img.dangling && img.unused);
    const unused = images.filter((img) => img.unused);
    const danglingBytes = dangling.reduce((sum, img) => sum + (img.sizeBytes || 0), 0);
    const unusedBytes = unused.reduce((sum, img) => sum + (img.sizeBytes || 0), 0);
    if (!dangling.length && !unused.length) {
      toast("没有可清理的悬空或未使用镜像", "info");
      return;
    }
    confirmDialog({
      title: "清理镜像",
      message: el(
        "div",
        { class: "cm-stack", style: { gap: "6px" } },
        el(
          "p",
          null,
          dangling.length
            ? `将清理 ${dangling.length} 个悬空镜像，预计释放 ${fmtBytes(danglingBytes)}。`
            : "没有悬空镜像需要清理。",
          helpTip(
            "悬空镜像（<none>）没有任何 repo:tag，也不被容器引用；默认只清理这一类，勾选下方选项才会清理带标签的未使用镜像。",
            "清理范围",
          ),
        ),
        dangling.length
          ? el("p", { class: "cm-caption cm-mono cm-truncate", title: dangling.map(imageLabel).join("、") }, `悬空：${dangling.map(imageLabel).join("、")}`)
          : null,
      ),
      confirmLabel: "开始清理",
      danger: true,
      checkbox: {
        label: `同时清理所有未被容器使用的镜像（${unused.length} 个，约 ${fmtBytes(unusedBytes)}）`,
        defaultChecked: false,
      },
    }).then(async (result) => {
      const confirmed = result && typeof result === "object" ? result.confirmed : Boolean(result);
      const checked = result && typeof result === "object" ? Boolean(result.checked) : false;
      if (!confirmed) return;
      try {
        const res = await api.pruneImages({ allUnused: checked });
        if (!alive) return;
        toast(`已清理 ${res.removedCount} 个镜像，释放 ${fmtBytes(res.reclaimedBytes)}`, "success");
        await refresh(true);
      } catch (err) {
        if (!alive) return;
        toast(err && err.message ? err.message : "清理镜像失败", "danger");
      }
    });
  }

  // -------------------------------------------------------------------------
  // 生命周期
  // -------------------------------------------------------------------------

  await loadImages({ initial: true });

  return {
    destroy() {
      alive = false;
      if (activePull) {
        try {
          activePull.cancel();
        } catch {
          /* ignore */
        }
        activePull = null;
      }
      closeDialogs();
      root.replaceChildren();
    },
    focusSearch() {
      const input = page.querySelector(".cm-search-input");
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
