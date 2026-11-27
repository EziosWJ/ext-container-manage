/**
 * web/views/overview.js — 概览
 *
 * 桌面优先的紧凑布局：动作栏 → 引擎信息条 → 4 列摘要带 → 资源监控 / 磁盘双栏 → 需关注容器。
 * 数据只读取快照，不做任何自动轮询；趋势图表需要用户显式点击「刷新采样」。
 */

import api from "../api.js";
import {
  el,
  button,
  badge,
  section,
  compactTable,
  metricSparkline,
  diskBar,
  errorToStateView,
  openDialog,
  checkboxField,
  toast,
  buttonBusy,
  copyButton,
  helpTip,
} from "../components.js";
import { fmtBytes, fmtPercent, fmtRelative, statusLabel, statusTone } from "../format.js";

const DISK_TONES = {
  images: "accent",
  containers: "info",
  volumes: "success",
  "build-cache": "warning",
};

export async function mount(root, ctx, route) {
  let destroyed = false;
  const page = el("div", { class: "cm-page" });
  root.replaceChildren(page);

  const signal = ctx.signal;
  const stopped = () => destroyed || Boolean(signal && signal.aborted);

  // 窄窗摘要带改为 2×2，避免四列把标签压成省略号。
  let summaryNode = null;
  const narrowQuery = typeof window.matchMedia === "function" ? window.matchMedia("(max-width: 599px)") : null;
  const applySummaryLayout = () => {
    if (!summaryNode) return;
    const narrow = Boolean(narrowQuery && narrowQuery.matches);
    summaryNode.style.gridTemplateColumns = narrow ? "repeat(2, minmax(0, 1fr))" : "";
    [...summaryNode.children].forEach((cell, index) => {
      if (narrow && index >= 2) {
        cell.style.borderBlockStart = "1px solid var(--godesk-divider)";
        if (index === 2) cell.style.borderInlineStart = "0";
      } else {
        cell.style.borderBlockStart = "";
        cell.style.borderInlineStart = "";
      }
    });
  };
  if (narrowQuery) {
    if (typeof narrowQuery.addEventListener === "function") narrowQuery.addEventListener("change", applySummaryLayout);
    else if (typeof narrowQuery.addListener === "function") narrowQuery.addListener(applySummaryLayout);
  }

  /* ---------------------------------------------------------------------- */
  /* 顶部动作栏                                                             */
  /* ---------------------------------------------------------------------- */

  function engineSelector() {
    const context = ctx.engineContext;
    const engines = (context && context.engines) || [];
    const online = engines.filter((engine) => engine.online);
    if (online.length <= 1) {
      const engine = online[0] || (context && context.engine);
      return el(
        "div",
        { class: "cm-row", style: { gap: "8px", minWidth: "0" } },
        el("span", { class: "cm-dot", dataset: { tone: engine ? "success" : "neutral" } }),
        el("span", { style: { fontWeight: "600" } }, engine ? engine.name : "未连接引擎"),
        engine ? badge(engine.version, "neutral", { mono: true }) : null,
        engine ? badge(engine.rootless ? "Rootless" : "Rootful", engine.rootless ? "info" : "neutral") : null,
      );
    }
    const strip = el("div", { class: "cm-engine-strip", role: "group", "aria-label": "切换容器引擎" });
    for (const engine of online) {
      const option = el("button", {
        class: "cm-engine-option",
        type: "button",
        "aria-pressed": engine.active ? "true" : "false",
        title: `切换到 ${engine.name} ${engine.version}`,
      });
      option.append(
        el("span", { class: "cm-dot", dataset: { tone: "success" } }),
        el(
          "span",
          { class: "cm-stack", style: { gap: "0", minWidth: "0" } },
          el("span", { class: "cm-engine-name" }, engine.name),
          el("span", { class: "cm-caption cm-mono cm-truncate" }, `${engine.version} · ${engine.rootless ? "Rootless" : "Rootful"}`),
        ),
        engine.active ? badge("当前", "info") : null,
      );
      option.addEventListener("click", () => void switchEngine(option, engine));
      strip.append(option);
    }
    return strip;
  }

  function actionsRow() {
    const refreshBtn = button("刷新快照", { variant: "secondary", compact: true, icon: "refresh-cw" });
    refreshBtn.dataset.cmFocus = "refresh";
    refreshBtn.addEventListener("click", () => void refreshSnapshot(refreshBtn));

    return el(
      "div",
      { class: "cm-page-actions" },
      refreshBtn,
      button("新建容器", {
        variant: "secondary",
        compact: true,
        icon: "plus",
        onClick: () => ctx.navigate("#/containers?action=create"),
      }),
      button("部署 Compose", {
        variant: "primary",
        compact: true,
        icon: "layers",
        onClick: () => ctx.navigate("#/compose?action=new"),
      }),
    );
  }

  /* ---------------------------------------------------------------------- */
  /* 引擎信息条                                                             */
  /* ---------------------------------------------------------------------- */

  function infoStrip(overview) {
    const engine = overview.engine || {};
    const caps = engine.capabilities || {};
    const capabilityBadges = [];
    if (caps.compose) capabilityBadges.push(badge("Compose", "neutral", { mono: true }));
    if (caps.pods) capabilityBadges.push(badge("Pods", "neutral", { mono: true }));
    if (caps.quadlet) capabilityBadges.push(badge("Quadlet", "neutral", { mono: true }));

    return el(
      "div",
      {
        class: "cm-row",
        style: {
          flexWrap: "wrap",
          gap: "4px 14px",
          padding: "6px 10px",
          border: "1px solid var(--cm-border-soft)",
          borderRadius: "var(--godesk-radius-control)",
          background: "var(--godesk-surface)",
        },
      },
      el(
        "span",
        { class: "cm-row", style: { gap: "6px", minWidth: "0" } },
        el("span", { class: "cm-dot", dataset: { tone: "success" } }),
        el("span", { class: "cm-truncate", style: { fontWeight: "600" } }, `${engine.name || "引擎"} ${engine.version || ""}`),
      ),
      el("span", { class: "cm-caption" }, `Compose ${engine.composeVersion || "未安装"}`),
      el(
        "span",
        { class: "cm-row cm-caption", style: { gap: "4px", minWidth: "0" } },
        el(
          "span",
          { class: "cm-mono cm-truncate", style: { maxWidth: "260px" }, title: engine.socket || "" },
          engine.socket || "—",
        ),
        engine.socket ? copyButton(engine.socket, "复制 Socket 路径") : null,
      ),
      badge(engine.rootless ? "Rootless" : "Rootful", engine.rootless ? "info" : "neutral"),
      capabilityBadges.length
        ? el("span", { class: "cm-row", style: { gap: "4px", flexWrap: "wrap" } }, capabilityBadges)
        : el("span", { class: "cm-caption" }, "无扩展能力"),
    );
  }

  /* ---------------------------------------------------------------------- */
  /* 摘要带                                                                 */
  /* ---------------------------------------------------------------------- */

  function summaryCell({ href, title, value, label, trend, trendTone }) {
    const cell = el("a", {
      href,
      title: title || null,
      style: { display: "block", color: "inherit", textDecoration: "none" },
    });
    const trendClass = trendTone === "danger"
      ? "cm-summary-trend is-down"
      : trendTone === "success"
        ? "cm-summary-trend is-up"
        : "cm-summary-trend";
    cell.append(
      el("span", { class: "cm-summary-value" }, value),
      el("span", { class: "cm-summary-label" }, label),
      trend ? el("span", { class: trendClass, style: { display: "block" } }, trend) : null,
    );
    return cell;
  }

  function summaryStrip(overview) {
    const counts = overview.counts || {};
    const unhealthy = counts.containersUnhealthy || 0;
    const stoppedCount = counts.containersStopped || 0;
    const containersTrend = unhealthy > 0
      ? `${unhealthy} 个健康异常`
      : stoppedCount > 0
        ? `${stoppedCount} 个已停止`
        : "全部运行中";
    const containersTrendTone = unhealthy > 0 ? "danger" : stoppedCount > 0 ? "warning" : "success";

    const strip = el("div", { class: "cm-summary-strip" });
    strip.append(
      summaryCell({
        href: unhealthy > 0 ? "#/containers?status=unhealthy" : "#/containers",
        title: "查看容器列表",
        value: `${counts.containersRunning || 0} / ${counts.containersTotal || 0}`,
        label: "容器 · 运行 / 总数",
        trend: containersTrend,
        trendTone: containersTrendTone,
      }),
      summaryCell({
        href: "#/compose",
        title: "查看 Compose 项目",
        value: `${counts.composeTotal || 0}`,
        label: "Compose 项目",
        trend: `${counts.composeRunning || 0} 个运行中`,
        trendTone: counts.composeRunning > 0 ? "success" : "neutral",
      }),
      summaryCell({
        href: "#/images",
        title: "查看镜像",
        value: `${counts.imagesTotal || 0}`,
        label: "镜像",
        trend: `${fmtBytes(counts.imagesSizeBytes || 0)} · 悬空 ${counts.imagesDangling || 0}`,
        trendTone: counts.imagesDangling > 0 ? "warning" : "neutral",
      }),
    );

    const networkCell = el("div", { class: "cm-summary-cell" });
    const valueRow = el("span", { class: "cm-summary-value" });
    valueRow.append(
      el("a", { href: "#/networks", style: { color: "inherit" }, title: "查看网络" }, String(counts.networksTotal || 0)),
      " / ",
      el("a", { href: "#/volumes", style: { color: "inherit" }, title: "查看存储卷" }, String(counts.volumesTotal || 0)),
    );
    const trendParts = [`未使用卷 ${counts.volumesUnused || 0}`];
    if (counts.podsTotal) trendParts.push(`Pods ${counts.podsRunning || 0}/${counts.podsTotal}`);
    networkCell.append(
      valueRow,
      el("span", { class: "cm-summary-label" }, "网络 / 存储卷"),
      el("span", {
        class: "cm-summary-trend",
        style: { display: "block" },
        dataset: { tone: counts.volumesUnused > 0 ? "warning" : "neutral" },
      }, trendParts.join(" · ")),
    );
    strip.append(networkCell);
    summaryNode = strip;
    applySummaryLayout();
    return strip;
  }

  /* ---------------------------------------------------------------------- */
  /* 资源监控 + 磁盘双栏                                                    */
  /* ---------------------------------------------------------------------- */

  function statBlock(valueEl, caption) {
    return el("div", { class: "cm-stack", style: { gap: "0", minWidth: "0" } }, valueEl, el("span", { class: "cm-caption" }, caption));
  }

  function monitorCard(overview) {
    const resources = overview.resources || {};
    const history = Array.isArray(resources.history) ? resources.history : [];
    const memPercent = resources.memTotalBytes > 0
      ? (resources.memUsedBytes / resources.memTotalBytes) * 100
      : 0;

    const sampleBtn = button("刷新采样", { variant: "ghost", compact: true, icon: "activity" });
    sampleBtn.dataset.cmFocus = "sample";
    sampleBtn.addEventListener("click", () => void refreshSnapshot(sampleBtn));

    const card = el("div", { class: "cm-overview-card" });
    const head = el(
      "div",
      { class: "cm-card-head" },
      el(
        "div",
        { class: "cm-heading-with-help" },
        el("h3", { class: "cm-card-title" }, "资源占用"),
        helpTip("仅展示当前手动或按需采样得到的快照，不进行后台持续轮询。", "资源占用"),
      ),
      el("div", { class: "cm-row", style: { gap: "8px" } },
        el("span", { class: "cm-caption" }, `${history.length} 个采样点`),
        sampleBtn),
    );

    const stats = el(
      "div",
      { class: "cm-row", style: { gap: "22px", flexWrap: "wrap", alignItems: "baseline" } },
      statBlock(el("span", { class: "cm-card-value" }, fmtPercent(resources.cpuPercent || 0, 1)), `CPU · ${resources.cpuCores || 0} 核`),
      statBlock(
        el("span", { class: "cm-card-value" }, `${fmtBytes(resources.memUsedBytes || 0)} / ${fmtBytes(resources.memTotalBytes || 0)}`),
        `内存 · ${fmtPercent(memPercent, 1)}`,
      ),
    );

    const cpuSpark = metricSparkline({
      values: history.map((point) => point.cpu),
      max: 100,
      unit: "%",
      label: "CPU 使用率",
      tone: "accent",
      height: 56,
    });
    cpuSpark.style.flex = "1 1 220px";
    cpuSpark.style.minWidth = "160px";

    const memSpark = metricSparkline({
      values: history.map((point) => point.mem),
      max: 100,
      unit: "%",
      label: "内存使用率",
      tone: "info",
      height: 56,
    });
    memSpark.style.flex = "1 1 220px";
    memSpark.style.minWidth = "160px";

    const trends = el("div", { class: "cm-row", style: { gap: "12px", alignItems: "stretch", flexWrap: "wrap" } }, cpuSpark, memSpark);

    const topRows = Array.isArray(resources.topContainers) ? resources.topContainers : [];
    const topTable = compactTable({
      columns: [
        {
          key: "name",
          label: "容器",
          render: (row) => el("span", { class: "cm-cell-title cm-truncate" }, row.name),
        },
        {
          key: "cpu",
          label: "CPU",
          align: "right",
          mono: true,
          render: (row) => fmtPercent(row.cpuPercent || 0, 1),
        },
        {
          key: "mem",
          label: "内存",
          align: "right",
          mono: true,
          hideBelow: "md",
          render: (row) => fmtBytes(row.memUsedBytes || 0),
        },
      ],
      rows: topRows,
      label: "CPU 占用最高的容器",
      emptyText: "暂无运行中的容器",
      onRowClick: (row) => ctx.navigate(`#/containers/${row.id}`),
    });

    card.append(
      head,
      el(
        "div",
        { class: "cm-stack", style: { gap: "10px" } },
        stats,
        trends,
        el("h4", { class: "cm-card-title", style: { margin: "2px 0 0", fontSize: "0.8125rem" } }, "消耗最高的容器"),
        topTable,
      ),
    );
    return card;
  }

  function diskCard(overview) {
    const disk = overview.disk || { totalBytes: 0, reclaimableBytes: 0, breakdown: [] };
    const breakdown = Array.isArray(disk.breakdown) ? disk.breakdown : [];

    const pruneBtn = button("清理未使用资源", {
      variant: "danger-ghost",
      compact: true,
      icon: "eraser",
      disabled: disk.reclaimableBytes <= 0,
      title: disk.reclaimableBytes > 0 ? `可回收 ${fmtBytes(disk.reclaimableBytes)}` : "没有可回收的资源",
    });
    pruneBtn.dataset.cmFocus = "prune";
    pruneBtn.addEventListener("click", () => openPruneDialog(overview));

    const card = el("div", { class: "cm-overview-card" });
    const head = el(
      "div",
      { class: "cm-card-head" },
      el(
        "div",
        { class: "cm-heading-with-help" },
        el("h3", { class: "cm-card-title" }, "磁盘占用"),
        helpTip("可回收空间包含悬空/未引用镜像、已停止容器的可写层以及未挂载的存储卷。", "磁盘占用"),
      ),
      el("div", { class: "cm-row", style: { gap: "8px", flexWrap: "wrap", justifyContent: "flex-end" } },
        el("span", { class: "cm-caption" }, `${fmtBytes(disk.totalBytes)} · 可回收 ${fmtBytes(disk.reclaimableBytes)}`),
        pruneBtn),
    );

    const bar = diskBar({
      items: breakdown.map((entry) => ({
        key: entry.key,
        label: entry.label,
        sizeBytes: entry.sizeBytes,
        reclaimableBytes: entry.reclaimableBytes,
        tone: DISK_TONES[entry.key] || "info",
      })),
      totalBytes: disk.totalBytes,
      label: "分类占用",
    });

    const table = compactTable({
      columns: [
        { key: "label", label: "分类" },
        { key: "count", label: "数量", align: "right", mono: true },
        { key: "sizeBytes", label: "占用", align: "right", mono: true, render: (row) => fmtBytes(row.sizeBytes) },
        {
          key: "reclaimableBytes",
          label: "可回收",
          align: "right",
          mono: true,
          hideBelow: "md",
          render: (row) => fmtBytes(row.reclaimableBytes),
        },
      ],
      rows: breakdown,
      label: "磁盘分类占用",
      emptyText: "暂无可统计的磁盘数据",
    });

    card.append(head, el("div", { class: "cm-stack", style: { gap: "10px" } }, bar, table));
    return card;
  }

  /* ---------------------------------------------------------------------- */
  /* 需关注的容器                                                           */
  /* ---------------------------------------------------------------------- */

  function restartButton(row) {
    const btn = button("重启", { variant: "ghost", compact: true, icon: "rotate-cw", ariaLabel: `重启 ${row.name}` });
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      void restartContainer(row, btn);
    });
    return btn;
  }

  function logsButton(row) {
    return button("日志", {
      variant: "ghost",
      compact: true,
      icon: "file-text",
      ariaLabel: `查看 ${row.name} 的日志`,
      onClick: (event) => {
        event.stopPropagation();
        ctx.navigate(`#/containers/${row.id}/logs`);
      },
    });
  }

  function attentionSection(overview) {
    const items = Array.isArray(overview.attentionContainers) ? overview.attentionContainers : [];
    const healthy = el(
      "div",
      { class: "cm-row", style: { gap: "6px", padding: "10px 12px" } },
      el("span", { class: "cm-dot", dataset: { tone: "success" } }),
      el("span", { class: "cm-caption" }, "全部容器运行健康"),
    );

    const table = compactTable({
      columns: [
        {
          key: "name",
          label: "容器",
          render: (row) => el(
            "span",
            { class: "cm-stack", style: { gap: "0", minWidth: "0" } },
            el("span", { class: "cm-cell-title cm-truncate" }, row.name),
            el("span", { class: "cm-cell-sub cm-truncate" }, row.image),
          ),
        },
        {
          key: "state",
          label: "状态",
          render: (row) => badge(
            statusLabel(row.displayState || row.state),
            statusTone(row.displayState || row.state),
            { dot: true },
          ),
        },
        {
          key: "status",
          label: "说明",
          hideBelow: "md",
          render: (row) => el("span", { class: "cm-caption cm-truncate", title: row.status }, row.status),
        },
        {
          key: "created",
          label: "创建",
          hideBelow: "md",
          mono: true,
          render: (row) => el("span", { class: "cm-caption" }, fmtRelative(row.created)),
        },
        {
          key: "actions",
          label: "操作",
          align: "right",
          render: (row) => el(
            "div",
            { class: "cm-row", style: { gap: "4px", justifyContent: "flex-end" } },
            restartButton(row),
            logsButton(row),
          ),
        },
      ],
      rows: items,
      label: "需关注的容器",
      emptyText: "没有需要关注的容器",
      onRowClick: (row) => ctx.navigate(`#/containers/${row.id}`),
    });

    return section({
      title: "需关注的容器",
      help: "列出健康检查失败、以非零状态退出或处于重启循环的容器。",
      actions: button("全部容器", {
        variant: "ghost",
        compact: true,
        icon: "arrow-right",
        onClick: () => ctx.navigate("#/containers"),
      }),
      flush: true,
      children: [items.length > 0 ? table : healthy],
    });
  }

  /* ---------------------------------------------------------------------- */
  /* 数据装载与渲染                                                         */
  /* ---------------------------------------------------------------------- */

  function renderError(error) {
    page.replaceChildren(
      errorToStateView(error, {
        onRetry: async () => {
          await ctx.refreshShell();
          await load();
        },
        onOpenSettings: () => ctx.navigate("#/settings"),
      }),
    );
  }

  function renderContent(overview) {
    const focusKey = document.activeElement && document.activeElement.dataset
      ? document.activeElement.dataset.cmFocus
      : null;
    const grid = el("div", { class: "cm-overview-grid" });
    grid.append(monitorCard(overview), diskCard(overview));

    const head = el("div", { class: "cm-page-head" }, engineSelector(), actionsRow());
    const info = infoStrip(overview);
    const summary = summaryStrip(overview);
    const attention = attentionSection(overview);
    // 窄窗下 .cm-page 是 flex 列，固定信息行不允许被压缩，溢出交给 .cm-view 滚动。
    for (const node of [head, info, summary, attention]) node.style.flex = "0 0 auto";

    page.replaceChildren(head, info, summary, grid, attention);

    if (focusKey) {
      const target = page.querySelector(`[data-cm-focus="${focusKey}"]`);
      if (target && typeof target.focus === "function") {
        try {
          target.focus({ preventScroll: true });
        } catch (error) {
          /* 忽略 focus 选项差异 */
        }
      }
    }
  }

  async function load(options = {}) {
    const contextError = ctx.engineContext && ctx.engineContext.ready === false
      ? ctx.engineContext.error
      : null;
    if (contextError) {
      renderError(contextError);
      return;
    }
    try {
      const overview = await api.getOverview({ refresh: Boolean(options.refresh) });
      if (stopped()) return;
      renderContent(overview);
    } catch (error) {
      if (stopped()) return;
      renderError(error);
    }
  }

  async function refreshSnapshot(btn) {
    if (btn) buttonBusy(btn, true, "刷新中…");
    try {
      await load({ refresh: true });
    } finally {
      if (btn && btn.isConnected) buttonBusy(btn, false);
    }
  }

  async function switchEngine(btn, engine) {
    if (engine.active) return;
    buttonBusy(btn, true, "切换中…");
    try {
      await api.switchEngine(engine.id);
      toast(`已切换至 ${engine.name}`, "success");
    } catch (error) {
      toast(error && error.message ? error.message : "切换引擎失败", "danger");
      if (btn.isConnected) buttonBusy(btn, false);
    }
  }

  async function restartContainer(row, btn) {
    buttonBusy(btn, true, "重启中…");
    try {
      await api.containerAction(row.id, "restart");
      toast(`已重启 ${row.name}`, "success");
      await ctx.refreshShell();
      await load();
    } catch (error) {
      toast(error && error.message ? error.message : "重启失败", "danger");
      if (btn.isConnected) buttonBusy(btn, false);
    }
  }

  /* ---------------------------------------------------------------------- */
  /* 清理未使用资源                                                         */
  /* ---------------------------------------------------------------------- */

  function reclaimableFor(overview, key) {
    const entry = (overview.disk.breakdown || []).find((item) => item.key === key);
    return entry ? entry.reclaimableBytes || 0 : 0;
  }

  function openPruneDialog(overview) {
    const counts = overview.counts || {};
    const boxes = {
      containers: checkboxField({
        label: `已停止容器（${counts.containersStopped || 0} 个）`,
        checked: true,
        hint: `可回收 ${fmtBytes(reclaimableFor(overview, "containers"))}`,
      }),
      images: checkboxField({
        label: `未被使用的镜像（悬空 ${counts.imagesDangling || 0} 个，含无引用标签）`,
        checked: true,
        hint: `可回收 ${fmtBytes(reclaimableFor(overview, "images"))}`,
      }),
      volumes: checkboxField({
        label: `未使用存储卷（${counts.volumesUnused || 0} 个）`,
        checked: true,
        hint: `可回收 ${fmtBytes(reclaimableFor(overview, "volumes"))}`,
      }),
    };

    const estimate = el("span", { class: "cm-num" }, "0 B");
    const estimateRow = el(
      "div",
      { class: "cm-row", style: { gap: "4px" } },
      el("span", { class: "cm-caption" }, "预计释放"),
      estimate,
    );

    const refreshEstimate = () => {
      const total = (boxes.containers.getValue() ? reclaimableFor(overview, "containers") : 0)
        + (boxes.images.getValue() ? reclaimableFor(overview, "images") : 0)
        + (boxes.volumes.getValue() ? reclaimableFor(overview, "volumes") : 0);
      estimate.textContent = fmtBytes(total);
    };
    for (const box of Object.values(boxes)) box.control.addEventListener("change", refreshEstimate);
    refreshEstimate();

    const dialog = openDialog({
      title: "清理未使用资源",
      help: "只删除未使用对象：运行中的容器与在用镜像不受影响。清理前请确认没有需要保留的已停止容器或旧镜像标签。",
      body: el(
        "div",
        { class: "cm-stack" },
        boxes.containers,
        boxes.images,
        boxes.volumes,
        estimateRow,
      ),
      actions: [
        { label: "取消", variant: "secondary", value: "cancel" },
        {
          label: "开始清理",
          variant: "danger",
          icon: "eraser",
          onClick: async (handle) => {
            const selection = {
              containers: boxes.containers.getValue(),
              images: boxes.images.getValue(),
              volumes: boxes.volumes.getValue(),
            };
            if (!selection.containers && !selection.images && !selection.volumes) {
              toast("请至少选择一类资源", "warning");
              return;
            }
            handle.close("prune");
            await runPrune(selection);
          },
        },
      ],
    });
    return dialog;
  }

  async function runPrune(selection) {
    const total = { removedCount: 0, reclaimedBytes: 0 };
    const accumulate = (result) => {
      total.removedCount += result.removedCount || 0;
      total.reclaimedBytes += result.reclaimedBytes || 0;
    };
    try {
      if (selection.containers) accumulate(await api.pruneContainers());
      if (selection.images) accumulate(await api.pruneImages({ allUnused: true }));
      if (selection.volumes) accumulate(await api.pruneVolumes());
    } catch (error) {
      toast(error && error.message ? error.message : "清理失败", "danger");
      return;
    }
    toast(`清理完成：删除 ${total.removedCount} 项，释放 ${fmtBytes(total.reclaimedBytes)}`, "success");
    await ctx.refreshShell();
    await load();
  }

  await load();

  return {
    destroy() {
      destroyed = true;
      if (narrowQuery) {
        if (typeof narrowQuery.removeEventListener === "function") narrowQuery.removeEventListener("change", applySummaryLayout);
        else if (typeof narrowQuery.removeListener === "function") narrowQuery.removeListener(applySummaryLayout);
      }
      summaryNode = null;
    },
    focusSearch() {
      // 概览没有搜索框：把焦点交给引擎选择器，避免 Ctrl+K 无响应。
      const target = page.querySelector(".cm-engine-strip button, .cm-page-actions button");
      if (target && typeof target.focus === "function") {
        target.focus();
        return true;
      }
      return false;
    },
  };
}
