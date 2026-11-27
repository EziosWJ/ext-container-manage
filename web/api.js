/**
 * web/api.js — UI 与容器后端之间的唯一边界层
 *
 * ┌──────────────────────────────────────────────────────────────────────┐
 * │ 当前实现：全部转发至 ./mock-api.js（有状态内存引擎），用于纯前端开发   │
 * │ 与演示。                                                              │
 * │                                                                      │
 * │ 未来替换为 Lua 后端（Extension Host host.process / host.fs）：         │
 * │  1. 保留本文件导出的 `api` / `SCENARIOS` / `subscribeState` 形状，     │
 * │     views/* 无需任何改动。                                            │
 * │  2. 把每个方法改为 HTTP / WebSocket 传输：                             │
 * │     - listContainers()        -> GET  /ext/.../containers             │
 * │       （Lua 侧 host.process.exec("docker", ["ps","-a","--format","json"])）│
 * │     - streamContainerLogs()   -> WS   /ext/.../containers/:id/logs    │
 * │       （Lua 侧 host.process.spawn + onStdout 分块推送）                │
 * │     - runComposeAction()      -> WS   /ext/.../compose/:name/:action  │
 * │       （Lua 侧 host.process.spawn，逐行 chunk 即 onChunk）            │
 * │     - pullImage()             -> WS   /ext/.../images/pull            │
 * │       （解析 docker pull stderr 进度行）                              │
 * │     - execTerminalCommand()   -> POST /ext/.../containers/:id/exec    │
 * │       （host.process.exec，cwd 由前端会话维护）                        │
 * │  3. subscribeState(fn) 对应 host.app.on("subscribers") / 引擎状态事件；│
 * │     场景切换在真实后端中由引擎连接池状态驱动。                          │
 * │  4. 错误对象保持 { code, message, details, command } 结构不变。        │
 * └──────────────────────────────────────────────────────────────────────┘
 *
 * 契约（contract.md §4）：默认导出 api，具名导出 SCENARIOS、subscribeState。
 */

import mockApi, {
  SCENARIOS as MOCK_SCENARIOS,
  subscribeState as mockSubscribeState,
} from './mock-api.js';

/** 场景清单：[{ id, label, short, description, primaryEngine }] */
export const SCENARIOS = MOCK_SCENARIOS;

/** 订阅场景 / 活动引擎变化；返回取消订阅函数 */
export const subscribeState = mockSubscribeState;

/**
 * 显式转发层：每个方法一一对应 contract.md §4 的 API 清单。
 * 保留显式列表（而不是直接 re-export 默认对象）是为了让未来切换到
 * Lua 传输层时，每个方法的 URL / 流式协议可以在同一处集中替换。
 */
const api = {
  // 状态与场景
  getScenario: () => mockApi.getScenario(),
  setScenario: (scenarioId) => mockApi.setScenario(scenarioId),
  getEngineContext: () => mockApi.getEngineContext(),
  listEngines: () => mockApi.listEngines(),
  switchEngine: (engineId) => mockApi.switchEngine(engineId),
  detectEngines: () => mockApi.detectEngines(),
  testConnection: (config) => mockApi.testConnection(config),
  resetMockData: () => mockApi.resetMockData(),

  // 概览
  getOverview: () => mockApi.getOverview(),

  // 容器
  listContainers: () => mockApi.listContainers(),
  getContainer: (id) => mockApi.getContainer(id),
  createContainer: (payload) => mockApi.createContainer(payload),
  containerAction: (id, action) => mockApi.containerAction(id, action),
  batchContainerAction: (ids, action) => mockApi.batchContainerAction(ids, action),
  removeContainer: (id, options) => mockApi.removeContainer(id, options),
  pruneContainers: () => mockApi.pruneContainers(),
  getContainerStats: (id) => mockApi.getContainerStats(id),
  getContainerLogs: (id, options) => mockApi.getContainerLogs(id, options),
  streamContainerLogs: (id, onLine) => mockApi.streamContainerLogs(id, onLine),
  execTerminalCommand: (id, shell, cmd) => mockApi.execTerminalCommand(id, shell, cmd),

  // Compose
  listComposeProjects: () => mockApi.listComposeProjects(),
  getComposeProject: (name) => mockApi.getComposeProject(name),
  createComposeProject: (payload) => mockApi.createComposeProject(payload),
  importComposeProject: (payload) => mockApi.importComposeProject(payload),
  saveComposeFiles: (name, files) => mockApi.saveComposeFiles(name, files),
  validateCompose: (name, files) => mockApi.validateCompose(name, files),
  runComposeAction: (name, action, onChunk) => mockApi.runComposeAction(name, action, onChunk),

  // 镜像
  listImages: () => mockApi.listImages(),
  pullImage: (reference, registry, onProgress) => mockApi.pullImage(reference, registry, onProgress),
  addImageTag: (id, newRepoTag) => mockApi.addImageTag(id, newRepoTag),
  removeImageTag: (id, repoTag) => mockApi.removeImageTag(id, repoTag),
  removeImage: (id, options) => mockApi.removeImage(id, options),
  pruneImages: (options) => mockApi.pruneImages(options),

  // 网络
  listNetworks: () => mockApi.listNetworks(),
  getNetwork: (id) => mockApi.getNetwork(id),
  createNetwork: (payload) => mockApi.createNetwork(payload),
  removeNetwork: (id) => mockApi.removeNetwork(id),
  disconnectContainerFromNetwork: (networkId, containerId) =>
    mockApi.disconnectContainerFromNetwork(networkId, containerId),

  // 存储卷
  listVolumes: () => mockApi.listVolumes(),
  getVolume: (name) => mockApi.getVolume(name),
  createVolume: (payload) => mockApi.createVolume(payload),
  removeVolume: (name, options) => mockApi.removeVolume(name, options),
  pruneVolumes: () => mockApi.pruneVolumes(),

  // Podman 专属
  listPods: () => mockApi.listPods(),
  getPod: (id) => mockApi.getPod(id),
  createPod: (payload) => mockApi.createPod(payload),
  podAction: (id, action) => mockApi.podAction(id, action),
  removePod: (id, options) => mockApi.removePod(id, options),
  listQuadlets: () => mockApi.listQuadlets(),
  saveQuadlet: (filename, content) => mockApi.saveQuadlet(filename, content),
  reloadQuadlets: () => mockApi.reloadQuadlets(),

  // 设置
  getSettings: () => mockApi.getSettings(),
  saveSettings: (patch) => mockApi.saveSettings(patch),
  addRegistry: (entry) => mockApi.addRegistry(entry),
  removeRegistry: (id) => mockApi.removeRegistry(id),
  testRegistry: (id) => mockApi.testRegistry(id),
};

export default api;
