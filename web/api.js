/**
 * web/api.js — UI 与容器后端之间的唯一边界层
 *
 * 传输协议：
 *  - REST：`${EXT_BASE}/api`，请求 / 响应均为 JSON；非 2xx 统一抛出
 *    `ContainerEngineError`（code / message / details / command）。
 *  - WS：`${EXT_BASE}/events`，单连接多路复用，消息形如 `{ event, data }`：
 *      - `state:changed` → data 为 `{ reason, engineId, ... }`
 *      - `stream:chunk`  → data 至少包含 `streamId`
 *      - `stream:end`    → data 至少包含 `streamId`
 *
 * 路径从 window.location.pathname 推导，既可独立访问
 * `http://127.0.0.1:5001/extensions/de.jianwang.container-manage/web/`，
 * 也可嵌入任意反向代理前缀。
 *
 * 契约：默认导出 api，具名导出 subscribeState。
 */

const match = window.location.pathname.match(/^(.*?\/extensions\/[^/]+)\/web(?:\/.*)?$/);
const EXT_BASE = match ? match[1] : "/extensions/de.jianwang.container-manage";
const API_BASE = `${EXT_BASE}/api`;
const WS_PATH = `${EXT_BASE}/events`;

/* -------------------------------------------------------------------------- */
/* HTTP                                                                       */
/* -------------------------------------------------------------------------- */

function createError({ code, message, details, command, status } = {}) {
  const error = new Error(message || "容器引擎请求失败");
  error.name = "ContainerEngineError";
  error.code = code || "NETWORK_ERROR";
  error.details = details;
  error.command = command;
  if (status !== undefined) error.status = status;
  return error;
}

async function request(method, path, body) {
  let res;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method,
      headers: {
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: "same-origin",
    });
  } catch (cause) {
    throw createError({
      code: "NETWORK_ERROR",
      message: cause && cause.message ? cause.message : "无法连接扩展后端",
    });
  }

  const text = await res.text().catch(() => "");
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch (error) {
      payload = null;
    }
  }

  if (!res.ok) {
    throw createError({
      code: payload?.code || payload?.error?.code || "NETWORK_ERROR",
      message: payload?.message || payload?.error?.message || `HTTP ${res.status}`,
      details: payload?.details ?? payload?.error?.details,
      command: payload?.command ?? payload?.error?.command,
      status: res.status,
    });
  }

  return payload;
}

/* -------------------------------------------------------------------------- */
/* WebSocket 多路复用                                                         */
/* -------------------------------------------------------------------------- */

const stateListeners = new Set();
const streamHandlers = new Map();
/** streamId -> 在 POST /streams/* 返回 streamId 之前提前到达的 chunk */
const pendingChunks = new Map();
/** streamId -> 提前到达的 stream:end */
const pendingEnds = new Map();

let socket = null;
let reconnectTimer = null;
let reconnectAttempt = 0;

function hasSubscribers() {
  return stateListeners.size > 0 || streamHandlers.size > 0;
}

function socketUrl() {
  const scheme = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${scheme}//${window.location.host}${WS_PATH}`;
}

function ensureSocket() {
  if (typeof WebSocket === "undefined") return null;
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    return socket;
  }
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  let ws;
  try {
    ws = new WebSocket(socketUrl());
  } catch (error) {
    scheduleReconnect();
    return null;
  }

  socket = ws;
  ws.addEventListener("open", () => {
    if (socket === ws) reconnectAttempt = 0;
  });
  ws.addEventListener("message", (event) => {
    handleSocketMessage(event.data);
  });
  ws.addEventListener("close", () => {
    if (socket !== ws) return;
    socket = null;
    scheduleReconnect();
  });
  ws.addEventListener("error", () => {
    try {
      ws.close();
    } catch (error) {
      /* 由 close 事件统一安排重连 */
    }
  });
  return ws;
}

function scheduleReconnect() {
  if (!hasSubscribers() || reconnectTimer) return;
  const delay = Math.min(500 * 2 ** reconnectAttempt, 5000);
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (!hasSubscribers()) return;
    ensureSocket();
  }, delay);
}

function maybeCloseSocket() {
  if (hasSubscribers()) return;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  reconnectAttempt = 0;
  if (socket) {
    const ws = socket;
    socket = null;
    try {
      ws.close();
    } catch (error) {
      /* ignore */
    }
  }
  pendingChunks.clear();
  pendingEnds.clear();
}

function handleSocketMessage(raw) {
  if (typeof raw !== "string") return;
  let message;
  try {
    message = JSON.parse(raw);
  } catch (error) {
    return;
  }
  if (!message || typeof message !== "object") return;
  const data = message.data;
  switch (message.event) {
    case "state:changed":
      for (const listener of Array.from(stateListeners)) {
        try {
          listener(data);
        } catch (error) {
          console.warn("[api] state listener 执行失败", error);
        }
      }
      break;
    case "stream:chunk":
      dispatchChunk(data);
      break;
    case "stream:end":
      dispatchEnd(data);
      break;
    default:
      break;
  }
}

function invokeOnChunk(handler, data) {
  try {
    if (typeof handler.onChunk === "function") handler.onChunk(data);
  } catch (error) {
    console.warn("[api] stream chunk 处理失败", error);
  }
}

function invokeOnEnd(handler, data) {
  try {
    if (typeof handler.onEnd === "function") handler.onEnd(data);
  } catch (error) {
    console.warn("[api] stream end 处理失败", error);
  }
}

function dispatchChunk(data) {
  const streamId = data && data.streamId;
  if (!streamId) return;
  const handler = streamHandlers.get(streamId);
  if (handler) {
    invokeOnChunk(handler, data);
    return;
  }
  // POST 返回 streamId 之前后端可能已经推送数据，先按 streamId 暂存。
  const buffered = pendingChunks.get(streamId) || [];
  buffered.push(data);
  if (buffered.length > 4000) buffered.splice(0, buffered.length - 4000);
  pendingChunks.set(streamId, buffered);
}

function dispatchEnd(data) {
  const streamId = data && data.streamId;
  if (!streamId) return;
  const handler = streamHandlers.get(streamId);
  if (!handler) {
    pendingEnds.set(streamId, data);
    return;
  }
  streamHandlers.delete(streamId);
  pendingChunks.delete(streamId);
  invokeOnEnd(handler, data);
  maybeCloseSocket();
}

function attachStream(streamId, handler) {
  const buffered = pendingChunks.get(streamId);
  pendingChunks.delete(streamId);
  if (buffered && buffered.length) {
    for (const chunk of buffered) invokeOnChunk(handler, chunk);
  }

  const ended = pendingEnds.get(streamId);
  if (ended !== undefined) {
    pendingEnds.delete(streamId);
    invokeOnEnd(handler, ended);
    maybeCloseSocket();
    return;
  }

  streamHandlers.set(streamId, handler);
  ensureSocket();
}

/** 订阅后端状态事件（state:changed）；返回取消订阅函数。 */
export function subscribeState(fn) {
  if (typeof fn !== "function") return () => {};
  stateListeners.add(fn);
  ensureSocket();
  return () => {
    stateListeners.delete(fn);
    maybeCloseSocket();
  };
}

/* -------------------------------------------------------------------------- */
/* 流式传输                                                                   */
/* -------------------------------------------------------------------------- */

function stopStream(streamId) {
  return request("POST", `/streams/${encodeURIComponent(streamId)}/stop`).catch(() => null);
}

/**
 * 发起一次流式操作：POST 返回 { streamId }，数据经多路复用 WS 推送。
 * 返回的 stop() 可同步调用：若 POST 尚未返回，会在拿到 streamId 后立即请求停止。
 */
function startStream(path, payload, handler) {
  ensureSocket();
  let stopped = false;
  let streamId = null;
  let attached = false;

  const promise = request("POST", path, payload).then((response) => {
    const id = response && (response.streamId || response.id);
    if (!id) {
      throw createError({ code: "STREAM_ERROR", message: "后端未返回 streamId" });
    }
    streamId = id;
    if (stopped) {
      pendingChunks.delete(id);
      pendingEnds.delete(id);
      void stopStream(id);
      maybeCloseSocket();
      return null;
    }
    attachStream(id, handler);
    attached = true;
    return id;
  });

  function stop() {
    if (stopped) return;
    stopped = true;
    if (!streamId) return;
    if (attached) {
      streamHandlers.delete(streamId);
      attached = false;
    }
    pendingChunks.delete(streamId);
    pendingEnds.delete(streamId);
    void stopStream(streamId);
    maybeCloseSocket();
  }

  return { promise, stop, isStopped: () => stopped };
}

function chunkText(data) {
  if (typeof data === "string") return data;
  if (!data || typeof data !== "object") return "";
  for (const key of ["chunk", "line", "message", "data", "text"]) {
    if (typeof data[key] === "string") return data[key];
  }
  return "";
}

function chunkLevel(data) {
  if (data && typeof data.level === "string" && data.level) return data.level;
  return data && data.stream === "stderr" ? "error" : "info";
}

function streamFailure(data) {
  if (!data || typeof data !== "object") return null;
  const info = data.error;
  const hasErrorInfo = info !== undefined
    && info !== null
    && !(typeof info === "string" && info.trim() === "")
    && (typeof info !== "object" || Object.keys(info).length > 0);
  const exitCode = data.exitCode === undefined || data.exitCode === null ? 0 : Number(data.exitCode);
  const failed = data.ok === false || hasErrorInfo || (Number.isFinite(exitCode) && exitCode !== 0);
  if (!failed) return null;

  const payload = info && typeof info === "object" ? info : {};
  const message = typeof info === "string" && info.trim()
    ? info
    : payload.message || data.message || "流式操作失败";
  return createError({
    code: payload.code || data.code || "STREAM_ERROR",
    message,
    details: payload.details ?? data.details,
    command: payload.command ?? data.command,
  });
}

const LOG_TIMESTAMP_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))\s?([\s\S]*)$/;

function splitLogLine(raw) {
  const text = String(raw === undefined || raw === null ? "" : raw);
  const matched = text.match(LOG_TIMESTAMP_RE);
  if (!matched) return { ts: null, message: text };
  return { ts: matched[1], message: matched[2] };
}

function inferLogLevel(stream, message) {
  const text = String(message || "");
  if (/\b(error|err|fatal|panic|critical|exception|failed|failure)\b/i.test(text)) return "error";
  if (/\b(warn|warning|deprecated)\b/i.test(text)) return "warn";
  if (/\b(debug|trace)\b/i.test(text)) return "debug";
  return stream === "stderr" ? "error" : "info";
}

function streamContainerLogs(id, onLine) {
  ensureSocket();
  const buffers = { stdout: "", stderr: "" };
  let seq = 0;
  let closed = false;

  const emit = (stream, raw) => {
    if (closed) return;
    const parsed = splitLogLine(raw);
    seq += 1;
    try {
      if (typeof onLine === "function") {
        onLine({
          seq,
          ts: parsed.ts,
          level: inferLogLevel(stream, parsed.message),
          stream,
          message: parsed.message,
          follow: true,
        });
      }
    } catch (error) {
      console.warn("[api] 日志行回调执行失败", error);
    }
  };

  const controller = startStream(
    "/streams/logs/start",
    { containerId: id, tail: 0, timestamps: true },
    {
      onChunk: (data) => {
        if (closed) return;
        const stream = data && data.stream === "stderr" ? "stderr" : "stdout";
        const text = chunkText(data);
        if (!text) return;
        buffers[stream] += text;
        let index = buffers[stream].indexOf("\n");
        while (index >= 0) {
          let line = buffers[stream].slice(0, index);
          buffers[stream] = buffers[stream].slice(index + 1);
          if (line.endsWith("\r")) line = line.slice(0, -1);
          emit(stream, line);
          index = buffers[stream].indexOf("\n");
        }
      },
      onEnd: () => {
        if (closed) return;
        for (const stream of ["stdout", "stderr"]) {
          const rest = buffers[stream];
          buffers[stream] = "";
          if (rest) emit(stream, rest);
        }
      },
    },
  );

  controller.promise.catch((error) => {
    if (!closed) console.warn("[api] 跟随日志失败", error);
  });

  return function stop() {
    if (closed) return;
    closed = true;
    controller.stop();
  };
}

function runComposeAction(name, action, onChunk, options = {}) {
  let cancelled = false;
  let buffer = "";
  let lastLevel = "info";
  let resolvePromise;
  let rejectPromise;
  const promise = new Promise((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });

  const emitLine = (rawLine) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line) return;
    try {
      if (typeof onChunk === "function") onChunk(line, lastLevel);
    } catch (error) {
      console.warn("[api] Compose 输出回调执行失败", error);
    }
  };

  // 后端可能按任意大小切分 stdout/stderr，这里按行重新组装，
  // 避免 streamConsole 出现跨多行的原始文本块。
  const consume = (text, level) => {
    lastLevel = level || "info";
    if (!text) return;
    buffer += text;
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      emitLine(line);
      index = buffer.indexOf("\n");
    }
  };

  const flush = () => {
    if (!buffer) return;
    const line = buffer;
    buffer = "";
    emitLine(line);
  };

  const controller = startStream(
    "/streams/compose/start",
    {
      name,
      action,
      removeVolumes: Boolean(options && options.removeVolumes),
    },
    {
      onChunk: (data) => {
        if (cancelled) return;
        consume(chunkText(data), chunkLevel(data));
      },
      onEnd: (data) => {
        if (cancelled) return;
        flush();
        const error = streamFailure(data);
        if (error) rejectPromise(error);
        else resolvePromise(data && data.result !== undefined ? data.result : data);
      },
    },
  );

  controller.promise.catch((error) => {
    if (!cancelled) rejectPromise(error);
  });

  return {
    promise,
    cancel() {
      if (cancelled) return;
      cancelled = true;
      controller.stop();
      rejectPromise(createError({ code: "CANCELLED", message: `已取消 Compose 操作 ${action}。` }));
    },
  };
}

function pullImage(reference, registry, onProgress) {
  let cancelled = false;
  let resolvePromise;
  let rejectPromise;
  const promise = new Promise((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });

  const controller = startStream(
    "/streams/images/pull",
    { reference, registry },
    {
      onChunk: (data) => {
        if (cancelled) return;
        try {
          if (typeof onProgress === "function") {
            onProgress({
              stage: (data && data.stage) || "拉取中",
              percent: Number.isFinite(Number(data && data.percent)) ? Number(data.percent) : 0,
              layers: data && Array.isArray(data.layers) ? data.layers : [],
              line: chunkText(data),
            });
          }
        } catch (error) {
          console.warn("[api] 拉取进度回调执行失败", error);
        }
      },
      onEnd: (data) => {
        if (cancelled) return;
        const error = streamFailure(data);
        if (error) {
          rejectPromise(error);
          return;
        }
        const result = data && data.result !== undefined && data.result !== null && typeof data.result === "object"
          ? data.result
          : (data || {});
        resolvePromise({
          ...result,
          reference: result.reference || reference,
          layers: Array.isArray(result.layers) ? result.layers : [],
        });
      },
    },
  );

  controller.promise.catch((error) => {
    if (!cancelled) rejectPromise(error);
  });

  return {
    promise,
    cancel() {
      if (cancelled) return;
      cancelled = true;
      controller.stop();
      rejectPromise(createError({ code: "CANCELLED", message: `已取消拉取 ${reference}。` }));
    },
  };
}

/* -------------------------------------------------------------------------- */
/* API 门面                                                                   */
/* -------------------------------------------------------------------------- */

const api = {
  /* 引擎 */
  getEngineContext: () => request("GET", "/engines/context"),
  listEngines: () => request("GET", "/engines"),
  switchEngine: (engineId) => request("POST", `/engines/${encodeURIComponent(engineId)}/switch`),
  detectEngines: () => request("POST", "/engines/detect"),
  testConnection: (config) => request("POST", "/engines/test", config || {}),
  testSudo: () => request("POST", "/engines/test-sudo"),

  /* 概览 */
  getOverview: (options = {}) => {
    const q = new URLSearchParams();
    if (options && options.refresh) q.set("refresh", "1");
    if (options && options.fast) q.set("fast", "1");
    const qs = q.toString();
    return request("GET", `/overview${qs ? `?${qs}` : ""}`);
  },
  getOverviewResources: () => request("GET", "/overview/resources"),
  getOverviewDisk: (options = {}) =>
    request("GET", options && options.refresh ? "/overview/disk?refresh=1" : "/overview/disk"),

  /* 容器 */
  listContainers: () => request("GET", "/containers"),
  getContainer: (id) => request("GET", `/containers/${encodeURIComponent(id)}`),
  createContainer: (payload) => request("POST", "/containers", payload || {}),
  containerAction: (id, action) => request("POST", `/containers/${encodeURIComponent(id)}/action`, { action }),
  batchContainerAction: (ids, action) => request("POST", "/containers/batch-action", { ids, action }),
  removeContainer: (id, options = {}) => {
    const q = new URLSearchParams();
    if (options.force) q.set("force", "true");
    if (options.removeVolumes) q.set("removeVolumes", "true");
    const qs = q.toString();
    return request("DELETE", `/containers/${encodeURIComponent(id)}${qs ? `?${qs}` : ""}`, options);
  },
  pruneContainers: () => request("POST", "/containers/prune"),
  getContainerStats: (id) => request("GET", `/containers/${encodeURIComponent(id)}/stats`),
  getContainerLogs: (id, options = {}) => {
    const q = new URLSearchParams();
    if (options.tail !== undefined) q.set("tail", String(options.tail));
    if (options.timestamps !== undefined) q.set("timestamps", options.timestamps ? "true" : "false");
    if (options.search) q.set("search", String(options.search));
    const qs = q.toString();
    return request("GET", `/containers/${encodeURIComponent(id)}/logs${qs ? `?${qs}` : ""}`);
  },
  execTerminalCommand: (id, shell, cmd, cwd) => request("POST", `/containers/${encodeURIComponent(id)}/exec`, { shell, cmd, cwd }),
  streamContainerLogs,

  /* Compose（Phase 2 保留） */
  listComposeProjects: () => request("GET", "/compose"),
  getComposeProject: (name) => request("GET", `/compose/${encodeURIComponent(name)}`),
  createComposeProject: (payload) => request("POST", "/compose", payload || {}),
  importComposeProject: (payload) => request("POST", "/compose/import", payload || {}),
  saveComposeFiles: (name, files) => request("PUT", `/compose/${encodeURIComponent(name)}/files`, files || {}),
  validateCompose: (name, files) => request("POST", `/compose/${encodeURIComponent(name || "_")}/validate`, files || {}),
  runComposeAction,

  /* 镜像 */
  listImages: () => request("GET", "/images"),
  pullImage,
  addImageTag: (id, newRepoTag) => request("POST", "/images/tag", { id, newRepoTag }),
  removeImageTag: (id, repoTag) => request("POST", "/images/untag", { id, repoTag }),
  removeImage: (id, options = {}) => request("POST", "/images/remove", { id, force: Boolean(options.force) }),
  pruneImages: (options = {}) => request("POST", "/images/prune", { allUnused: Boolean(options.allUnused) }),

  /* 网络 */
  listNetworks: () => request("GET", "/networks"),
  getNetwork: (id) => request("GET", `/networks/${encodeURIComponent(id)}`),
  createNetwork: (payload) => request("POST", "/networks", payload || {}),
  removeNetwork: (id) => request("DELETE", `/networks/${encodeURIComponent(id)}`),
  disconnectContainerFromNetwork: (networkId, containerId) =>
    request("POST", `/networks/${encodeURIComponent(networkId)}/disconnect`, { containerId }),

  /* 存储卷 */
  listVolumes: () => request("GET", "/volumes"),
  getVolume: (name) => request("GET", `/volumes/${encodeURIComponent(name)}`),
  createVolume: (payload) => request("POST", "/volumes", payload || {}),
  removeVolume: (name, options = {}) =>
    request("DELETE", `/volumes/${encodeURIComponent(name)}${options && options.force ? "?force=true" : ""}`, options),
  pruneVolumes: () => request("POST", "/volumes/prune"),

  /* Podman（Phase 3 保留） */
  listPods: () => request("GET", "/pods"),
  getPod: (id) => request("GET", `/pods/${encodeURIComponent(id)}`),
  createPod: (payload) => request("POST", "/pods", payload || {}),
  podAction: (id, action) => request("POST", `/pods/${encodeURIComponent(id)}/action`, { action }),
  removePod: (id, options = {}) =>
    request("DELETE", `/pods/${encodeURIComponent(id)}${options && options.force ? "?force=true" : ""}`, options),
  listQuadlets: () => request("GET", "/quadlets"),
  saveQuadlet: (filename, content) => request("PUT", `/quadlets/${encodeURIComponent(filename)}`, { content }),
  reloadQuadlets: () => request("POST", "/quadlets/reload"),
  quadletAction: (filename, action) => request("POST", `/quadlets/${encodeURIComponent(filename)}/action`, { action }),
  removeQuadlet: (filename) => request("DELETE", `/quadlets/${encodeURIComponent(filename)}`),

  /* 设置与镜像仓库 */
  getSettings: () => request("GET", "/settings"),
  saveSettings: (patch) => request("POST", "/settings", patch || {}),
  addRegistry: (entry) => request("POST", "/registries", entry || {}),
  removeRegistry: (id) => request("DELETE", `/registries/${encodeURIComponent(id)}`),
  testRegistry: (id) => request("POST", `/registries/${encodeURIComponent(id)}/test`),
};

export default api;
