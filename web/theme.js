/**
 * GoDesk 外观（主题 + 强调色）同步。
 *
 * - 嵌入 GoDesk 同源 iframe 时，以宿主 documentElement 的
 *   `data-theme` / `data-theme-preference` / `data-accent` 为事实来源，
 *   并通过 MutationObserver 实时跟随宿主切换。
 * - 独立打开时（或无法访问宿主文档），读取 localStorage 的
 *   `godesk-theme`（兼容 `react-web-desktop-theme`）与 `godesk-accent`，
 *   无显式配置则跟随 `prefers-color-scheme`。
 * - 手动切换始终持久化到 localStorage；嵌入时只在本页生效，
 *   宿主下一次变更会重新接管外观。
 */

export const THEME_OPTIONS = [
  { id: "system", label: "跟随系统" },
  { id: "light", label: "浅色" },
  { id: "dark", label: "深色" },
];

export const ACCENT_OPTIONS = [
  { id: "blue", label: "系统蓝", light: "#0067C0", dark: "#60CDFF" },
  { id: "iris", label: "鸢尾紫", light: "#6246B5", dark: "#BBA7FA" },
  { id: "teal", label: "青碧", light: "#007C7B", dark: "#4FD1C5" },
  { id: "amber", label: "琥珀", light: "#B45309", dark: "#FBBF24" },
  { id: "rose", label: "玫瑰", light: "#BE185D", dark: "#F472B6" },
];

const THEME_KEY = "godesk-theme";
const LEGACY_THEME_KEY = "react-web-desktop-theme";
const ACCENT_KEY = "godesk-accent";

const THEME_IDS = new Set(THEME_OPTIONS.map((option) => option.id));
const ACCENT_IDS = new Set(ACCENT_OPTIONS.map((option) => option.id));

const docRoot = document.documentElement;
const systemQuery = typeof window.matchMedia === "function"
  ? window.matchMedia("(prefers-color-scheme: dark)")
  : null;

const listeners = new Set();
/** 用户手动选择，优先于宿主直到宿主再次变更属性。 */
const override = { theme: null, accent: null };

let state = {
  themePreference: "system",
  resolvedTheme: "light",
  accent: "blue",
  syncedFromHost: false,
};

let ready = false;
let globalBound = false;
let hostRoot = null;
let hostObserver = null;

function isThemeId(value) {
  return typeof value === "string" && THEME_IDS.has(value);
}

function isAccentId(value) {
  return typeof value === "string" && ACCENT_IDS.has(value);
}

function readStored(key) {
  try {
    return window.localStorage.getItem(key);
  } catch (error) {
    return null;
  }
}

function persist(key, value) {
  try {
    window.localStorage.setItem(key, value);
  } catch (error) {
    // 存储不可用（隐私模式）时，本次会话仍然生效。
  }
}

function storedPreference() {
  const modern = readStored(THEME_KEY);
  if (isThemeId(modern)) return modern;
  const legacy = readStored(LEGACY_THEME_KEY);
  if (isThemeId(legacy)) return legacy;
  const firstPaint = docRoot.dataset.themePreference;
  return isThemeId(firstPaint) ? firstPaint : "system";
}

function storedAccent() {
  const stored = readStored(ACCENT_KEY);
  if (isAccentId(stored)) return stored;
  const firstPaint = docRoot.dataset.accent;
  return isAccentId(firstPaint) ? firstPaint : "blue";
}

function systemResolved() {
  return systemQuery && systemQuery.matches ? "dark" : "light";
}

/** 同源宿主根元素；跨域时访问抛错并返回 null。 */
function getHostRoot() {
  try {
    if (window.parent === window) return null;
    const parentDocument = window.parent.document;
    return parentDocument ? parentDocument.documentElement : null;
  } catch (error) {
    return null;
  }
}

function readHostState() {
  if (!hostRoot) return null;
  try {
    const data = hostRoot.dataset;
    if (!data) return null;
    const theme = data.theme === "dark" ? "dark" : data.theme === "light" ? "light" : null;
    const preference = isThemeId(data.themePreference) ? data.themePreference : null;
    const accent = isAccentId(data.accent) ? data.accent : null;
    if (!theme && !preference && !accent) return null;
    return { theme, preference, accent };
  } catch (error) {
    return null;
  }
}

function computeState() {
  const host = hostRoot ? readHostState() : null;
  const hostTheme = host ? host.theme : null;
  const hostAccent = host ? host.accent : null;
  const hostPreference = host ? host.preference : null;

  let preference;
  if (override.theme) preference = override.theme;
  else if (hostPreference) preference = hostPreference;
  else if (hostTheme) preference = hostTheme;
  else preference = storedPreference();

  const accent = override.accent || hostAccent || storedAccent();

  let resolvedTheme;
  if (override.theme) {
    resolvedTheme = override.theme === "system" ? systemResolved() : override.theme;
  } else if (hostTheme) {
    resolvedTheme = hostTheme;
  } else {
    resolvedTheme = preference === "system" ? systemResolved() : preference;
  }

  return {
    themePreference: preference,
    resolvedTheme,
    accent,
    syncedFromHost: Boolean(hostTheme || hostPreference),
  };
}

function applyState(next) {
  docRoot.dataset.theme = next.resolvedTheme;
  docRoot.dataset.themePreference = next.themePreference;
  docRoot.dataset.accent = next.accent;
}

function notify() {
  for (const listener of listeners) {
    try {
      listener();
    } catch (error) {
      console.error("[theme] 外观订阅回调失败", error);
    }
  }
}

function publish(next) {
  const changed = next.themePreference !== state.themePreference
    || next.resolvedTheme !== state.resolvedTheme
    || next.accent !== state.accent
    || next.syncedFromHost !== state.syncedFromHost;
  state = next;
  applyState(next);
  if (changed) notify();
}

function refresh(options = {}) {
  if (options.fromHost) {
    override.theme = null;
    override.accent = null;
  }
  publish(computeState());
}

function onStorage(event) {
  if (event.key !== null && event.key !== THEME_KEY
    && event.key !== LEGACY_THEME_KEY && event.key !== ACCENT_KEY) {
    return;
  }
  refresh();
}

function onSystemChange() {
  refresh();
}

function onVisibilityChange() {
  if (document.visibilityState === "visible") {
    setupHostObserver();
    refresh();
  }
}

function onWindowFocus() {
  setupHostObserver();
  refresh();
}

function bindGlobalListeners() {
  if (globalBound) return;
  globalBound = true;
  window.addEventListener("storage", onStorage);
  if (systemQuery) {
    if (typeof systemQuery.addEventListener === "function") {
      systemQuery.addEventListener("change", onSystemChange);
    } else if (typeof systemQuery.addListener === "function") {
      systemQuery.addListener(onSystemChange);
    }
  }
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("focus", onWindowFocus);
}

function setupHostObserver() {
  const nextHost = getHostRoot();
  if (nextHost !== hostRoot) {
    if (hostObserver) {
      hostObserver.disconnect();
      hostObserver = null;
    }
    hostRoot = nextHost;
  }
  if (!hostRoot || hostObserver) return;
  try {
    hostObserver = new MutationObserver(() => {
      refresh({ fromHost: true });
    });
    hostObserver.observe(hostRoot, {
      attributes: true,
      attributeFilter: ["data-theme", "data-accent", "data-theme-preference"],
    });
  } catch (error) {
    hostObserver = null;
  }
}

function ensureReady() {
  if (ready) return;
  ready = true;
  if (!hostRoot) hostRoot = getHostRoot();
  publish(computeState());
}

/** 启动主题同步；重复调用安全。 */
export function initThemeSync() {
  ensureReady();
  bindGlobalListeners();
  setupHostObserver();
  refresh({ fromHost: true });
}

/** 当前外观快照。 */
export function getAppearance() {
  ensureReady();
  return {
    themePreference: state.themePreference,
    resolvedTheme: state.resolvedTheme,
    accent: state.accent,
    syncedFromHost: state.syncedFromHost,
  };
}

/** 设置主题偏好：system | light | dark。 */
export function setThemePreference(preference) {
  ensureReady();
  if (!isThemeId(preference)) return getAppearance();
  override.theme = preference;
  persist(THEME_KEY, preference);
  publish(computeState());
  return getAppearance();
}

/** 设置强调色：blue | iris | teal | amber | rose。 */
export function setAccentPreference(accent) {
  ensureReady();
  if (!isAccentId(accent)) return getAppearance();
  override.accent = accent;
  persist(ACCENT_KEY, accent);
  publish(computeState());
  return getAppearance();
}

/** 订阅外观变化，返回取消订阅函数。 */
export function subscribeAppearance(listener) {
  if (typeof listener !== "function") return () => {};
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// 模块加载即应用一次，保证首帧脚本缺失或被覆盖时外观仍然正确。
ensureReady();
