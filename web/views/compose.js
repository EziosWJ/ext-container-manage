/**
 * web/views/compose.js — Compose 主从工作台（Dockge 风格）
 *
 * 挂载契约（contract.md §6）：
 *   export async function mount(root, ctx, route)
 *      => { destroy, beforeLeave, focusSearch }
 *
 * 设计要点：
 *  - splitWorkspace（≥960px 左侧项目面板 + 右侧工作台；<960px 切入工作台并出现返回按钮）
 *  - 工作台顺序：命令栏 / 服务状态条 / compose.yaml + .env 双文件编辑器 / 结构化校验诊断 / 流式输出控制台
 *  - 未保存保护：切换项目、返回列表、离开路由、执行 up 前的保存引导
 *  - 所有文本只走 textContent（el / 组件），不拼装 HTML
 */

import api, { subscribeState } from "../api.js";
import {
  actionMenu,
  badge,
  button,
  buttonBusy,
  chips,
  codeEditor,
  confirmDialog,
  copyButton,
  el,
  emptyState,
  errorToStateView,
  feedback,
  helpTip,
  icon,
  inputField,
  loadingBlock,
  openDialog,
  showDiff,
  splitWorkspace,
  streamConsole,
  tabs,
  textareaField,
  toast,
} from "../components.js";
import {
  byteLength,
  fmtBytes,
  fmtDateTime,
  fmtRelative,
  statusLabel,
  statusTone,
  validateComposeYaml,
} from "../format.js";

/* -------------------------------------------------------------------------- */
/* 常量                                                                        */
/* -------------------------------------------------------------------------- */

const NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;
const WIDE_BREAKPOINT = 960;

const ACTION_INFO = {
  up: { label: "部署 / 更新", command: "docker compose up -d" },
  down: { label: "停止", command: "docker compose down" },
  restart: { label: "重启", command: "docker compose restart" },
  pull: { label: "拉取镜像", command: "docker compose pull" },
  recreate: { label: "重建容器", command: "docker compose up -d --force-recreate" },
  remove: { label: "删除项目", command: "docker compose down --remove-orphans" },
};

const SOURCE_TITLE = {
  managed: "由插件托管目录写入，删除项目时会一并移除该受管目录",
  external: "保留宿主机外部目录路径，支持就地编辑与启停；删除项目仅停止容器并解除绑定，绝不删宿主机文件",
};

/** 新建项目模板：均为引擎可直接执行的完整 compose.yaml + .env */
const TEMPLATES = [
  {
    id: "blank",
    label: "空白",
    name: "空白模板",
    description: "最小可运行的 alpine 服务。",
    env: "TZ=Asia/Shanghai\n",
    yaml: [
      "services:",
      "  app:",
      "    image: alpine:3.20",
      "    container_name: app",
      "    command: [\"sh\", \"-c\", \"while true; do sleep 30; done\"]",
      "    restart: unless-stopped",
      "",
    ].join("\n"),
  },
  {
    id: "edge-proxy",
    label: "Caddy 代理",
    name: "Caddy 反向代理",
    description: "caddy:2.8-alpine 反向代理 whoami 上游，宿主机 8080 端口。",
    env: "TZ=Asia/Shanghai\n",
    yaml: [
      "services:",
      "  proxy:",
      "    image: caddy:2.8-alpine",
      "    container_name: edge-caddy",
      "    command: [\"reverse-proxy\", \"--from\", \":80\", \"--to\", \"app:8080\"]",
      "    ports:",
      "      - \"8080:80\"",
      "    depends_on:",
      "      - app",
      "    environment:",
      "      TZ: ${TZ}",
      "    restart: unless-stopped",
      "  app:",
      "    image: traefik/whoami:v1.10",
      "    container_name: edge-whoami",
      "    restart: unless-stopped",
      "",
    ].join("\n"),
  },
  {
    id: "dev-data",
    label: "开发数据栈",
    name: "PostgreSQL + Redis 开发栈",
    description: "postgres:16-alpine 与 redis:7-alpine，含持久化命名卷，暴露 5432 / 6379。",
    env: [
      "POSTGRES_DB=dev",
      "POSTGRES_USER=dev",
      "POSTGRES_PASSWORD=change-me",
      "TZ=Asia/Shanghai",
      "",
    ].join("\n"),
    yaml: [
      "services:",
      "  postgres:",
      "    image: postgres:16-alpine",
      "    container_name: dev-postgres",
      "    environment:",
      "      POSTGRES_DB: ${POSTGRES_DB}",
      "      POSTGRES_USER: ${POSTGRES_USER}",
      "      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}",
      "      TZ: ${TZ}",
      "    ports:",
      "      - \"5432:5432\"",
      "    volumes:",
      "      - pgdata:/var/lib/postgresql/data",
      "    restart: unless-stopped",
      "  redis:",
      "    image: redis:7-alpine",
      "    container_name: dev-redis",
      "    command: [\"redis-server\", \"--appendonly\", \"yes\"]",
      "    ports:",
      "      - \"6379:6379\"",
      "    volumes:",
      "      - redis-data:/data",
      "    restart: unless-stopped",
      "",
      "volumes:",
      "  pgdata:",
      "  redis-data:",
      "",
    ].join("\n"),
  },
  {
    id: "home-lab",
    label: "家庭实验室",
    name: "Gitea + PostgreSQL 家庭实验室",
    description: "gitea/gitea:1.22 搭配 postgres:16-alpine，3000 / 2222 端口。",
    env: [
      "GITEA_DB=gitea",
      "GITEA_DB_USER=gitea",
      "GITEA_DB_PASSWORD=change-me",
      "TZ=Asia/Shanghai",
      "",
    ].join("\n"),
    yaml: [
      "services:",
      "  gitea:",
      "    image: gitea/gitea:1.22",
      "    container_name: home-gitea",
      "    environment:",
      "      GITEA__database__DB_TYPE: postgres",
      "      GITEA__database__HOST: db:5432",
      "      GITEA__database__NAME: ${GITEA_DB}",
      "      GITEA__database__USER: ${GITEA_DB_USER}",
      "      GITEA__database__PASSWD: ${GITEA_DB_PASSWORD}",
      "      TZ: ${TZ}",
      "    ports:",
      "      - \"3000:3000\"",
      "      - \"2222:2222\"",
      "    volumes:",
      "      - gitea-data:/var/lib/gitea",
      "      - gitea-config:/etc/gitea",
      "    depends_on:",
      "      - db",
      "    restart: unless-stopped",
      "  db:",
      "    image: postgres:16-alpine",
      "    container_name: home-gitea-db",
      "    environment:",
      "      POSTGRES_DB: ${GITEA_DB}",
      "      POSTGRES_USER: ${GITEA_DB_USER}",
      "      POSTGRES_PASSWORD: ${GITEA_DB_PASSWORD}",
      "    volumes:",
      "      - gitea-db:/var/lib/postgresql/data",
      "    restart: unless-stopped",
      "",
      "volumes:",
      "  gitea-data:",
      "  gitea-config:",
      "  gitea-db:",
      "",
    ].join("\n"),
  },
  {
    id: "podman-gitea",
    label: "Podman Gitea",
    name: "Podman Gitea 栈",
    description: "适合 Rootless Podman 的单容器 Gitea（SQLite），3000 / 2222 端口。",
    env: "TZ=Asia/Shanghai\n",
    yaml: [
      "services:",
      "  gitea:",
      "    image: docker.io/gitea/gitea:1.22-rootless",
      "    container_name: podman-gitea",
      "    environment:",
      "      GITEA__database__DB_TYPE: sqlite3",
      "      GITEA__server__SSH_PORT: \"2222\"",
      "      TZ: ${TZ}",
      "    ports:",
      "      - \"3000:3000\"",
      "      - \"2222:2222\"",
      "    volumes:",
      "      - gitea-data:/var/lib/gitea",
      "      - gitea-config:/etc/gitea",
      "    restart: unless-stopped",
      "",
      "volumes:",
      "  gitea-data:",
      "  gitea-config:",
      "",
    ].join("\n"),
  },
  {
    id: "podman-metrics",
    label: "Uptime Kuma",
    name: "Uptime Kuma 监控",
    description: "louislam/uptime-kuma:1 可用性监控，宿主机 3001 端口，数据落在命名卷。",
    env: "TZ=Asia/Shanghai\n",
    yaml: [
      "services:",
      "  uptime-kuma:",
      "    image: docker.io/louislam/uptime-kuma:1",
      "    container_name: uptime-kuma",
      "    environment:",
      "      TZ: ${TZ}",
      "    ports:",
      "      - \"3001:3001\"",
      "    volumes:",
      "      - uptime-kuma:/app/data",
      "    restart: unless-stopped",
      "",
      "volumes:",
      "  uptime-kuma:",
      "",
    ].join("\n"),
  },
  {
    id: "nginx",
    label: "Nginx",
    name: "Nginx 静态站",
    description: "nginx:alpine + ./site 只读挂载，宿主机 8080 端口。",
    env: "TZ=Asia/Shanghai\n",
    yaml: [
      "services:",
      "  web:",
      "    image: nginx:1.27-alpine",
      "    container_name: nginx-site",
      "    ports:",
      "      - \"8080:80\"",
      "    volumes:",
      "      - ./site:/usr/share/nginx/html:ro",
      "    environment:",
      "      TZ: ${TZ}",
      "    restart: unless-stopped",
      "",
    ].join("\n"),
  },
  {
    id: "postgres",
    label: "PostgreSQL",
    name: "PostgreSQL + Adminer",
    description: "postgres:16 数据库 + adminer 网页客户端，含命名卷 pgdata。",
    env: ["POSTGRES_DB=app", "POSTGRES_USER=app", "POSTGRES_PASSWORD=change-me", ""].join("\n"),
    yaml: [
      "services:",
      "  db:",
      "    image: postgres:16-alpine",
      "    container_name: pg-db",
      "    environment:",
      "      POSTGRES_DB: ${POSTGRES_DB}",
      "      POSTGRES_USER: ${POSTGRES_USER}",
      "      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}",
      "    volumes:",
      "      - pgdata:/var/lib/postgresql/data",
      "    ports:",
      "      - \"5432:5432\"",
      "    restart: unless-stopped",
      "  adminer:",
      "    image: adminer:4",
      "    container_name: pg-adminer",
      "    depends_on:",
      "      - db",
      "    ports:",
      "      - \"8081:8080\"",
      "    restart: unless-stopped",
      "",
      "volumes:",
      "  pgdata:",
      "",
    ].join("\n"),
  },
  {
    id: "redis",
    label: "Redis",
    name: "Redis 缓存",
    description: "redis:7-alpine，开启 AOF 与密码认证，数据落在命名卷。",
    env: "REDIS_PASSWORD=change-me\n",
    yaml: [
      "services:",
      "  cache:",
      "    image: redis:7-alpine",
      "    container_name: redis-cache",
      "    command: [\"redis-server\", \"--appendonly\", \"yes\", \"--requirepass\", \"${REDIS_PASSWORD}\"]",
      "    ports:",
      "      - \"6379:6379\"",
      "    volumes:",
      "      - redis-data:/data",
      "    restart: unless-stopped",
      "",
      "volumes:",
      "  redis-data:",
      "",
    ].join("\n"),
  },
];

/* -------------------------------------------------------------------------- */
/* 纯函数辅助                                                                  */
/* -------------------------------------------------------------------------- */

function routeInfoOf(route) {
  const info = { name: "", action: "" };
  let hash = "";
  if (typeof route === "string") {
    hash = route;
  } else if (route && typeof route === "object") {
    if (typeof route.hash === "string") hash = route.hash;
    else if (typeof route.path === "string") hash = route.path;
    else if (typeof route.url === "string") hash = route.url;
    const params = route.params && typeof route.params === "object" ? route.params : null;
    if (params) {
      if (typeof params.name === "string") info.name = params.name;
      else if (typeof params.project === "string") info.name = params.project;
      else if (typeof params.id === "string") info.name = params.id;
      if (typeof params.action === "string") info.action = params.action;
    }
    const query = route.query && typeof route.query === "object" ? route.query : null;
    if (query) {
      if (typeof query.action === "string") info.action = query.action;
      if (!info.name && typeof query.name === "string") info.name = query.name;
    } else if (typeof route.query === "string" && route.query) {
      const text = route.query.replace(/^\?/, "");
      for (const pair of text.split("&")) {
        const eq = pair.indexOf("=");
        const key = eq >= 0 ? pair.slice(0, eq) : pair;
        const value = eq >= 0 ? pair.slice(eq + 1) : "";
        if (key === "action" && !info.action) info.action = value;
        if (key === "name" && !info.name) info.name = value;
      }
    }
  }
  hash = hash.replace(/^#/, "");
  const mark = hash.indexOf("?");
  const pathPart = mark >= 0 ? hash.slice(0, mark) : hash;
  const queryPart = mark >= 0 ? hash.slice(mark + 1) : "";
  const segments = pathPart.split("/").filter(Boolean);
  if (!info.name && segments[0] === "compose" && segments.length > 1) {
    try {
      info.name = decodeURIComponent(segments[1]);
    } catch {
      info.name = segments[1];
    }
  }
  if (queryPart) {
    for (const pair of queryPart.split("&")) {
      const eq = pair.indexOf("=");
      const key = eq >= 0 ? pair.slice(0, eq) : pair;
      const value = eq >= 0 ? pair.slice(eq + 1) : "";
      if (key !== "action" && key !== "name") continue;
      let decoded = value;
      try {
        decoded = decodeURIComponent(value);
      } catch {
        decoded = value;
      }
      if (key === "action" && !info.action) info.action = decoded;
      if (key === "name" && !info.name) info.name = decoded;
    }
  }
  return info;
}

function errorMessage(error) {
  if (!error) return "未知错误";
  if (typeof error === "string") return error;
  if (typeof error.message === "string" && error.message !== "") return error.message;
  return String(error);
}

function isCancelError(error) {
  if (!error) return false;
  if (error.code === "CANCELLED") return true;
  return /已取消|cancel/i.test(errorMessage(error));
}

function consoleLevel(level) {
  const value = String(level || "info").toLowerCase();
  if (value === "warn" || value === "warning") return "warn";
  if (value === "danger" || value === "error") return "error";
  if (value === "success" || value === "muted" || value === "info") return value;
  return "info";
}

function mutedIcon(name, size) {
  const node = icon(name, size);
  node.style.color = "var(--godesk-muted)";
  return node;
}

function sortProjects(list) {
  return (Array.isArray(list) ? list.slice() : []).sort((a, b) =>
    String(a && a.name ? a.name : "").localeCompare(String(b && b.name ? b.name : "")));
}

function shortenPath(rawPath, max = 30) {
  let text = String(rawPath || "");
  text = text.replace(/^\/home\/[^/]+/, "~");
  if (text.length <= max) return text;
  const segments = text.split("/").filter(Boolean);
  const tail = `…/${segments.slice(-2).join("/")}`;
  return tail.length > max ? `…/${tail.slice(-max + 2)}` : tail;
}

function sanitizeName(raw) {
  let name = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[-_]+$/g, "");
  if (name.length > 40) name = name.slice(0, 40).replace(/[-_]+$/g, "");
  return name || "imported-stack";
}

function nameFromFile(filename) {
  return sanitizeName(String(filename || "").replace(/\.(ya?ml)$/i, ""));
}

function nameFromPath(path) {
  const segments = String(path || "").split("/").filter(Boolean);
  return sanitizeName(segments.length ? segments[segments.length - 1] : "");
}

/** Compose 编排文件名：导入的 docker-compose.yml 等应保留真实文件名。 */
function configFileOf(project) {
  return (project && project.configFile) || "compose.yaml";
}

function readFileText(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result == null ? "" : reader.result));
    reader.onerror = () => reject(new Error(`读取文件 ${file && file.name ? file.name : ""} 失败。`));
    reader.readAsText(file);
  });
}

function fillPane(node) {
  const wrap = el("div", {
    style: {
      display: "flex",
      flexDirection: "column",
      flex: "1 1 auto",
      minWidth: "0",
      minHeight: "0",
    },
  });
  node.style.flex = "1 1 auto";
  node.style.minHeight = "0";
  wrap.append(node);
  return wrap;
}

function fixedPane(node, height) {
  const wrap = el("div", {
    style: { display: "flex", flexDirection: "column", height: height || "220px", minHeight: "0" },
  });
  node.style.flex = "1 1 auto";
  node.style.minHeight = "0";
  wrap.append(node);
  return wrap;
}

/* -------------------------------------------------------------------------- */
/* mount                                                                       */
/* -------------------------------------------------------------------------- */

export async function mount(root, ctx = {}, route) {
  const initialRoute = routeInfoOf(route);
  const owner = ctx && typeof ctx === "object" ? ctx : {};

  const navigate = (hash) => {
    if (owner && typeof owner.navigate === "function") owner.navigate(hash);
  };
  const setTitle = (title) => {
    if (owner && typeof owner.setTitle === "function") owner.setTitle(title);
  };
  const setHint = (text) => {
    if (owner && typeof owner.setStatusHint === "function") owner.setStatusHint(text);
  };
  const refreshShell = () => {
    if (owner && typeof owner.refreshShell === "function") owner.refreshShell();
  };

  /* ---- 视图状态 ---- */
  let disposed = false;
  let projects = [];
  let managedRoot = (owner.engineContext && owner.engineContext.settings && owner.engineContext.settings.composeWorkingDir) || "";
  let defaultTemplateId = "blank";
  let selectedName = "";
  let detail = null;
  let editors = null;
  let ui = null;
  let busyAction = "";
  let runningHandle = null;
  let detailOpen = false;
  let lastDirty = false;
  let routeActionDone = false;
  let workbenchCleanup = [];
  let lastEngineId = (owner.engineContext && owner.engineContext.engine && owner.engineContext.engine.id) || null;

  /* ---- 左侧项目面板 ---- */
  const searchInput = el("input", {
    type: "search",
    placeholder: "搜索项目或路径…",
    "aria-label": "搜索 Compose 项目",
    autocomplete: "off",
    spellcheck: "false",
  });

  const clearSearchBtn = el("button", {
    class: "cm-search-clear",
    type: "button",
    "aria-label": "清除搜索",
    title: "清除搜索",
  }, icon("x", 13));
  clearSearchBtn.hidden = true;

  const searchBox = el("div", { class: "cm-search", role: "search" }, icon("search", 15), searchInput, clearSearchBtn);

  const countEl = el("span", { class: "cm-caption cm-num", style: { flex: "none" } }, "");

  const newBtn = button("新建", {
    variant: "soft",
    icon: "plus",
    compact: true,
    title: "新建 Compose 项目",
    onClick: () => openCreateDialog(),
  });
  const importBtn = button("导入", {
    variant: "secondary",
    icon: "upload",
    compact: true,
    title: "导入已有 compose.yaml",
    onClick: () => openImportDialog(),
  });

  const listHead = el(
    "div",
    {
      class: "cm-stack",
      style: {
        flex: "none",
        gap: "6px",
        padding: "8px",
        borderBlockEnd: "1px solid var(--godesk-divider)",
        background: "var(--godesk-subtle)",
      },
    },
    searchBox,
    el(
      "div",
      { class: "cm-row", style: { gap: "6px", minWidth: "0" } },
      newBtn,
      importBtn,
      el("span", { class: "cm-spacer" }),
      countEl,
    ),
  );

  const listBody = el("div", {
    role: "listbox",
    "aria-label": "Compose 项目列表",
    style: {
      display: "flex",
      flexDirection: "column",
      gap: "2px",
      flex: "1 1 auto",
      minHeight: "0",
      overflowY: "auto",
      padding: "4px 6px 8px",
      overscrollBehavior: "contain",
    },
  });

  const listPanel = el(
    "div",
    {
      style: {
        display: "flex",
        flexDirection: "column",
        flex: "1 1 auto",
        minWidth: "0",
        minHeight: "0",
        background: "var(--godesk-surface)",
      },
    },
    listHead,
    listBody,
  );

  /* ---- 右侧工作台 ---- */
  const workbench = el("div", {
    style: {
      display: "flex",
      flexDirection: "column",
      flex: "1 1 auto",
      minWidth: "0",
      minHeight: "0",
      background: "var(--godesk-surface)",
    },
  });

  const fatalHost = el("div", {
    style: {
      flex: "1 1 auto",
      minHeight: "0",
      overflow: "auto",
      padding: "20px",
      display: "none",
    },
  });

  const workspace = splitWorkspace({
    listPane: listPanel,
    detailPane: workbench,
    detailOpen: false,
    detailTitle: "项目工作台",
    className: "cm-compose-split",
    onCloseDetail: () => {
      detailOpen = false;
      syncSplitColumns();
      setTitle("Compose 项目");
      setHint("Compose · 已返回项目列表");
    },
  });

  const view = el(
    "div",
    {
      style: {
        display: "flex",
        flexDirection: "column",
        flex: "1 1 auto",
        width: "100%",
        height: "100%",
        minWidth: "0",
        minHeight: "0",
        overflow: "hidden",
      },
    },
    fatalHost,
    workspace.root,
  );

  // 窄窗模式 splitWorkspace 会显示「返回 + 标题」行；工作台命令栏已有项目名，
  // 隐藏重复标题，仅保留返回按钮。
  const splitHeadTitle = workspace.detailPane.querySelector(".cm-detail-title");
  if (splitHeadTitle) splitHeadTitle.style.display = "none";
  const splitBackLabel = workspace.detailPane.querySelector(".cm-split-back span");
  if (splitBackLabel) splitBackLabel.textContent = "返回项目列表";

  root.replaceChildren();
  root.append(view);

  /* ---- 布局宽度同步 ---- */
  function isWide() {
    const width = workspace.root && typeof workspace.root.getBoundingClientRect === "function"
      ? workspace.root.getBoundingClientRect().width
      : 0;
    if (width > 0) return width >= WIDE_BREAKPOINT;
    return (typeof window !== "undefined" ? window.innerWidth : 0) >= WIDE_BREAKPOINT;
  }

  function syncSplitColumns() {
    if (!workspace || !workspace.root) return;
    if (detailOpen && isWide()) {
      workspace.root.style.gridTemplateColumns = "248px minmax(0, 1fr)";
    } else {
      workspace.root.style.gridTemplateColumns = "";
    }
  }

  function showDetail(open) {
    detailOpen = Boolean(open);
    workspace.setDetailOpen(detailOpen);
    syncSplitColumns();
  }

  let resizeObserver = null;
  if (typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver(() => syncSplitColumns());
    resizeObserver.observe(workspace.root);
  }

  /* ---- 搜索 ---- */
  function syncSearchClear() {
    clearSearchBtn.hidden = !searchInput.value;
  }

  function clearSearch() {
    searchInput.value = "";
    syncSearchClear();
    renderList();
  }

  searchInput.addEventListener("input", () => {
    syncSearchClear();
    renderList();
  });
  searchInput.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && searchInput.value) {
      event.preventDefault();
      clearSearch();
    }
  });
  clearSearchBtn.addEventListener("click", () => {
    clearSearch();
    searchInput.focus();
  });

  /* ---- 来源标识（受管 / 外部目录） ---- */
  function sourceOf(project) {
    if (!project) return null;
    let managed;
    if (typeof project.managed === "boolean") {
      managed = project.managed;
    } else if (project.source === "managed") {
      managed = true;
    } else if (project.source === "external") {
      managed = false;
    } else if (managedRoot) {
      const dir = String(project.workingDir || "");
      managed = dir === managedRoot || dir.startsWith(managedRoot.endsWith("/") ? managedRoot : `${managedRoot}/`);
    } else {
      return null;
    }
    return { managed, label: managed ? "受管" : "外部目录" };
  }

  /* ---- 项目列表渲染 ---- */
  function renderListLoading() {
    countEl.textContent = "加载中…";
    listBody.replaceChildren(el("div", { class: "cm-loading-host" }, loadingBlock("正在加载 Compose 项目…")));
  }

  function renderList() {
    countEl.textContent = "";
    const query = searchInput.value.trim().toLowerCase();
    const filtered = projects.filter((project) => {
      if (!query) return true;
      return `${project.name} ${project.workingDir}`.toLowerCase().includes(query);
    });

    countEl.textContent = query ? `${filtered.length}/${projects.length}` : `${projects.length} 个项目`;

    listBody.replaceChildren();

    if (!projects.length) {
      listBody.append(
        el(
          "div",
          { style: { padding: "8px 4px" } },
          emptyState({
            icon: "layers",
            title: "还没有 Compose 项目",
            action: button("新建项目", { variant: "primary", icon: "plus", onClick: () => openCreateDialog() }),
            secondaryAction: button("导入项目", { variant: "secondary", icon: "upload", onClick: () => openImportDialog() }),
          }),
        ),
      );
      return;
    }

    if (!filtered.length) {
      listBody.append(
        el(
          "div",
          { style: { padding: "8px 4px" } },
          emptyState({
            icon: "search",
            title: "没有匹配的项目",
            action: button("清除搜索", { variant: "secondary", icon: "x", onClick: () => clearSearch() }),
          }),
        ),
      );
      return;
    }

    for (const project of filtered) {
      listBody.append(projectRow(project));
    }
  }

  function projectRow(project) {
    const tone = statusTone(project.status);
    const source = sourceOf(project);
    const ratio = `${project.runningServices}/${project.totalServices}`;
    const current = project.name === selectedName;

    const row = el("button", {
      class: "cm-compose-item",
      type: "button",
      role: "option",
      "aria-selected": current ? "true" : "false",
      title: `${project.name} · ${project.statusLabel}\n${project.workingDir}`,
      style: {
        width: "100%",
        flexDirection: "column",
        alignItems: "stretch",
        gap: "2px",
        padding: "5px 8px",
        minHeight: "0",
        whiteSpace: "normal",
      },
    });

    row.append(
      el(
        "div",
        { class: "cm-row", style: { gap: "6px", minWidth: "0" } },
        el("span", { class: "cm-dot", dataset: { tone }, "aria-hidden": "true" }),
        el("span", { class: "cm-truncate", style: { flex: "1 1 auto", textAlign: "start" } }, project.name),
        current && isDirty()
          ? el(
            "span",
            { style: { flex: "none", display: "inline-flex", color: "var(--godesk-warning)" }, title: "有未保存修改", "aria-label": "有未保存修改" },
            icon("edit", 12),
          )
          : null,
        el("span", { class: "cm-caption cm-num", style: { flex: "none" } }, ratio),
      ),
    );

    const metaRow = el("div", {
      class: "cm-row",
      style: { gap: "6px", minWidth: "0", paddingInlineStart: "13px" },
    });
    if (source) {
      metaRow.append(
        el(
          "span",
          {
            class: "cm-caption",
            style: { flex: "none", color: source.managed ? "var(--godesk-info)" : "var(--godesk-muted)" },
            title: source.managed ? SOURCE_TITLE.managed : SOURCE_TITLE.external,
          },
          source.label,
        ),
      );
    }
    metaRow.append(
      el("span", {
        class: "cm-caption cm-mono cm-truncate",
        style: { flex: "1 1 auto", minWidth: "0" },
        title: project.workingDir,
      }, shortenPath(project.workingDir)),
    );
    row.append(metaRow);

    row.addEventListener("click", () => {
      selectProject(project.name);
    });
    return row;
  }

  /* ---- 占位与异常 ---- */
  function renderPlaceholder(mode, message) {
    if (!workbench) return;
    const title = mode === "empty"
      ? "还没有 Compose 项目"
      : mode === "message"
        ? String(message || "项目不可用")
        : "选择一个 Compose 项目";

    workbench.replaceChildren(
      el(
        "div",
        {
          style: {
            display: "flex",
            flex: "1 1 auto",
            minHeight: "0",
            padding: "20px",
            alignItems: "center",
            justifyContent: "center",
            overflow: "auto",
          },
        },
        emptyState({
          icon: "layers",
          title,
          action: button("新建项目", { variant: "primary", icon: "plus", onClick: () => openCreateDialog() }),
          secondaryAction: button("导入项目", { variant: "secondary", icon: "upload", onClick: () => openImportDialog() }),
        }),
      ),
    );
  }

  function renderPlaceholderLoading() {
    if (!workbench) return;
    workbench.replaceChildren(el("div", { class: "cm-loading-host" }, loadingBlock("正在加载项目工作台…")));
  }

  function showFatal(error) {
    fatalHost.replaceChildren(
      errorToStateView(error, {
        onRetry: () => retryLoad(),
        onOpenSettings: () => navigate("#/settings"),
      }),
    );
    fatalHost.style.display = "";
    workspace.root.style.display = "none";
  }

  function hideFatal() {
    fatalHost.replaceChildren();
    fatalHost.style.display = "none";
    workspace.root.style.display = "";
  }

  /* ---- 工作台：通用绘制 ---- */
  function paintHeader() {
    if (!ui || !detail) return;
    const tone = statusTone(detail.status);
    ui.statusSlot.replaceChildren(
      badge(detail.statusLabel || statusLabel(detail.status), tone, { dot: true, pulse: detail.status === "partial" }),
    );

    const source = sourceOf(detail);
    if (source) {
      ui.sourceSlot.replaceChildren(
        badge(source.label, source.managed ? "info" : "neutral", {
          title: source.managed ? SOURCE_TITLE.managed : SOURCE_TITLE.external,
        }),
      );
    } else {
      ui.sourceSlot.replaceChildren();
    }

    ui.pathEl.textContent = detail.workingDir || "";
    ui.pathEl.title = detail.workingDir || "";
    ui.updatedEl.textContent = `更新于 ${fmtRelative(detail.updated)}`;
    ui.updatedEl.title = fmtDateTime(detail.updated);

    renderServiceStrip();
  }

  function renderServiceStrip() {
    if (!ui || !detail) return;
    const strip = ui.serviceStrip;
    strip.replaceChildren();

    strip.append(
      el("span", { class: "cm-caption cm-num", style: { flex: "none" } }, `服务 ${detail.runningServices}/${detail.totalServices}`),
    );

    const services = Array.isArray(detail.services) ? detail.services : [];
    if (!services.length) {
      strip.append(el("span", { class: "cm-caption" }, "未解析到服务定义"));
      return;
    }

    for (const service of services) {
      const state = service.state || "stopped";
      const chip = el("button", {
        type: "button",
        class: "cm-service-chip",
        title: `${service.name} · ${service.image || "未指定镜像"} · ${service.status || statusLabel(state)}${service.containerId ? "\n点击查看该容器日志" : "\n容器尚未创建，先执行部署"}`,
        "aria-label": `服务 ${service.name}，${statusLabel(state)}`,
      });
      chip.append(el("span", { class: "cm-dot", dataset: { tone: statusTone(state) }, "aria-hidden": "true" }));
      chip.append(el("span", { style: { fontWeight: "600" } }, service.name));
      if (service.image) {
        chip.append(el("span", { class: "cm-muted cm-truncate", style: { maxWidth: "170px" } }, service.image));
      }
      if (Array.isArray(service.ports) && service.ports.length) {
        chip.append(chips(service.ports, { mono: true, limit: 2 }));
      } else if (!service.containerId) {
        chip.append(el("span", { class: "cm-caption" }, "未创建"));
      }
      chip.addEventListener("click", () => openServiceLogs(service));
      strip.append(chip);
    }
  }

  function openServiceLogs(service) {
    if (busyAction) {
      toast("正在执行 Compose 操作，完成或取消后再跳转。", "warning");
      return;
    }
    if (!service || !service.containerId) {
      toast(`服务 ${service && service.name ? service.name : ""} 尚无容器，先执行「部署 / 更新」。`, "warning");
      return;
    }
    navigate(`#/containers/${service.containerId}/logs`);
  }

  function isDirty() {
    if (!editors) return false;
    const yamlDirty = Boolean(editors.yaml && editors.yaml.isDirty());
    const envDirty = Boolean(editors.env && editors.env.isDirty());
    return yamlDirty || envDirty;
  }

  function syncDirty(force) {
    const dirty = isDirty();
    if (ui) {
      if (ui.dirtyBadge) ui.dirtyBadge.hidden = !dirty;
      if (ui.saveBtn) ui.saveBtn.disabled = Boolean(busyAction) || !dirty;
    }
    if (dirty !== lastDirty || force) {
      lastDirty = dirty;
      renderList();
      if (detail) {
        setHint(dirty ? `Compose · ${detail.name} · 有未保存更改` : `Compose · ${detail.name} · ${statusLabel(detail.status)}`);
      }
    }
  }

  function renderMenu() {
    if (!ui || !ui.menuHost) return;
    const busy = Boolean(busyAction);
    ui.menuHost.replaceChildren(
      actionMenu({
        ariaLabel: "更多项目操作",
        align: "end",
        items: [
          {
            label: "查看 YAML 差异",
            icon: "git-compare",
            shortcut: "diff",
            onSelect: () => showYamlDiff(),
          },
          {
            label: "重建容器",
            icon: "refresh-cw",
            shortcut: "recreate",
            disabled: busy,
            title: ACTION_INFO.recreate.command,
            onSelect: () => {
              runAction("recreate");
            },
          },
          { divider: true },
          {
            label: "删除项目",
            icon: "trash",
            danger: true,
            disabled: busy,
            title: "停止容器并移除项目",
            onSelect: () => {
              confirmDeleteProject();
            },
          },
        ],
      }),
    );
  }

  function syncActionState() {
    if (!ui) return;
    const busy = Boolean(busyAction);
    for (const node of [ui.upBtn, ui.downBtn, ui.restartBtn, ui.pullBtn]) {
      if (node) node.disabled = busy;
    }
    if (ui.saveBtn) ui.saveBtn.disabled = busy || !isDirty();
    renderMenu();
  }

  function syncConsoleHeight(node) {
    if (!node || !node.dataset) return;
    const open = node.dataset.open === "true";
    node.style.minHeight = open ? "" : "0px";
    node.style.maxHeight = open ? "" : "none";
  }

  function switchTab(id) {
    if (!ui) return;
    const active = id === "env" ? "env" : "yaml";
    if (ui.yamlWrap) ui.yamlWrap.style.display = active === "yaml" ? "flex" : "none";
    if (ui.envWrap) ui.envWrap.style.display = active === "env" ? "flex" : "none";
  }

  function setTab(id) {
    if (!ui || !ui.editorTabs) return;
    ui.editorTabs.select(id === "env" ? "env" : "yaml");
    switchTab(id);
  }

  function appendConsole(line, level) {
    if (!ui || !ui.consoleApi) return;
    ui.consoleApi.append(line, consoleLevel(level));
  }

  function jumpToLine(rawLine) {
    if (!ui || !ui.yamlEditor) return;
    setTab("yaml");
    const line = Math.max(1, Number(rawLine) || 1);
    const apply = () => {
      const textarea = ui.yamlEditor.textarea;
      if (!textarea) return;
      const lines = ui.yamlEditor.getValue().split("\n");
      const target = Math.min(line, Math.max(1, lines.length));
      let offset = 0;
      for (let index = 0; index < target - 1; index += 1) offset += lines[index].length + 1;
      const end = offset + (lines[target - 1] ? lines[target - 1].length : 0);
      textarea.focus({ preventScroll: true });
      if (typeof textarea.setSelectionRange === "function") textarea.setSelectionRange(offset, end);
      textarea.scrollTop = Math.max(0, (target - 1) * 20 - 40);
      textarea.dispatchEvent(new Event("scroll"));
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(apply);
    else setTimeout(apply, 0);
  }

  function diagRow(item, tone) {
    const line = Number.isFinite(Number(item && item.line)) ? Number(item.line) : null;
    const message = item && item.message ? String(item.message) : String(item == null ? "" : item);
    const row = el("li", { class: "cm-diagnostic", dataset: { tone } });
    row.append(el("span", { class: "cm-diagnostic-line" }, line === null ? "全局" : `第 ${line} 行`));
    row.append(el("span", { class: "cm-diagnostic-message" }, message));
    if (line !== null) {
      row.tabIndex = 0;
      row.setAttribute("role", "button");
      row.style.cursor = "pointer";
      row.title = `跳转到第 ${line} 行`;
      row.addEventListener("click", () => jumpToLine(line));
      row.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          jumpToLine(line);
        }
      });
    }
    return row;
  }

  function renderDiagnostics(result, stamp) {
    if (!ui || !ui.diagHost) return;
    const host = ui.diagHost;
    host.replaceChildren();
    if (!result) return;

    const errors = Array.isArray(result.errors) ? result.errors : [];
    const warnings = Array.isArray(result.warnings) ? result.warnings : [];
    const services = Array.isArray(result.services) ? result.services : [];
    const ports = Array.isArray(result.ports) ? result.ports : [];
    const envRefs = Array.isArray(result.envRefs) ? result.envRefs : [];

    const tone = errors.length ? "danger" : warnings.length ? "warning" : "success";
    let summary;
    if (errors.length) {
      summary = `校验未通过：${errors.length} 个错误${warnings.length ? `，${warnings.length} 条警告` : ""}`;
    } else {
      summary = `校验通过 · ${services.length} 个服务 · ${ports.length} 个端口映射${warnings.length ? ` · ${warnings.length} 条警告` : ""}${envRefs.length ? ` · ${envRefs.length} 个变量引用` : ""}`;
    }

    const head = el("li", { class: "cm-diagnostic", dataset: { tone } });
    head.append(el("span", { class: "cm-diagnostic-line" }, stamp || "校验"));
    head.append(el("span", { class: "cm-diagnostic-message" }, summary));
    host.append(head);

    const LIMIT = 30;
    let shown = 0;
    for (const item of errors) {
      if (shown >= LIMIT) break;
      host.append(diagRow(item, "danger"));
      shown += 1;
    }
    for (const item of warnings) {
      if (shown >= LIMIT) break;
      host.append(diagRow(item, "warning"));
      shown += 1;
    }

    const rest = errors.length + warnings.length - shown;
    if (rest > 0) {
      host.append(
        el("li", { class: "cm-diagnostic", dataset: { tone: "warning" } },
          el("span", { class: "cm-diagnostic-line" }, "…"),
          el("span", { class: "cm-diagnostic-message" }, `另有 ${rest} 条诊断未显示。`)),
      );
    }
  }

  /* ---- 工作台构建 ---- */
  function disposeWorkbench() {
    for (const cleanup of workbenchCleanup.splice(0)) {
      try {
        cleanup();
      } catch {
        /* ignore */
      }
    }
    if (ui && ui.consoleObserver) ui.consoleObserver.disconnect();
    if (ui && ui.consoleApi && ui.consoleApi.root && ui.consoleApi.root.isConnected) {
      ui.consoleApi.root.remove();
    }
    ui = null;
    editors = null;
    if (workbench) workbench.replaceChildren();
  }

  function renderWorkbench(project) {
    disposeWorkbench();
    const configName = configFileOf(project);

    const statusSlot = el("span", { class: "cm-row", style: { gap: "6px", flex: "none" } });
    const dirtyBadge = badge("未保存", "warning", { icon: "edit" });
    dirtyBadge.hidden = true;
    const sourceSlot = el("span", { style: { display: "inline-flex", flex: "none" } });
    const pathEl = el("span", {
      class: "cm-mono cm-truncate",
      style: { flex: "1 1 auto", minWidth: "0", fontSize: "0.75rem" },
    }, project.workingDir || "");
    const updatedEl = el("span", { class: "cm-caption", style: { flex: "none" } }, "");

    const upBtn = button("部署 / 更新", {
      variant: "primary",
      icon: "play",
      compact: true,
      title: ACTION_INFO.up.command,
      onClick: () => {
        runAction("up");
      },
    });
    const downBtn = button("停止", {
      variant: "secondary",
      icon: "square",
      compact: true,
      title: ACTION_INFO.down.command,
      onClick: () => {
        runAction("down");
      },
    });
    const restartBtn = button("重启", {
      variant: "secondary",
      icon: "rotate-cw",
      compact: true,
      title: ACTION_INFO.restart.command,
      onClick: () => {
        runAction("restart");
      },
    });
    const pullBtn = button("拉取镜像", {
      variant: "secondary",
      icon: "download",
      compact: true,
      title: ACTION_INFO.pull.command,
      onClick: () => {
        runAction("pull");
      },
    });
    const validateBtn = button("校验配置", {
      variant: "ghost",
      icon: "check-circle",
      compact: true,
      title: `校验 ${configName} 与 .env`,
      onClick: () => {
        validateAll();
      },
    });
    const saveBtn = button("保存", {
      variant: "soft",
      icon: "save",
      compact: true,
      title: `写入 ${configName} 与 .env（Ctrl+S）`,
      onClick: () => {
        saveFiles();
      },
    });
    saveBtn.disabled = true;
    const menuHost = el("span", { style: { display: "inline-flex", flex: "none" } });

    const header = el(
      "header",
      { class: "cm-detail-header" },
      el(
        "div",
        { class: "cm-detail-header-row" },
        mutedIcon("layers", 16),
        el("h2", { class: "cm-detail-title cm-detail-name", style: { flex: "0 1 auto" } }, project.name),
        statusSlot,
        dirtyBadge,
      ),
      el(
        "div",
        { class: "cm-row", style: { gap: "6px", minWidth: "0" } },
        mutedIcon("folder", 14),
        sourceSlot,
        pathEl,
        copyButton(project.workingDir || "", "复制工作目录"),
        updatedEl,
      ),
      el(
        "div",
        { class: "cm-detail-actions" },
        upBtn,
        downBtn,
        restartBtn,
        pullBtn,
        el("span", { class: "cm-toolbar-divider", "aria-hidden": "true" }),
        validateBtn,
        helpTip(`${configName} 中的 \${VAR} 引用会在校验时对照 .env 检查：必填变量缺失报错，无默认值仅提示警告。`, "校验配置"),
        saveBtn,
        menuHost,
      ),
    );

    const serviceStrip = el("div", { class: "cm-service-strip" });

    const editorTabs = tabs({
      items: [
        { id: "yaml", label: configName, icon: "file-text" },
        { id: "env", label: project.envFile || ".env", icon: "key" },
      ],
      value: "yaml",
      label: "编排文件",
      onChange: (id) => switchTab(id),
    });

    const yamlEditor = codeEditor({
      value: project.yaml || "",
      baseline: project.yaml || "",
      language: "YAML",
      ariaLabel: `${configName} 编辑器`,
      onChange: () => syncDirty(),
      onDiff: (current, base) => ({
        title: `差异 · ${project.name}/${configName}`,
        before: base,
        after: current,
      }),
    });

    const envEditor = codeEditor({
      value: project.env || "",
      baseline: project.env || "",
      language: "dotenv",
      ariaLabel: ".env 编辑器",
      onChange: () => syncDirty(),
      onDiff: (current, base) => ({
        title: `差异 · ${project.name}/.env`,
        before: base,
        after: current,
      }),
    });

    const yamlWrap = fillPane(yamlEditor);
    const envWrap = fillPane(envEditor);
    envWrap.style.display = "none";

    const editorBody = el(
      "div",
      {
        style: {
          display: "flex",
          flexDirection: "column",
          flex: "1 1 auto",
          minHeight: "0",
          minWidth: "0",
          padding: "8px 12px 0",
        },
      },
      yamlWrap,
      envWrap,
    );

    const diagHost = el("ul", {
      class: "cm-diagnostics",
      role: "status",
      "aria-live": "polite",
      style: { flex: "none", margin: "6px 12px 0", maxHeight: "170px" },
    });

    const editorRegion = el(
      "div",
      { style: { display: "flex", flexDirection: "column", flex: "1 1 auto", minHeight: "0", minWidth: "0" } },
      editorTabs,
      editorBody,
      diagHost,
    );

    const consoleApi = streamConsole({
      title: `执行输出 · ${project.name}`,
      collapsible: true,
      onCancel: () => cancelCurrentAction(),
      onClear: () => {
        /* 用户清空输出，无需额外处理 */
      },
    });
    consoleApi.root.style.margin = "8px 12px 12px";
    consoleApi.root.style.flex = "1 1 auto";
    consoleApi.root.style.minWidth = "0";

    const consoleDock = el("div", { style: { display: "flex", flex: "none", minWidth: "0" } }, consoleApi.root);

    const keyHandler = (event) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && String(event.key).toLowerCase() === "s") {
        event.preventDefault();
        if (ui && ui.saveBtn && !ui.saveBtn.disabled) saveFiles();
      }
    };
    workbench.addEventListener("keydown", keyHandler);

    ui = {
      statusSlot,
      dirtyBadge,
      sourceSlot,
      pathEl,
      updatedEl,
      upBtn,
      downBtn,
      restartBtn,
      pullBtn,
      validateBtn,
      saveBtn,
      menuHost,
      serviceStrip,
      editorTabs,
      yamlWrap,
      envWrap,
      yamlEditor,
      envEditor,
      diagHost,
      consoleApi,
      consoleObserver: null,
    };
    editors = { yaml: yamlEditor, env: envEditor };

    const consoleObserver = new MutationObserver(() => syncConsoleHeight(consoleApi.root));
    consoleObserver.observe(consoleApi.root, { attributes: true, attributeFilter: ["data-open"] });
    ui.consoleObserver = consoleObserver;
    syncConsoleHeight(consoleApi.root);

    workbench.append(header, serviceStrip, editorRegion, consoleDock);
    workbenchCleanup.push(() => {
      consoleObserver.disconnect();
      workbench.removeEventListener("keydown", keyHandler);
    });

    paintHeader();
    syncDirty(true);
    syncActionState();
  }

  /* ---- 校验 / 保存 ---- */
  async function validateAll() {
    if (!detail || !editors) return false;
    const yaml = editors.yaml.getValue();
    const env = editors.env.getValue();
    const local = validateComposeYaml(yaml, env);
    renderDiagnostics(local, "本地预检");

    buttonBusy(ui ? ui.validateBtn : null, true, "校验中…");
    try {
      const result = await api.validateCompose(detail.name, { yaml, env });
      if (disposed) return false;
      renderDiagnostics(result, `后端校验 · ${fmtRelative(result.checkedAt)}`);
      if (result.ok) {
        toast(`校验通过：${(result.services || []).length} 个服务`, "success");
      } else {
        toast(`校验未通过：${(result.errors || []).length} 个错误`, "danger");
      }
      return Boolean(result.ok);
    } catch (error) {
      if (disposed) return false;
      renderDiagnostics({
        ok: false,
        errors: [{ line: null, message: errorMessage(error) }],
        warnings: [],
        services: local.services,
        ports: local.ports,
        envRefs: local.envRefs,
      }, "校验失败");
      toast(errorMessage(error), "danger");
      return false;
    } finally {
      if (ui) buttonBusy(ui.validateBtn, false);
    }
  }

  async function saveFiles(options) {
    const opts = options && typeof options === "object" ? options : {};
    if (!detail || !editors || busyAction) return false;
    if (!isDirty()) {
      if (!opts.silent) toast("没有需要保存的修改。", "info");
      return true;
    }

    const yaml = editors.yaml.getValue();
    const env = editors.env.getValue();
    const check = validateComposeYaml(yaml, env);
    if (!check.ok) {
      renderDiagnostics(check, "本地预检");
      toast(`配置存在 ${check.errors.length} 个错误，先修正再保存。`, "danger");
      return false;
    }

    if (ui) buttonBusy(ui.saveBtn, true, "保存中…");
    try {
      const saved = await api.saveComposeFiles(detail.name, { yaml, env });
      if (disposed) return false;
      editors.yaml.setBaseline(yaml);
      editors.env.setBaseline(env);
      detail = Object.assign({}, detail, saved);
      paintHeader();
      syncDirty(true);
      if (!opts.silent) {
        toast(`已保存 ${detail.name} 的 ${configFileOf(detail)} 与 .env`, "success");
        setHint(`Compose · ${detail.name} · 已保存`);
      }
      await refreshProjects();
      refreshShell();
      return true;
    } catch (error) {
      if (!disposed) {
        renderDiagnostics({
          ok: false,
          errors: [{ line: null, message: errorMessage(error) }],
          warnings: [],
          services: check.services,
          ports: check.ports,
          envRefs: check.envRefs,
        }, "保存失败");
        if (!opts.silent) toast(errorMessage(error), "danger");
      }
      return false;
    } finally {
      if (ui) buttonBusy(ui.saveBtn, false);
      syncDirty();
    }
  }

  function showYamlDiff() {
    if (!ui || !ui.yamlEditor) return;
    showDiff({
      title: `差异 · ${detail ? detail.name : "compose"}/${configFileOf(detail)}`,
      oldText: ui.yamlEditor.getBaseline(),
      newText: ui.yamlEditor.getValue(),
      leftLabel: "已保存文件",
      rightLabel: "当前编辑",
    });
  }

  /* ---- 执行 Compose 操作 ---- */
  function cancelCurrentAction() {
    if (!runningHandle) return;
    appendConsole("正在取消…", "warn");
    try {
      runningHandle.cancel();
    } catch (error) {
      toast(errorMessage(error), "danger");
    }
  }

  async function runAction(action) {
    if (!detail || !ui || !ui.consoleApi || busyAction) return false;
    if (!ACTION_INFO[action]) return false;

    if ((action === "up" || action === "recreate") && isDirty()) {
      const saveFirst = await confirmDialog({
        title: "先保存再执行？",
        message: `项目 ${detail.name} 的 ${configFileOf(detail)} 或 .env 有未保存修改，执行 ${action} 会读取磁盘上的旧文件。`,
        confirmLabel: "保存并执行",
        cancelLabel: "取消",
        details: `${ACTION_INFO[action].command}\n工作目录：${detail.workingDir}`,
      });
      if (!saveFirst) return false;
      const saved = await saveFiles({ silent: true });
      if (!saved) return false;
    }

    busyAction = action;
    syncActionState();
    syncDirty();

    const info = ACTION_INFO[action];
    ui.consoleApi.start(`${info.command} · ${detail.name}`);
    ui.consoleApi.setOpen(true);

    let failure = null;
    try {
      const handle = api.runComposeAction(detail.name, action, (line, level) => appendConsole(line, level));
      runningHandle = handle;
      await handle.promise;
    } catch (error) {
      failure = error;
    } finally {
      runningHandle = null;
    }

    if (failure) {
      if (isCancelError(failure)) {
        appendConsole("已取消执行。", "warn");
        if (ui && ui.consoleApi) ui.consoleApi.finish(false, "操作已取消");
        if (!disposed) toast(`已取消「${info.label}」`, "warning");
      } else {
        appendConsole(errorMessage(failure), "error");
        if (failure && failure.details) appendConsole(failure.details, "error");
        if (failure && failure.command) appendConsole(`$ ${failure.command}`, "muted");
        if (ui && ui.consoleApi) ui.consoleApi.finish(false, `${info.label} 失败`);
        if (!disposed) toast(errorMessage(failure), "danger");
      }
      busyAction = "";
      syncActionState();
      syncDirty();
      return false;
    }

    if (ui && ui.consoleApi) ui.consoleApi.finish(true, `${info.label} 完成`);
    if (!disposed) toast(`${detail ? detail.name : ""} · ${info.label} 完成`, "success");
    busyAction = "";
    syncActionState();

    await refreshSelected();
    await refreshProjects();
    refreshShell();
    syncDirty();
    return true;
  }

  /* ---- 删除项目 ---- */
  async function confirmDeleteProject() {
    if (!detail || busyAction) return;
    const name = detail.name;
    const workingDir = detail.workingDir;
    const total = Number(detail.totalServices) || 0;
    const source = sourceOf(detail);
    const isManaged = source ? source.managed : false;

    const result = await confirmDialog({
      title: `删除项目 ${name}？`,
      danger: true,
      confirmLabel: "删除项目",
      cancelLabel: "取消",
      message: [
        el(
          "p",
          null,
          isManaged
            ? `将停止并移除该栈下的 ${total} 个服务容器与 Compose 网络，并永久删除受管的项目目录。`
            : `将停止并移除该栈下的 ${total} 个服务容器与 Compose 网络，并解除项目与工作台的绑定。`,
        ),
        el("p", { class: "cm-mono", style: { fontSize: "0.75rem", color: "var(--godesk-muted)" } }, workingDir),
        el(
          "p",
          { class: "cm-caption" },
          isManaged
            ? "此操作不可撤销；受管目录及其中文件将被永久删除，未挂载到命名卷的数据会一并丢失。"
            : "宿主机目录及编排文件将被完整保留；此操作不可撤销，未挂载到命名卷的数据会一并丢失。",
        ),
      ],
      checkbox: { label: "同时移除关联数据卷（compose down --volumes）", defaultChecked: false },
      details: [
        ACTION_INFO.remove.command,
        `工作目录：${workingDir}`,
        isManaged ? "受管项目目录将一并删除" : "宿主机目录及编排文件将被完整保留",
        "勾选「同时移除关联数据卷」时追加 --volumes（docker compose down --volumes）",
      ].join("\n"),
    });
    if (!result.confirmed) return;

    await deleteProject(name, result.checked);
  }

  async function deleteProject(name, removeVolumes) {
    if (!ui || !ui.consoleApi) return;
    const consoleRef = ui.consoleApi;

    busyAction = "remove";
    syncActionState();
    syncDirty();
    consoleRef.start(`删除项目 ${name}`);
    consoleRef.setOpen(true);

    try {
      // 单条原子流：后端负责 down 并解除/清理项目，避免两条流之间的竞态。
      const removeHandle = api.runComposeAction(
        name,
        "remove",
        (line, level) => appendConsole(line, level),
        { removeVolumes: Boolean(removeVolumes) },
      );
      runningHandle = removeHandle;
      await removeHandle.promise;
      runningHandle = null;

      consoleRef.finish(true, `项目 ${name} 已删除`);
      if (!disposed) toast(`已删除 Compose 项目 ${name}`, "success");

      projects = projects.filter((project) => project.name !== name);
      closeWorkbench("项目已删除");
      await refreshProjects();
      refreshShell();
    } catch (error) {
      runningHandle = null;
      if (isCancelError(error)) {
        consoleRef.finish(false, "已取消删除");
        if (!disposed) toast("已取消删除项目", "warning");
      } else {
        appendConsole(errorMessage(error), "error");
        if (error && error.details) appendConsole(error.details, "error");
        if (error && error.command) appendConsole(`$ ${error.command}`, "muted");
        consoleRef.finish(false, "删除失败");
        if (!disposed) toast(errorMessage(error), "danger");
      }
    } finally {
      busyAction = "";
      syncActionState();
    }
  }

  /* ---- 数据刷新 ---- */
  async function refreshSelected() {
    if (disposed || !selectedName) return;
    try {
      const fresh = await api.getComposeProject(selectedName);
      if (disposed || !detail) return;
      detail = Object.assign({}, detail, fresh);
      paintHeader();
    } catch (error) {
      if (disposed) return;
      if (error && error.code === "NOT_FOUND") {
        toast("项目已不存在，已返回项目列表。", "warning");
        closeWorkbench("项目已不存在");
      } else {
        toast(errorMessage(error), "danger");
      }
    }
  }

  async function refreshProjects() {
    try {
      const list = await api.listComposeProjects();
      if (disposed) return;
      projects = sortProjects(list);
      renderList();
      if (selectedName && !projects.some((project) => project.name === selectedName)) {
        closeWorkbench("项目已不存在");
      }
    } catch (error) {
      if (!disposed) toast(errorMessage(error), "danger");
    }
  }

  /* ---- 选中 / 关闭 ---- */
  function confirmDiscard() {
    return confirmDialog({
      title: "放弃未保存的更改？",
      message: `${selectedName || "当前项目"} 的 ${configFileOf(detail)} 或 .env 存在未保存修改，继续会丢失这些编辑。`,
      confirmLabel: "放弃更改",
      cancelLabel: "继续编辑",
      danger: true,
    });
  }

  async function selectProject(name) {
    if (disposed || !name) return false;
    if (busyAction) {
      toast("正在执行 Compose 操作，请完成或取消后再切换项目。", "warning");
      return false;
    }
    if (name === selectedName) {
      showDetail(true);
      return true;
    }
    if (selectedName && isDirty()) {
      const discard = await confirmDiscard();
      if (!discard) {
        renderList();
        return false;
      }
    }

    try {
      const fetched = await api.getComposeProject(name);
      if (disposed) return false;
      selectedName = name;
      detail = fetched;
      renderList();
      renderWorkbench(fetched);
      workspace.setDetailTitle(name);
      showDetail(true);
      setTitle(`Compose · ${name}`);
      setHint(`Compose · ${name} · ${statusLabel(fetched.status)}`);
      return true;
    } catch (error) {
      if (disposed) return false;
      toast(errorMessage(error), "danger");
      if (error && error.code === "NOT_FOUND") await refreshProjects();
      return false;
    }
  }

  function closeWorkbench(reason) {
    selectedName = "";
    detail = null;
    disposeWorkbench();
    showDetail(false);
    renderList();
    if (!projects.length) renderPlaceholder("empty");
    else renderPlaceholder(reason ? "message" : "select", reason);
    setTitle("Compose 项目");
    setHint("Compose · 已返回项目列表");
    lastDirty = false;
  }

  /* ---- 新建项目弹窗 ---- */
  function openCreateDialog() {
    if (disposed) return;
    if (busyAction) {
      toast("正在执行 Compose 操作，完成后再新建项目。", "warning");
      return;
    }
    if (isDirty()) {
      toast("当前项目有未保存修改，先保存或放弃后再新建。", "warning");
      return;
    }

    let handle = null;
    let creating = false;
    const initialTemplate = TEMPLATES.find((template) => template.id === defaultTemplateId) || TEMPLATES[0];
    const templateState = { id: initialTemplate.id };

    const nameField = inputField({
      label: "项目名称",
      placeholder: "例如 web-stack",
      required: true,
      hint: "仅允许小写字母、数字、下划线与连字符；同时用作工作目录名。",
      onInput: () => nameField.setError(""),
    });

    const statusHost = el("div", { style: { minWidth: "0" } });
    function setStatus(node) {
      statusHost.replaceChildren();
      if (node) statusHost.append(node);
    }

    const yamlEditor = codeEditor({
      value: initialTemplate.yaml,
      baseline: initialTemplate.yaml,
      language: "YAML",
      ariaLabel: "初始 compose.yaml",
    });
    const envEditor = codeEditor({
      value: initialTemplate.env,
      baseline: initialTemplate.env,
      language: "dotenv",
      ariaLabel: "初始 .env",
    });
    const yamlWrap = fixedPane(yamlEditor, "240px");
    const envWrap = fixedPane(envEditor, "200px");
    envWrap.style.display = "none";

    const fileTabs = tabs({
      items: [
        { id: "yaml", label: "compose.yaml", icon: "file-text" },
        { id: "env", label: ".env", icon: "key" },
      ],
      value: "yaml",
      label: "初始文件",
      compact: true,
      onChange: (id) => {
        yamlWrap.style.display = id === "yaml" ? "flex" : "none";
        envWrap.style.display = id === "env" ? "flex" : "none";
      },
    });

    const templateTabs = tabs({
      items: TEMPLATES.map((template) => ({ id: template.id, label: template.label })),
      value: templateState.id,
      label: "项目模板",
      compact: true,
      onChange: (id) => applyTemplate(id),
    });

    const templateHint = el("p", { class: "cm-caption" }, initialTemplate.description);

    function applyTemplate(id) {
      const template = TEMPLATES.find((item) => item.id === id) || TEMPLATES[0];
      templateState.id = template.id;
      templateHint.textContent = template.description;
      yamlEditor.setValue(template.yaml);
      yamlEditor.setBaseline(template.yaml);
      envEditor.setValue(template.env);
      envEditor.setBaseline(template.env);
      setStatus(feedback(`已载入「${template.name}」模板。`, "info"));
    }

    const body = el(
      "div",
      { class: "cm-stack", style: { gap: "10px" } },
      nameField,
      el("div", { class: "cm-stack", style: { gap: "4px" } }, templateTabs, templateHint),
      el("div", { class: "cm-stack", style: { gap: "0" } }, fileTabs, yamlWrap, envWrap),
      statusHost,
    );

    const cancelBtn = button("取消", {
      variant: "secondary",
      onClick: () => {
        if (handle) handle.close("cancel");
      },
    });
    const createBtn = button("创建项目", { variant: "primary", icon: "plus" });
    createBtn.addEventListener("click", () => submitCreate());

    handle = openDialog({
      title: "新建 Compose 项目",
      help: "模板中的 compose.yaml 与 .env 可直接编辑；${VAR} 引用会在校验时对照 .env 检查。",
      body,
      actions: [cancelBtn, createBtn],
      wide: true,
      initialFocus: () => nameField.control,
    });
    trackDialog(handle);

    function submitCreate() {
      if (creating) return;
      nameField.setError("");
      const name = String(nameField.getValue() || "").trim();
      if (!NAME_RE.test(name)) {
        nameField.setError("名称需以小写字母或数字开头，只能包含小写字母、数字、_ 与 -。");
        nameField.control.focus();
        return;
      }
      if (projects.some((project) => project.name === name)) {
        nameField.setError(`项目 ${name} 已存在。`);
        nameField.control.focus();
        return;
      }
      const yaml = yamlEditor.getValue();
      const env = envEditor.getValue();
      if (!yaml.trim()) {
        setStatus(feedback("compose.yaml 内容不能为空。", "danger"));
        return;
      }
      const check = validateComposeYaml(yaml, env);
      if (!check.ok) {
        setStatus(feedback(`模板内容未通过校验：${check.errors[0].message}`, "danger", {
          title: "配置存在错误",
          details: check.errors.map((item) => `第 ${item.line} 行：${item.message}`).join("\n"),
        }));
        return;
      }

      creating = true;
      buttonBusy(createBtn, true, "创建中…");
      setStatus(feedback("正在创建项目并生成目录…", "info"));

      api.createComposeProject({ name, yaml, env, template: templateState.id })
        .then(async (created) => {
          if (disposed) return;
          handle.close("created");
          toast(`已创建 Compose 项目 ${created.name}`, "success");
          if (searchInput.value) {
            searchInput.value = "";
            syncSearchClear();
          }
          await refreshProjects();
          await selectProject(created.name);
        })
        .catch((error) => {
          if (disposed) return;
          setStatus(feedback(errorMessage(error), "danger", {
            title: "创建失败",
            details: error && error.details,
            command: error && error.command,
          }));
          toast(errorMessage(error), "danger");
        })
        .finally(() => {
          creating = false;
          buttonBusy(createBtn, false);
        });
    }
  }

  /* ---- 导入项目弹窗 ---- */
  function openImportDialog() {
    if (disposed) return;
    if (busyAction) {
      toast("正在执行 Compose 操作，完成后再导入项目。", "warning");
      return;
    }
    if (isDirty()) {
      toast("当前项目有未保存修改，先保存或放弃后再导入。", "warning");
      return;
    }

    let handle = null;
    let importing = false;
    let mode = "paste";
    let nameTouched = false;
    const fileState = { name: "", text: "" };

    const nameField = inputField({
      label: "项目名称",
      placeholder: "例如 caddy",
      required: true,
      hint: "仅允许小写字母、数字、下划线与连字符；用于识别该 Compose 堆栈。",
      onInput: () => {
        nameTouched = true;
        nameField.setError("");
      },
    });

    const statusHost = el("div", { style: { minWidth: "0" } });
    function setStatus(node) {
      statusHost.replaceChildren();
      if (node) statusHost.append(node);
    }

    /* 方式 ① 粘贴 */
    const pasteEditor = codeEditor({
      value: "",
      language: "YAML",
      ariaLabel: "粘贴 compose.yaml",
    });
    const envField = textareaField({
      label: ".env（可选）",
      rows: 3,
      mono: true,
      placeholder: "KEY=VALUE",
      ariaLabel: ".env 内容",
    });
    const pastePanel = el(
      "div",
      { class: "cm-stack", style: { gap: "8px" } },
      fixedPane(pasteEditor, "210px"),
      envField,
    );

    /* 方式 ② 本地文件 */
    const fileInput = el("input", {
      type: "file",
      accept: ".yml,.yaml",
      style: { display: "none" },
      "aria-hidden": "true",
      tabindex: "-1",
    });
    const fileInfo = el("div", { class: "cm-stack", style: { gap: "6px" } });
    const chooseBtn = button("选择 .yml / .yaml 文件", {
      variant: "secondary",
      icon: "upload",
      onClick: () => fileInput.click(),
    });
    const filePanel = el(
      "div",
      { class: "cm-stack", style: { gap: "8px" } },
      el("div", { class: "cm-row", style: { gap: "8px" } }, chooseBtn, fileInput),
      fileInfo,
    );

    fileInput.addEventListener("change", () => {
      const file = fileInput.files && fileInput.files[0];
      if (file) pickFile(file);
    });

    async function pickFile(file) {
      if (!/\.(yml|yaml)$/i.test(file.name)) {
        fileState.name = "";
        fileState.text = "";
        fileInfo.replaceChildren(feedback("仅支持 .yml 或 .yaml 文件。", "danger"));
        return;
      }
      try {
        const text = await readFileText(file);
        if (disposed) return;
        fileState.name = file.name;
        fileState.text = text;
        fileInfo.replaceChildren(
          feedback(`已读取 ${file.name} · ${text.split("\n").length} 行 · ${fmtBytes(byteLength(text))}`, "success", { title: "文件已载入" }),
        );
        if (!nameTouched && !nameField.getValue().trim()) {
          nameField.setValue(nameFromFile(file.name));
        }
        setStatus(null);
      } catch (error) {
        fileState.name = "";
        fileState.text = "";
        fileInfo.replaceChildren(feedback(errorMessage(error), "danger"));
      }
    }

    /* 方式 ③ 宿主机目录 */
    const pathField = inputField({
      label: "宿主机目录",
      placeholder: "/srv/stacks/caddy",
      onInput: (value) => {
        pathField.setError("");
        if (!nameTouched && !nameField.getValue().trim() && value) {
          nameField.setValue(nameFromPath(value));
        }
      },
    });
    const pathPanel = el(
      "div",
      { class: "cm-stack", style: { gap: "8px" } },
      pathField,
    );

    const panels = { paste: pastePanel, file: filePanel, path: pathPanel };
    pastePanel.style.display = "";
    filePanel.style.display = "none";
    pathPanel.style.display = "none";

    const modeTabs = tabs({
      items: [
        { id: "paste", label: "粘贴 YAML", icon: "file-text" },
        { id: "file", label: "本地文件", icon: "upload" },
        { id: "path", label: "宿主机目录", icon: "folder" },
      ],
      value: "paste",
      label: "导入方式",
      compact: true,
      onChange: (id) => setMode(id),
    });

    function setMode(id) {
      mode = panels[id] ? id : "paste";
      for (const [key, panel] of Object.entries(panels)) {
        panel.style.display = key === mode ? "" : "none";
      }
      setStatus(null);
    }

    const body = el(
      "div",
      { class: "cm-stack", style: { gap: "10px" } },
      nameField,
      modeTabs,
      panels.paste,
      panels.file,
      panels.path,
      statusHost,
    );

    const cancelBtn = button("取消", {
      variant: "secondary",
      onClick: () => {
        if (handle) handle.close("cancel");
      },
    });
    const submitBtn = button("导入项目", { variant: "primary", icon: "download" });
    submitBtn.addEventListener("click", () => submitImport());

    handle = openDialog({
      title: "导入 Compose 项目",
      help: "支持粘贴 YAML、上传 .yml/.yaml 文件（仅在浏览器内读取），或绑定宿主机已有目录（保留原目录位置，支持就地编辑与启停，删除项目时不会删除宿主机文件）。",
      body,
      actions: [cancelBtn, submitBtn],
      wide: true,
      initialFocus: () => nameField.control,
    });
    trackDialog(handle);

    async function submitImport() {
      if (importing) return;
      nameField.setError("");
      pathField.setError("");
      const name = String(nameField.getValue() || "").trim();
      if (!NAME_RE.test(name)) {
        nameField.setError("名称需以小写字母或数字开头，只能包含小写字母、数字、_ 与 -。");
        nameField.control.focus();
        return;
      }
      if (projects.some((project) => project.name === name)) {
        nameField.setError(`项目 ${name} 已存在。`);
        nameField.control.focus();
        return;
      }

      let payload = null;
      if (mode === "path") {
        const path = String(pathField.getValue() || "").trim();
        if (!path.startsWith("/")) {
          pathField.setError("请输入绝对路径，例如 /srv/stacks/caddy。");
          pathField.control.focus();
          return;
        }
        payload = { name, mode: "path", path };
      } else {
        const yaml = mode === "file" ? fileState.text : pasteEditor.getValue();
        const env = mode === "paste" ? envField.getValue() : "";
        if (!yaml.trim()) {
          setStatus(feedback(mode === "file" ? "请选择一个 compose 文件。" : "请粘贴 compose.yaml 内容。", "danger"));
          return;
        }
        const check = validateComposeYaml(yaml, env);
        if (!check.ok) {
          setStatus(feedback(`内容未通过校验：${check.errors[0].message}`, "danger", {
            title: "配置存在错误",
            details: check.errors.map((item) => `第 ${item.line} 行：${item.message}`).join("\n"),
          }));
          return;
        }
        payload = { name, mode: mode === "file" ? "file" : "paste", yaml, env };
      }

      importing = true;
      buttonBusy(submitBtn, true, "导入中…");
      setStatus(feedback("正在导入项目…", "info"));

      api.importComposeProject(payload)
        .then(async (created) => {
          if (disposed) return;
          handle.close("imported");
          toast(`已导入 Compose 项目 ${created.name}`, "success");
          if (searchInput.value) {
            searchInput.value = "";
            syncSearchClear();
          }
          await refreshProjects();
          await selectProject(created.name);
        })
        .catch((error) => {
          if (disposed) return;
          const action = payload && payload.mode === "path"
            ? button("改用粘贴 YAML", {
              variant: "secondary",
              icon: "file-text",
              onClick: () => {
                modeTabs.select("paste");
              },
            })
            : null;
          setStatus(feedback(errorMessage(error), "danger", {
            title: "导入失败",
            details: error && error.details,
            command: error && error.command,
            action,
          }));
          toast(errorMessage(error), "danger");
        })
        .finally(() => {
          importing = false;
          buttonBusy(submitBtn, false);
        });
    }
  }

  /* ---- 弹窗跟踪（destroy 时关闭） ---- */
  const trackedDialogs = new Set();
  function trackDialog(handle) {
    if (!handle) return handle;
    trackedDialogs.add(handle);
    if (handle.root) {
      handle.root.addEventListener("close", () => trackedDialogs.delete(handle), { once: true });
    }
    return handle;
  }

  /* ---- 路由动作 ---- */
  function handleRouteAction() {
    if (routeActionDone) return;
    const action = initialRoute.action;
    if (action === "new") {
      routeActionDone = true;
      openCreateDialog();
    } else if (action === "import") {
      routeActionDone = true;
      openImportDialog();
    } else {
      routeActionDone = true;
    }
  }

  /* ---- 初次加载 / 引擎切换 ---- */
  async function loadAll() {
    if (disposed) return;
    renderListLoading();
    renderPlaceholderLoading();
    try {
      const [list, settings] = await Promise.all([
        api.listComposeProjects(),
        api.getSettings().catch(() => null),
      ]);
      if (disposed) return;

      projects = sortProjects(list);
      const workingRoot = settings && settings.composeWorkingDir
        ? String(settings.composeWorkingDir)
        : (owner.engineContext && owner.engineContext.settings && owner.engineContext.settings.composeWorkingDir) || "";
      if (workingRoot) managedRoot = workingRoot.replace(/\/+$/, "");
      if (settings && typeof settings.composeTemplate === "string" && settings.composeTemplate) {
        defaultTemplateId = settings.composeTemplate;
      }

      hideFatal();
      renderList();
      if (!projects.length) {
        renderPlaceholder("empty");
      } else if (!selectedName) {
        renderPlaceholder("select");
      }


      if (initialRoute.name) {
        const present = projects.some((project) => project.name === initialRoute.name);
        if (present) await selectProject(initialRoute.name);
        else toast(`未找到 Compose 项目 ${initialRoute.name}`, "warning");
      } else if (!selectedName && projects.length && isWide()) {
        await selectProject(projects[0].name);
      }

      handleRouteAction();
    } catch (error) {
      if (disposed) return;
      projects = [];
      renderList();
      renderPlaceholder("empty");
      showFatal(error);
    }
  }

  function retryLoad() {
    if (disposed) return;
    hideFatal();
    cancelCurrentAction();
    busyAction = "";
    selectedName = "";
    detail = null;
    disposeWorkbench();
    showDetail(false);
    loadAll();
  }

  function handleEngineChange() {
    if (disposed) return;
    const wasDirty = isDirty();
    cancelCurrentAction();
    busyAction = "";
    if (wasDirty) toast("引擎已切换，Compose 工作台的未保存修改已丢弃。", "warning");
    selectedName = "";
    detail = null;
    disposeWorkbench();
    showDetail(false);
    projects = [];
    renderList();
    renderPlaceholder("select");
    loadAll();
  }

  /* ---- 订阅 / 生命周期 ---- */
  const unsubscribe = subscribeState((snapshot) => {
    if (disposed) return;
    const engineId = snapshot && snapshot.engineId;
    if (!engineId || engineId === lastEngineId) return;
    lastEngineId = engineId;
    handleEngineChange();
  });

  const abortHandler = () => {
    cancelCurrentAction();
  };
  if (owner.signal && typeof owner.signal.addEventListener === "function") {
    if (!owner.signal.aborted) owner.signal.addEventListener("abort", abortHandler);
  }

  function beforeLeaveHandler() {
    if (busyAction) {
      const actionLabel = ACTION_INFO[busyAction] ? ACTION_INFO[busyAction].label : busyAction;
      return confirmDialog({
        title: "离开 Compose 工作台？",
        message: `${detail ? detail.name : "当前项目"} 正在执行「${actionLabel}」。离开会中断实时输出；容器操作可能已在引擎中继续。`,
        confirmLabel: "离开并中断输出",
        cancelLabel: "留在此页",
        danger: true,
      }).then((confirmed) => {
        if (confirmed) cancelCurrentAction();
        return Boolean(confirmed);
      });
    }
    if (isDirty()) return confirmDiscard();
    return true;
  }

  function focusSearchHandler() {
    if (!workspace || !searchInput) return;
    if (workspace.root.dataset.stacked === "true" && detailOpen) {
      showDetail(false);
      setTitle("Compose 项目");
      setHint("Compose · 项目列表");
    }
    searchInput.focus();
    if (typeof searchInput.select === "function") searchInput.select();
  }

  function destroyHandler() {
    if (disposed) return;
    disposed = true;
    selectedName = "";
    detail = null;
    if (owner.signal && typeof owner.signal.removeEventListener === "function") {
      owner.signal.removeEventListener("abort", abortHandler);
    }
    cancelCurrentAction();
    for (const handle of trackedDialogs) {
      try {
        handle.close("");
      } catch {
        /* ignore */
      }
    }
    trackedDialogs.clear();
    if (unsubscribe) unsubscribe();
    if (resizeObserver) resizeObserver.disconnect();
    disposeWorkbench();
    if (workspace && typeof workspace.destroy === "function") workspace.destroy();
    root.replaceChildren();
  }

  /* ---- 启动 ---- */
  syncSearchClear();
  renderListLoading();
  renderPlaceholderLoading();
  await loadAll();

  return {
    destroy: destroyHandler,
    beforeLeave: beforeLeaveHandler,
    focusSearch: focusSearchHandler,
  };
}
