/**
 * web/app.js — ext-container-manage 桌面应用壳层
 *
 * 职责：
 *  - 启动 GoDesk 同源主题同步（theme.js），并同步强调色。
 *  - 构建 100dvh 桌面壳层：Mica 导航栏 / 顶部命令栏 / 独立滚动主区 / 32px 状态栏。
 *  - Hash 路由解析、视图挂载、AbortController 取消过期渲染、脏表单离开保护。
 *  - 侧栏计数与 Podman 专属导航随引擎能力动态刷新；能力不匹配时回到概览。
 *
 * 约定（contract.md §6）：视图模块统一导出 mount(root, ctx, route)，
 * 返回 { destroy(), beforeLeave?(), focusSearch?() }。
 */

import api, { SCENARIOS, subscribeState } from "./api.js";
import { initThemeSync, getAppearance, setThemePreference, subscribeAppearance } from "./theme.js";
import { el, icon, button, badge, toast, stateView, errorToStateView, helpTip } from "./components.js";
import * as overviewView from "./views/overview.js";
import * as containersView from "./views/containers.js";
import * as composeView from "./views/compose.js";
import * as imagesView from "./views/images.js";
import * as networksView from "./views/networks.js";
import * as volumesView from "./views/volumes.js";
import { mountPods, mountQuadlet } from "./views/podman.js";
import * as settingsView from "./views/settings.js";

/* -------------------------------------------------------------------------- */
/* 路由表                                                                     */
/* -------------------------------------------------------------------------- */

const ROUTE_META = {
  overview: { title: "概览" },
  containers: { title: "容器" },
  compose: { title: "Compose" },
  images: { title: "镜像" },
  networks: { title: "网络" },
  volumes: { title: "存储卷" },
  pods: {
    title: "Pods",
    help: "Pod 是 Podman 的容器组：组内容器共享网络与挂载命名空间，可作为一个整体启动或停止。",
  },
  quadlet: {
    title: "Quadlet",
    help: "Quadlet 把容器配置写成 systemd 单元文件，由 systemd 托管启动、重启与开机自启。",
  },
  settings: { title: "设置" },
};

const KNOWN_ROUTES = new Set(Object.keys(ROUTE_META));

const SVG_NS = "http://www.w3.org/2000/svg";

/* -------------------------------------------------------------------------- */
/* 应用状态                                                                   */
/* -------------------------------------------------------------------------- */

const els = {};

let engineContext = null;
let active = { handle: null, controller: null, route: null };
let committedHash = "#/overview";
let renderToken = 0;
let stateSyncTimer = null;
let activeMenu = null;
let topbarHelpNode = null;
let redirecting = false;

function zeroCounts() {
  return {
    containersRunning: 0,
    containersStopped: 0,
    containersUnhealthy: 0,
    containersTotal: 0,
    composeRunning: 0,
    composeTotal: 0,
    imagesTotal: 0,
    imagesDangling: 0,
    imagesSizeBytes: 0,
    networksTotal: 0,
    volumesTotal: 0,
    volumesUnused: 0,
    podsRunning: 0,
    podsTotal: 0,
    quadletsTotal: 0,
  };
}

function currentHash() {
  return window.location.hash || "#/overview";
}

function parseRoute(hash) {
  const raw = String(hash === undefined || hash === null ? currentHash() : hash);
  const withoutHash = raw.replace(/^#/, "");
  const question = withoutHash.indexOf("?");
  const pathPart = question >= 0 ? withoutHash.slice(0, question) : withoutHash;
  const queryPart = question >= 0 ? withoutHash.slice(question + 1) : "";
  const segments = pathPart.split("/").filter((segment) => segment !== "");
  const name = (segments[0] || "overview").toLowerCase();
  const safeDecode = (value) => {
    try {
      return decodeURIComponent(value);
    } catch (error) {
      return value;
    }
  };
  return {
    name,
    id: segments[1] ? safeDecode(segments[1]) : null,
    tab: segments[2] ? safeDecode(segments[2]) : null,
    query: new URLSearchParams(queryPart),
    hash: raw,
  };
}

function navigate(hash) {
  const target = String(hash || "").startsWith("#") ? String(hash) : `#${hash || "#/overview"}`;
  if (currentHash() === target) {
    void render(parseRoute(target), { force: true });
    return;
  }
  window.location.hash = target;
}

function routeMetaText(route) {
  if (!ROUTE_META[route.name]) return { title: "页面不存在" };
  if (route.name === "containers" && route.id) {
    return { title: "容器详情" };
  }
  if (route.name === "compose" && route.id) {
    return { title: route.id };
  }
  return ROUTE_META[route.name];
}

/* -------------------------------------------------------------------------- */
/* 侧栏 / 状态栏小工具                                                        */
/* -------------------------------------------------------------------------- */

function engineTone(engine) {
  if (!engine) return "neutral";
  switch (engine.status) {
    case "online":
      return "success";
    case "stopped":
      return "warning";
    case "permission_denied":
    case "error":
      return "danger";
    default:
      return "neutral";
  }
}

function engineStatusText(engine) {
  if (!engine) return "未连接";
  switch (engine.status) {
    case "online":
      return "在线";
    case "stopped":
      return "已停止";
    case "permission_denied":
      return "权限不足";
    case "not_installed":
      return "未安装";
    default:
      return "请求异常";
  }
}

function scenarioById(id) {
  return SCENARIOS.find((item) => item.id === id) || null;
}

/* -------------------------------------------------------------------------- */
/* 弹出菜单（引擎切换 / 演示场景），复用 cm-menu-popover 视觉                    */
/* -------------------------------------------------------------------------- */

function menuFocusables(pop) {
  return Array.from(pop.querySelectorAll('[role="menuitem"]')).filter((node) => !node.disabled);
}

function focusQuietly(node) {
  if (!node) return;
  try {
    node.focus({ preventScroll: true });
  } catch (error) {
    /* 老浏览器忽略 focus 选项 */
  }
}

function closeMenu(restoreFocus) {
  const ctx = activeMenu;
  if (!ctx) return;
  activeMenu = null;
  ctx.pop.remove();
  if (ctx.trigger.isConnected) {
    ctx.trigger.setAttribute("aria-expanded", "false");
    if (restoreFocus) focusQuietly(ctx.trigger);
  }
}

function placeMenu(pop, trigger) {
  const rect = trigger.getBoundingClientRect();
  const menuRect = pop.getBoundingClientRect();
  const gutter = 8;
  let left = rect.left;
  left = Math.max(gutter, Math.min(left, window.innerWidth - menuRect.width - gutter));
  const spaceBelow = window.innerHeight - rect.bottom - gutter;
  const top = spaceBelow >= menuRect.height ? rect.bottom + 4 : Math.max(gutter, rect.top - menuRect.height - 4);
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;
}

function openMenu(trigger, config) {
  closeMenu(false);
  const pop = el("div", {
    class: "cm-menu-popover",
    role: "menu",
    "aria-label": config.label || "菜单",
  });
  pop.style.zIndex = "2000";
  if (config.maxHeight) {
    pop.style.maxHeight = `${config.maxHeight}px`;
    pop.style.overflowY = "auto";
  }

  for (const item of config.items || []) {
    if (!item) continue;
    if (item.divider) {
      pop.append(el("div", { class: "cm-menu-divider", role: "separator" }));
      continue;
    }
    if (item.heading) {
      pop.append(el("div", { class: "cm-menu-label", role: "presentation" }, item.heading));
      continue;
    }
    const lead = typeof item.icon === "string"
      ? icon(item.icon, 15)
      : item.icon || el("span", { style: { width: "15px", flex: "none" } });
    const labelWrap = item.description
      ? el(
        "span",
        { class: "cm-stack", style: { gap: "0", minWidth: "0" } },
        el("span", { class: "cm-truncate" }, item.label),
        el("span", { class: "cm-caption cm-truncate" }, item.description),
      )
      : el("span", { class: "cm-truncate" }, item.label);
    const btn = el(
      "button",
      {
        class: item.danger ? "cm-menu-item cm-menu-item-danger" : "cm-menu-item",
        type: "button",
        role: "menuitem",
        tabindex: "-1",
        disabled: Boolean(item.disabled),
        title: item.title || undefined,
      },
      lead,
      labelWrap,
      item.hint ? el("span", { class: "cm-caption cm-mono", style: { marginInlineStart: "auto", flex: "none" } }, item.hint) : null,
      item.selected ? icon("check", 15) : null,
    );
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      closeMenu(true);
      if (typeof item.onSelect === "function") item.onSelect(item);
    });
    pop.append(btn);
  }

  pop.addEventListener("keydown", (event) => {
    const items = menuFocusables(pop);
    if (items.length === 0) return;
    const index = items.indexOf(document.activeElement);
    let next = null;
    if (event.key === "ArrowDown") next = items[(index + 1) % items.length];
    else if (event.key === "ArrowUp") next = index <= 0 ? items[items.length - 1] : items[index - 1];
    else if (event.key === "Home") next = items[0];
    else if (event.key === "End") next = items[items.length - 1];
    else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
      return;
    } else if (event.key === "Tab") {
      closeMenu(true);
      return;
    }
    if (!next) return;
    event.preventDefault();
    focusQuietly(next);
  });

  trigger.setAttribute("aria-expanded", "true");
  document.body.append(pop);
  placeMenu(pop, trigger);

  activeMenu = { trigger, pop };
  focusQuietly(menuFocusables(pop)[0] || null);
}

/* -------------------------------------------------------------------------- */
/* 窄窗抽屉导航                                                               */
/* -------------------------------------------------------------------------- */

function isDrawerOpen() {
  return els.sidebar.classList.contains("is-open");
}

function setDrawer(open, { restoreFocus = true } = {}) {
  els.sidebar.classList.toggle("is-open", open);
  els.shell.classList.toggle("is-nav-open", open);
  els.scrim.dataset.open = open ? "true" : "false";
  els.toggle.setAttribute("aria-expanded", open ? "true" : "false");
  if (open) {
    const target = els.navHost.querySelector('.cm-nav-link[aria-current="page"]')
      || els.navHost.querySelector(".cm-nav-link")
      || els.pillHost.querySelector(".cm-engine-pill");
    focusQuietly(target);
  } else if (restoreFocus && els.toggle.isConnected) {
    focusQuietly(els.toggle);
  }
}

function closeDrawer(restoreFocus = true) {
  if (!isDrawerOpen()) return;
  setDrawer(false, { restoreFocus });
}

/* -------------------------------------------------------------------------- */
/* 主题（状态栏快速切换）                                                     */
/* -------------------------------------------------------------------------- */

function themeGlyph(resolvedTheme) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.setAttribute("class", "cm-icon");

  const add = (tag, attrs) => {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    svg.append(node);
    return node;
  };

  if (resolvedTheme === "dark") {
    // 深色下展示太阳：点击回到浅色。
    add("circle", { cx: "12", cy: "12", r: "4.2" });
    for (const [x1, y1, x2, y2] of [
      ["12", "2", "12", "5"], ["12", "19", "12", "22"], ["2", "12", "5", "12"], ["19", "12", "22", "12"],
      ["4.2", "4.2", "6.3", "6.3"], ["17.7", "17.7", "19.8", "19.8"],
      ["17.7", "6.3", "19.8", "4.2"], ["6.3", "17.7", "4.2", "19.8"],
    ]) add("line", { x1, y1, x2, y2 });
  } else {
    add("path", { d: "M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" });
  }
  return svg;
}

function updateThemeButton() {
  if (!els.themeBtn) return;
  const appearance = getAppearance();
  const dark = appearance.resolvedTheme === "dark";
  els.themeBtn.replaceChildren(themeGlyph(dark ? "dark" : "light"));
  els.themeBtn.setAttribute("aria-label", dark ? "切换到浅色模式" : "切换到深色模式");
  els.themeBtn.title = dark ? "当前深色 · 切换到浅色" : "当前浅色 · 切换到深色";
}

/* -------------------------------------------------------------------------- */
/* 壳体构建                                                                   */
/* -------------------------------------------------------------------------- */

function buildBrand() {
  return el(
    "div",
    { class: "cm-brand" },
    el("span", { class: "cm-brand-mark", "aria-hidden": "true" }, icon("box", 15)),
    el("div", { class: "cm-brand-text" }, el("span", { class: "cm-brand-title" }, "容器管理")),
  );
}

function buildEnginePill() {
  const engine = engineContext && engineContext.engine;
  const engines = (engineContext && engineContext.engines) || [];
  const others = engines.filter((item) => item.online && (!engine || item.id !== engine.id));
  const canSwitch = others.length > 0;
  const pill = el(
    "button",
    {
      class: "cm-engine-pill",
      type: "button",
      "aria-haspopup": canSwitch ? "menu" : undefined,
      "aria-expanded": "false",
      title: engine
        ? `${engine.name} ${engine.version} · ${engine.socket || "未连接"}`
        : "未选择容器引擎",
      style: {
        display: "flex",
        flexDirection: "column",
        alignItems: "stretch",
        gap: "2px",
        padding: "5px 9px",
        borderRadius: "var(--godesk-radius-md, 10px)",
        minWidth: "0",
      },
      onClick: () => {
        if (canSwitch) openEngineMenu(pill);
        else navigate("#/settings");
      },
    },
    el(
      "span",
      { class: "cm-row", style: { gap: "6px", minWidth: "0", alignItems: "center", flexWrap: "nowrap" } },
      el("span", { class: "cm-dot", dataset: { tone: engineTone(engine) } }),
      el("span", { class: "cm-engine-name", style: { flex: "1 1 auto" } }, engine ? engine.name : "未选择引擎"),
      el(
        "span",
        { style: { display: "inline-flex", flex: "none", marginInlineStart: "auto" } },
        icon(canSwitch ? "chevron-down" : "settings", 13),
      ),
    ),
    el(
      "span",
      {
        class: "cm-engine-meta",
        style: {
          display: "flex",
          alignItems: "center",
          gap: "6px",
          marginInlineStart: "18px",
          textAlign: "start",
          minWidth: "0",
        },
      },
      el(
        "span",
        { style: { minWidth: "0", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
        engine
          ? `${engine.version}${engine.online ? "" : ` · ${engineStatusText(engine)}`}`
          : "前往设置连接引擎",
      ),
      engine
        ? el(
            "span",
            { style: { marginInlineStart: "auto", display: "inline-flex", flex: "none", transform: "scale(0.92)" } },
            badge(engine.rootless ? "Rootless" : "Rootful", engine.rootless ? "info" : "neutral"),
          )
        : null,
    ),
  );
  if (!canSwitch) pill.setAttribute("aria-label", "打开引擎与连接设置");
  return pill;
}

function openEngineMenu(trigger) {
  const engines = (engineContext && engineContext.engines) || [];
  const currentId = engineContext && engineContext.engineId;
  const items = engines
    .filter((engine) => engine.online && engine.id !== currentId)
    .map((engine) => ({
      label: engine.name,
      description: `${engine.rootless ? "Rootless" : "Rootful"} · ${engine.socket || "—"}`,
      hint: engine.version,
      icon: el("span", { class: "cm-dot", dataset: { tone: "success" } }),
      onSelect: () => {
        void switchEngineTo(engine.id);
      },
    }));
  if (items.length === 0) {
    items.push({ label: "没有其他在线引擎", disabled: true });
  }
  items.push({ divider: true });
  items.push({ label: "引擎与连接设置", icon: "settings", onSelect: () => navigate("#/settings") });
  openMenu(trigger, { label: "切换容器引擎", items, maxHeight: 320 });
}

async function switchEngineTo(engineId) {
  try {
    await api.switchEngine(engineId);
    toast(`已切换至 ${engineId}`, "success");
  } catch (error) {
    toast(error && error.message ? error.message : "切换引擎失败", "danger");
  }
}

function navLink(item, activeName) {
  const link = el(
    "a",
    {
      class: "cm-nav-link",
      href: item.href,
      dataset: { route: item.id },
      "aria-current": item.id === activeName ? "page" : null,
    },
    icon(item.icon, 16),
    el("span", { class: "cm-nav-label" }, item.label),
    item.count !== undefined && item.count !== null ? el("span", { class: "cm-nav-count" }, String(item.count)) : null,
  );
  link.addEventListener("click", () => closeDrawer(false));
  return link;
}

function buildNav() {
  const nav = el("nav", { class: "cm-nav", "aria-label": "主导航" });
  const counts = (engineContext && engineContext.counts) || zeroCounts();
  const caps = (engineContext && engineContext.capabilities) || {};
  const activeName = parseRoute(currentHash()).name;

  const groups = [
    {
      label: "核心",
      items: [{ id: "overview", label: "概览", icon: "dashboard", href: "#/overview" }],
    },
    {
      label: "工作负载",
      items: [
        {
          id: "containers",
          label: "容器",
          icon: "box",
          href: "#/containers",
          count: `${counts.containersRunning}/${counts.containersTotal}`,
        },
        { id: "compose", label: "Compose", icon: "layers", href: "#/compose", count: counts.composeTotal },
      ],
    },
    {
      label: "资源",
      items: [
        { id: "images", label: "镜像", icon: "package", href: "#/images" },
        { id: "networks", label: "网络", icon: "network", href: "#/networks" },
        { id: "volumes", label: "存储卷", icon: "database", href: "#/volumes" },
      ],
    },
  ];

  if (caps.pods || caps.quadlet) {
    const podmanItems = [];
    if (caps.pods) podmanItems.push({ id: "pods", label: "Pods", icon: "blocks", href: "#/pods" });
    if (caps.quadlet) podmanItems.push({ id: "quadlet", label: "Quadlet", icon: "file-text", href: "#/quadlet" });
    groups.push({ label: "Podman", items: podmanItems });
  }

  groups.push({
    label: "系统",
    items: [{ id: "settings", label: "设置", icon: "settings", href: "#/settings" }],
  });

  for (const group of groups) {
    const groupEl = el("div", { class: "cm-nav-group", role: "group", "aria-label": group.label });
    groupEl.append(el("div", { class: "cm-nav-group-label", "aria-hidden": "true" }, group.label));
    for (const item of group.items) groupEl.append(navLink(item, activeName));
    nav.append(groupEl);
  }
  return nav;
}

function buildSidebarFooter() {
  const settings = (engineContext && engineContext.settings) || {};
  const dir = settings.composeWorkingDir || "—";
  return el(
    "div",
    { class: "cm-sidebar-footer" },
    el(
      "div",
      { class: "cm-sidebar-status", title: `Compose 工作目录：${dir}` },
      icon("folder", 13),
      el("span", { class: "cm-truncate", style: { flex: "1 1 auto" } }, dir),
    ),
  );
}

function updateSidebar() {
  els.pillHost.replaceChildren(buildEnginePill());
  els.navHost.replaceChildren(buildNav());
  els.footerHost.replaceChildren(buildSidebarFooter());
}

function updateTopbarMeta(route) {
  const meta = routeMetaText(route);
  els.topbarTitle.textContent = meta.title;
  // A visible bubble would outlive its trigger once the header is rebuilt.
  if (topbarHelpNode && typeof topbarHelpNode.hide === "function") topbarHelpNode.hide();
  els.topbarHelp.replaceChildren();
  topbarHelpNode = meta.help ? helpTip(meta.help, meta.title) : null;
  if (topbarHelpNode) els.topbarHelp.append(topbarHelpNode);
  document.title = `${meta.title} · 容器管理 · GoDesk`;
}

function updateStatusLeft() {
  if (!els.statusLeft) return;
  const counts = (engineContext && engineContext.counts) || zeroCounts();
  const engine = engineContext && engineContext.engine;
  const socket = engineContext && engineContext.socket;
  const summary = counts.containersTotal > 0
    ? `运行 ${counts.containersRunning}/${counts.containersTotal}`
    : "无容器";
  els.statusLeft.replaceChildren(
    el("span", { class: "cm-dot", dataset: { tone: engineTone(engine) } }),
    el("span", { class: "cm-statusbar-text" }, engine ? `${engine.name} ${engine.version}` : "正在连接引擎…"),
    socket
      ? el("span", {
        class: "cm-statusbar-text cm-mono cm-truncate",
        style: { maxWidth: "30ch" },
        title: socket,
      }, socket)
      : null,
    el("span", { class: "cm-statusbar-text" }, summary),
  );
}

function updateScenarioButton() {
  if (!els.scenarioLabel) return;
  const scenario = scenarioById(engineContext && engineContext.scenario);
  els.scenarioLabel.textContent = scenario ? `演示场景 · ${scenario.short}` : "演示场景";
  els.scenarioBtn.title = scenario ? `${scenario.label}\n${scenario.description}` : "切换演示场景";
}

function openScenarioMenu(trigger) {
  const current = engineContext && engineContext.scenario;
  const items = SCENARIOS.map((scenario) => ({
    label: scenario.short,
    description: scenario.label,
    selected: scenario.id === current,
    onSelect: () => {
      void applyScenario(scenario.id);
    },
  }));
  openMenu(trigger, { label: "切换演示场景", items, maxHeight: 340 });
}

async function applyScenario(scenarioId) {
  if (engineContext && engineContext.scenario === scenarioId) return;
  const scenario = scenarioById(scenarioId);
  try {
    await api.setScenario(scenarioId);
    toast(`已切换到「${scenario ? scenario.short : scenarioId}」场景`, "success");
  } catch (error) {
    toast(error && error.message ? error.message : "切换场景失败", "danger");
  }
}

function buildStatusbar() {
  const bar = el("footer", { class: "cm-statusbar", "aria-label": "引擎状态与演示控制" });
  els.statusLeft = el("div", { class: "cm-row", style: { gap: "10px", minWidth: "0", flex: "0 1 auto" } });
  els.hint = el("span", { class: "cm-statusbar-text cm-truncate", style: { maxWidth: "32ch" }, hidden: true });
  const spacer = el("div", { class: "cm-statusbar-spacer" });

  els.scenarioLabel = el("span", { class: "cm-btn-label cm-truncate", style: { maxWidth: "13rem" } });
  els.scenarioBtn = el("button", {
    class: "cm-btn cm-btn-ghost cm-btn-compact",
    type: "button",
    "aria-haspopup": "menu",
    "aria-expanded": "false",
    onClick: () => openScenarioMenu(els.scenarioBtn),
  });
  els.scenarioBtn.append(icon("sparkles", 14), els.scenarioLabel, icon("chevron-down", 13));

  els.themeBtn = el("button", {
    class: "cm-btn cm-btn-ghost cm-btn-compact cm-btn-icon",
    type: "button",
    onClick: () => {
      const dark = getAppearance().resolvedTheme === "dark";
      setThemePreference(dark ? "light" : "dark");
    },
  });

  bar.append(els.statusLeft, spacer, els.hint, els.scenarioBtn, els.themeBtn);
  return bar;
}

function buildShell() {
  const shell = el("div", { class: "cm-shell", id: "cm-shell" });

  const sidebar = el("aside", { class: "cm-sidebar", id: "cm-sidebar", "aria-label": "容器引擎与导航" });
  els.pillHost = el("div", { id: "cm-engine-pill-host" });
  els.navHost = el("div", { id: "cm-nav-host", style: { display: "flex", flexDirection: "column", minHeight: "0", flex: "1 1 auto" } });
  els.footerHost = el("div", { style: { marginBlockStart: "auto", minWidth: "0" } });
  sidebar.append(buildBrand(), els.pillHost, els.navHost, els.footerHost);

  const scrim = el("button", {
    class: "cm-sidebar-scrim",
    type: "button",
    tabindex: "-1",
    "aria-label": "关闭导航",
    dataset: { open: "false" },
    onClick: () => closeDrawer(true),
  });

  const toggle = button("", {
    variant: "ghost",
    icon: "menu",
    compact: true,
    className: "cm-sidebar-toggle",
    ariaLabel: "打开导航",
    title: "导航",
  });
  toggle.setAttribute("aria-expanded", "false");
  toggle.setAttribute("aria-controls", "cm-sidebar");
  toggle.addEventListener("click", () => setDrawer(!isDrawerOpen()));

  els.topbarTitle = el("h1", { class: "cm-topbar-heading" }, "概览");
  els.topbarHelp = el("span", { style: { display: "inline-flex", flex: "none" } });
  const titleWrap = el(
    "div",
    { class: "cm-topbar-title" },
    el("div", { class: "cm-heading-with-help" }, els.topbarTitle, els.topbarHelp),
  );

  const quickHint = el(
    "button",
    {
      class: "cm-btn cm-btn-ghost cm-btn-compact",
      type: "button",
      title: "聚焦当前页面的搜索框（Ctrl/Cmd + K）",
      onClick: triggerSearch,
    },
    icon("search", 14),
    el("span", { class: "cm-btn-label cm-mono" }, "Ctrl K"),
  );
  const topbar = el("header", { class: "cm-topbar" }, toggle, titleWrap, el("div", { class: "cm-topbar-actions" }, quickHint));

  els.viewRoot = el("div", { class: "cm-view", id: "cm-view-root" });
  const main = el("main", { class: "cm-main", id: "cm-main" }, els.viewRoot);
  const statusbar = buildStatusbar();

  shell.append(sidebar, scrim, topbar, main, statusbar);

  els.shell = shell;
  els.sidebar = sidebar;
  els.scrim = scrim;
  els.toggle = toggle;
  els.statusbar = statusbar;

  document.getElementById("app").append(shell);

  sidebar.addEventListener("keydown", (event) => {
    if (event.key !== "Tab" || !isDrawerOpen()) return;
    const items = Array.from(sidebar.querySelectorAll("a[href], button:not([disabled])"));
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      focusQuietly(last);
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      focusQuietly(first);
    }
  });
}

function setActiveNav(name) {
  const links = els.navHost.querySelectorAll(".cm-nav-link");
  for (const link of links) {
    if (link.dataset.route === name) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
}

/* -------------------------------------------------------------------------- */
/* 视图挂载                                                                   */
/* -------------------------------------------------------------------------- */

function resolveMount(route) {
  switch (route.name) {
    case "overview":
      return typeof overviewView.mount === "function" ? overviewView.mount : null;
    case "containers":
      return typeof containersView.mount === "function" ? containersView.mount : null;
    case "compose":
      return typeof composeView.mount === "function" ? composeView.mount : null;
    case "images":
      return typeof imagesView.mount === "function" ? imagesView.mount : null;
    case "networks":
      return typeof networksView.mount === "function" ? networksView.mount : null;
    case "volumes":
      return typeof volumesView.mount === "function" ? volumesView.mount : null;
    case "pods":
      return typeof mountPods === "function" ? mountPods : null;
    case "quadlet":
      return typeof mountQuadlet === "function" ? mountQuadlet : null;
    case "settings":
      return typeof settingsView.mount === "function" ? settingsView.mount : null;
    default:
      return null;
  }
}

function capabilityBlock(route) {
  if (!route || !engineContext) return null;
  const caps = engineContext.capabilities || {};
  if (route.name === "pods" && !caps.pods) {
    return "当前引擎不支持 Pods（需要 Podman），已返回概览。";
  }
  if (route.name === "quadlet" && !caps.quadlet) {
    return "当前引擎不支持 Quadlet（需要 Podman），已返回概览。";
  }
  return null;
}

function redirectToOverview(reason) {
  if (redirecting) return;
  redirecting = true;
  if (currentHash() !== "#/overview") history.replaceState(null, "", "#/overview");
  closeDrawer(false);
  void render(parseRoute("#/overview"), { force: true });
  if (reason) toast(reason, "warning");
  redirecting = false;
}

function makeCtx(controller) {
  const ctx = {
    navigate,
    signal: controller.signal,
    refreshShell: refreshShell,
    setTitle(text) {
      const value = text === undefined || text === null ? "" : String(text);
      document.title = value ? `${value} · 容器管理 · GoDesk` : "容器管理 · GoDesk";
    },
    setStatusHint(text) {
      if (!els.hint) return;
      const value = text === undefined || text === null ? "" : String(text);
      els.hint.textContent = value;
      els.hint.hidden = value === "";
    },
  };
  Object.defineProperty(ctx, "engineContext", {
    enumerable: true,
    get: () => engineContext,
  });
  return ctx;
}

function renderNotFound(route) {
  committedHash = route.hash || currentHash();
  setActiveNav(null);
  els.topbarTitle.textContent = "页面不存在";
  els.topbarHelp.replaceChildren();
  els.viewRoot.replaceChildren(
    el(
      "div",
      { class: "cm-page" },
      stateView({
        kind: "filter_empty",
        title: "找不到这个页面",
        message: `路由 ${route.hash} 不存在。可以返回概览继续。`,
        primaryAction: button("返回概览", { variant: "primary", icon: "dashboard", onClick: () => navigate("#/overview") }),
      }),
    ),
  );
  active = { handle: null, controller: null, route };
}

function closeOpenDialogs() {
  for (const dialog of document.querySelectorAll("dialog[open]")) {
    try {
      dialog.close();
    } catch {
      /* ignore dialogs already closing */
    }
  }
}

async function render(route, { force = false } = {}) {
  if (!route) return;
  closeOpenDialogs();
  const block = capabilityBlock(route);
  if (block) {
    redirectToOverview(block);
    return;
  }

  const token = ++renderToken;
  if (active.controller) active.controller.abort();
  const previous = active.handle;
  active = { handle: null, controller: null, route };
  if (previous && typeof previous.destroy === "function") {
    try {
      previous.destroy();
    } catch (error) {
      console.warn("[app] 视图清理失败", error);
    }
  }

  if (!KNOWN_ROUTES.has(route.name)) {
    renderNotFound(route);
    return;
  }

  committedHash = currentHash();
  setActiveNav(route.name);
  updateTopbarMeta(route);

  const mount = resolveMount(route);
  if (typeof mount !== "function") {
    els.viewRoot.replaceChildren(
      el(
        "div",
        { class: "cm-page" },
        stateView({
          kind: "error",
          title: "视图未实现",
          message: `路由 ${route.name} 对应的视图模块尚未提供 mount()。`,
        }),
      ),
    );
    return;
  }

  els.viewRoot.replaceChildren();
  const controller = new AbortController();
  const ctx = makeCtx(controller);

  try {
    const handle = await mount(els.viewRoot, ctx, route);
    if (controller.signal.aborted || token !== renderToken) {
      if (handle && typeof handle.destroy === "function") handle.destroy();
      return;
    }
    active = { handle: handle || null, controller, route };
  } catch (error) {
    if (controller.signal.aborted || token !== renderToken) return;
    console.error("[app] 视图渲染失败", error);
    els.viewRoot.replaceChildren(
      el(
        "div",
        { class: "cm-page" },
        errorToStateView(error, {
          onRetry: () => void render(route, { force: true }),
          onOpenSettings: () => navigate("#/settings"),
        }),
      ),
    );
    active = { handle: null, controller, route };
  }
}

let navigatingGuard = false;

async function onHashChange() {
  const hash = currentHash();
  if (hash === committedHash) return;
  if (navigatingGuard) return;
  navigatingGuard = true;
  try {
    const route = parseRoute(hash);

    if (active.handle && typeof active.handle.beforeLeave === "function") {
      let allowed = true;
      try {
        allowed = await Promise.resolve(active.handle.beforeLeave());
      } catch (error) {
        console.warn("[app] beforeLeave 校验失败", error);
        allowed = true;
      }
      if (allowed === false) {
        history.replaceState(null, "", committedHash);
        return;
      }
    }
    const latestHash = currentHash();
    if (latestHash === committedHash) return;
    await render(parseRoute(latestHash));
  } finally {
    navigatingGuard = false;
    const finalHash = currentHash();
    if (finalHash !== committedHash) {
      setTimeout(() => void onHashChange(), 0);
    }
  }
}

/* -------------------------------------------------------------------------- */
/* 引擎上下文同步                                                             */
/* -------------------------------------------------------------------------- */

async function fetchContext() {
  const context = await api.getEngineContext();
  engineContext = context;
  return context;
}

async function refreshShell() {
  try {
    await fetchContext();
  } catch (error) {
    console.warn("[app] 刷新引擎上下文失败", error);
  }
  closeMenu(false);
  updateSidebar();
  updateStatusLeft();
  updateScenarioButton();
  updateThemeButton();
  const route = active.route || parseRoute(currentHash());
  if (KNOWN_ROUTES.has(route.name)) updateTopbarMeta(route);
}

function updateChrome() {
  const menuWasOpen = Boolean(activeMenu);
  if (menuWasOpen) closeMenu(false);
  updateSidebar();
  updateStatusLeft();
  updateScenarioButton();
  updateThemeButton();
}

async function syncFromState() {
  try {
    await fetchContext();
  } catch (error) {
    console.warn("[app] 引擎上下文同步失败", error);
    return;
  }
  updateChrome();
  const route = parseRoute(currentHash());
  if (KNOWN_ROUTES.has(route.name)) updateTopbarMeta(route);

  const block = capabilityBlock(route);
  if (block) {
    redirectToOverview(block);
    return;
  }
  await render(route, { force: true });
}

function scheduleStateSync() {
  if (stateSyncTimer) clearTimeout(stateSyncTimer);
  stateSyncTimer = setTimeout(() => {
    stateSyncTimer = null;
    void syncFromState();
  }, 80);
}

/* -------------------------------------------------------------------------- */
/* 全局快捷键                                                                 */
/* -------------------------------------------------------------------------- */

function triggerSearch() {
  const handle = active.handle;
  if (handle && typeof handle.focusSearch === "function") {
    const result = handle.focusSearch();
    if (result === false) toast("当前页面没有可搜索的内容", "info");
    return;
  }
  toast("当前页面没有可搜索的内容", "info");
}

function onGlobalKeydown(event) {
  if (event.key === "Escape") {
    if (activeMenu) {
      event.preventDefault();
      closeMenu(true);
      return;
    }
    if (isDrawerOpen()) {
      event.preventDefault();
      closeDrawer(true);
    }
    return;
  }
  const isK = event.key === "k" || event.key === "K";
  if (isK && (event.ctrlKey || event.metaKey) && !event.altKey) {
    if (document.querySelector("dialog[open]")) return;
    event.preventDefault();
    triggerSearch();
  }
}

function bindGlobalListeners() {
  document.addEventListener("keydown", onGlobalKeydown);
  document.addEventListener("pointerdown", (event) => {
    if (!activeMenu) return;
    const target = event.target;
    if (activeMenu.pop.contains(target) || activeMenu.trigger.contains(target)) return;
    closeMenu(false);
  }, true);
  window.addEventListener("scroll", () => {
    if (activeMenu) closeMenu(false);
  }, { capture: true, passive: true });
  window.addEventListener("resize", () => {
    if (activeMenu) closeMenu(false);
    if (els.shell && els.shell.clientWidth >= 600) closeDrawer(false);
  });
  window.addEventListener("hashchange", () => {
    closeMenu(false);
    void onHashChange();
  });
}

/* -------------------------------------------------------------------------- */
/* 启动                                                                       */
/* -------------------------------------------------------------------------- */

async function boot() {
  initThemeSync();
  buildShell();
  updateChrome();
  subscribeAppearance(() => updateThemeButton());
  bindGlobalListeners();
  subscribeState(() => scheduleStateSync());

  try {
    await fetchContext();
  } catch (error) {
    console.warn("[app] 启动时读取引擎上下文失败", error);
    toast(error && error.message ? error.message : "读取引擎上下文失败", "danger");
  }
  updateChrome();

  if (!window.location.hash) history.replaceState(null, "", "#/overview");
  const route = parseRoute(currentHash());
  const block = capabilityBlock(route);
  if (block) redirectToOverview(block);
  else await render(route, { force: true });
}

void boot();
