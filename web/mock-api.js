/**
 * web/mock-api.js — ext-container-manage 有状态内存级容器引擎
 *
 * 目标：
 *  1. 为 UI 提供与真实 Docker / Podman CLI 高度接近的数据形状与行为（含失败诊断）。
 *  2. 未来替换为 Lua 后端时，只需在 web/api.js 内把方法转发到 HTTP/WebSocket
 *     传输层；本文件的所有返回结构即为该传输层的载荷契约（JSON 可序列化）。
 *
 * 设计要点：
 *  - 数据集按引擎隔离（docker / podman-rootless），切换引擎保留各自状态。
 *  - 场景（SCENARIOS）决定引擎可见性、在线状态与数据集内容；故障场景下
 *    业务方法抛错（code/message/command/details），但诊断类方法照常可用。
 *  - 所有写操作真实修改内存状态，并带 80–220ms 异步延迟模拟 CLI 往返。
 *  - 流式能力（日志跟随 / compose 输出 / 镜像拉取）均返回可取消句柄。
 *
 * 与 Lua 后端的对应关系（供 web/api.js 替换时参考）：
 *  - listContainers  -> host.process.exec("docker", ["ps", "-a", "--format", "json"])
 *  - streamContainerLogs -> host.process.spawn("docker", ["logs", "-f", id], { onStdout })
 *  - runComposeAction -> host.process.spawn("docker", ["compose", "-f", file, action], ...)
 *  - pullImage -> host.process.spawn("docker", ["pull", ref], { onStdout }) + 进度解析
 */

import {
  statusLabel,
  fmtRelative,
  fmtUptime,
  shortId,
  isSensitiveEnvKey,
  validateComposeYaml,
  byteLength,
} from './format.js';

const KB = 1024;
const MB = 1024 * KB;
const GB = 1024 * MB;
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// ---------------------------------------------------------------------------
// 场景
// ---------------------------------------------------------------------------

export const SCENARIOS = [
    { id: 'docker', label: 'Docker Engine 27.3.1（Rootful）', short: 'Docker', description: '正常引擎：10 个容器、3 个 Compose 栈、悬空镜像与未使用卷', primaryEngine: 'docker' },
    { id: 'podman', label: 'Podman 5.2.5（Rootless）', short: 'Podman', description: 'Rootless 引擎：Pods、Quadlet 单元与 Compose 栈', primaryEngine: 'podman-rootless' },
    { id: 'dual', label: '双引擎在线', short: 'Docker + Podman', description: '两个引擎均在线，可在导航栏即时切换', primaryEngine: 'docker' },
    { id: 'empty', label: '空数据引擎', short: '空数据', description: '引擎正常，但零容器 / 零 Compose / 零自定义网络与卷', primaryEngine: 'docker' },
    { id: 'stopped', label: '守护进程未启动', short: '已停止', description: '已安装但 Socket 服务未运行（ENGINE_STOPPED）', primaryEngine: 'docker' },
    { id: 'not_installed', label: '未安装', short: '未安装', description: '系统未检测到 docker / podman 可执行文件（ENGINE_NOT_INSTALLED）', primaryEngine: 'docker' },
    { id: 'permission_denied', label: 'Socket 权限不足', short: '权限', description: '当前用户不在 docker 组（PERMISSION_DENIED）', primaryEngine: 'docker' },
    { id: 'error', label: '请求异常', short: '异常', description: 'CLI / Daemon 超时或返回损坏响应（NETWORK_ERROR）', primaryEngine: 'docker' },
];

export const SCENARIO_IDS = SCENARIOS.map((item) => item.id);

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

/** 写操作统一延迟 80–220ms，模拟 CLI 往返但不卡顿 */
function waitWrite() {
  return sleep(randInt(80, 220));
}

/** 读操作稍快一些 */
function waitRead() {
  return sleep(randInt(40, 110));
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

/** 0 是合法的时间偏移，不能落进 || 默认值 */
function ageDays(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a += 0x6d2b79f5;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function rngFor(seed) {
  return mulberry32(hashString(String(seed)));
}

function hexId(seed, len = 64) {
  const rnd = rngFor(seed);
  let out = '';
  while (out.length < len) {
    out += Math.floor(rnd() * 0xffffffff).toString(16).padStart(8, '0');
  }
  return out.slice(0, len);
}

function macFor(seed) {
  const rnd = rngFor(`mac:${seed}`);
  const bytes = [0x02, 0x42];
  for (let i = 0; i < 4; i += 1) bytes.push(Math.floor(rnd() * 256));
  return bytes.map((b) => b.toString(16).padStart(2, '0')).join(':');
}

function pm(publicPort, privatePort, type = 'tcp', ip = '0.0.0.0') {
  return { ip, publicPort, privatePort, type };
}

function mb(value) {
  return Math.round(value * MB);
}

function apiError(code, message, extra = {}) {
  const err = new Error(message);
  err.name = 'ContainerEngineError';
  err.code = code;
  if (extra.details !== undefined) err.details = extra.details;
  if (extra.command !== undefined) err.command = extra.command;
  return err;
}

function safeCall(fn, ...args) {
  if (typeof fn !== 'function') return;
  try {
    fn(...args);
  } catch (err) {
    // 订阅者异常不能影响引擎状态机
    console.warn('[mock-api] 回调异常：', err);
  }
}

// ---------------------------------------------------------------------------
// 引擎定义
// ---------------------------------------------------------------------------

const CAP_DOCKER = {
  compose: true,
  pods: false,
  quadlet: false,
  stats: true,
  terminal: true,
  prune: true,
  buildCache: true,
};

const CAP_PODMAN = {
  compose: true,
  pods: true,
  quadlet: true,
  stats: true,
  terminal: true,
  prune: true,
  buildCache: false,
};

function createDockerEngine() {
  return {
    id: 'docker',
    kind: 'docker',
    name: 'Docker Engine',
    vendor: 'Docker Inc.',
    version: '27.3.1',
    apiVersion: '1.46',
    cliVersion: '27.3.1',
    composeVersion: 'v2.29.7',
    socket: 'unix:///var/run/docker.sock',
    endpoint: 'unix:///var/run/docker.sock',
    installed: true,
    status: 'online',
    reachable: true,
    rootless: false,
    mode: 'rootful',
    os: 'linux',
    arch: 'amd64',
    platform: 'linux/amd64',
    kernel: '6.8.0-45-generic',
    runtime: 'runc',
    cgroup: 'systemd',
    storageDriver: 'overlay2',
    capabilities: { ...CAP_DOCKER },
    message: '',
  };
}

function createPodmanEngine() {
  return {
    id: 'podman-rootless',
    kind: 'podman',
    name: 'Podman',
    vendor: 'Red Hat',
    version: '5.2.5',
    apiVersion: '5.2',
    cliVersion: '5.2.5',
    composeVersion: '5.2.0',
    socket: 'unix:///run/user/1000/podman/podman.sock',
    endpoint: 'unix:///run/user/1000/podman/podman.sock',
    installed: true,
    status: 'online',
    reachable: true,
    rootless: true,
    mode: 'rootless',
    os: 'linux',
    arch: 'arm64',
    platform: 'linux/arm64/v8',
    kernel: '6.6.31+rpt-rpi-v8',
    runtime: 'crun',
    cgroup: 'systemd',
    storageDriver: 'overlay (fuse-overlayfs)',
    capabilities: { ...CAP_PODMAN },
    message: '',
  };
}

const FAILURE_MESSAGES = {
  stopped: {
    docker: {
      code: 'ENGINE_STOPPED',
      message: '无法连接 Docker 守护进程：/var/run/docker.sock 不存在（连接被拒绝）。',
      details: 'docker info 输出：Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?',
      command: 'sudo systemctl enable --now docker',
    },
    podman: {
      code: 'ENGINE_STOPPED',
      message: 'Podman 用户级 Socket 未启动（/run/user/1000/podman/podman.sock 不存在）。',
      details: 'podman info 输出：Cannot connect to Podman. Please verify your connection to the Linux socket.',
      command: 'systemctl --user enable --now podman.socket',
    },
  },
  permission_denied: {
    docker: {
      code: 'PERMISSION_DENIED',
      message: '当前用户无权访问 Docker Socket（不在 docker 用户组）。',
      details: 'Got permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock: connect: permission denied',
      command: 'sudo usermod -aG docker $USER && newgrp docker',
    },
    podman: {
      code: 'PERMISSION_DENIED',
      message: '当前用户无权访问 Podman 用户 Socket。',
      details: 'dial unix /run/user/1000/podman/podman.sock: connect: permission denied',
      command: 'loginctl enable-linger $USER',
    },
  },
  error: {
    docker: {
      code: 'NETWORK_ERROR',
      message: '与 Docker 守护进程通信失败：请求超时后返回损坏的响应。',
      details: 'docker ps --format json 失败：unexpected EOF while reading response body (deadline exceeded after 30s)',
      command: 'sudo systemctl restart docker && docker version',
    },
    podman: {
      code: 'NETWORK_ERROR',
      message: '与 Podman 服务通信失败：响应被截断。',
      details: 'podman ps --format json 失败：context deadline exceeded',
      command: 'systemctl --user restart podman.socket',
    },
  },
  not_installed: {
    docker: {
      code: 'ENGINE_NOT_INSTALLED',
      message: '未检测到 Docker CLI（which docker 返回空）。',
      details: '已检查 PATH：/usr/local/bin, /usr/bin, /snap/bin — 均未找到 docker / dockerd。',
      command: 'curl -fsSL https://get.docker.com | sh',
    },
    podman: {
      code: 'ENGINE_NOT_INSTALLED',
      message: '未检测到 Podman CLI（which podman 返回空）。',
      details: '已检查 PATH：/usr/local/bin, /usr/bin — 均未找到 podman。',
      command: 'sudo apt-get install -y podman',
    },
  },
};

function failureForEngine(engine) {
  if (!engine || engine.status === 'online') return null;
  const byKind = FAILURE_MESSAGES[engine.status] || FAILURE_MESSAGES.error;
  const spec = byKind[engine.kind] || byKind.docker;
  return {
    code: spec.code,
    message: spec.message,
    details: spec.details,
    command: spec.command,
    engineId: engine.id,
  };
}

const SCENARIO_ENGINE_IDS = {
  docker: ['docker'],
  empty: ['docker'],
  dual: ['docker', 'podman-rootless'],
  podman: ['podman-rootless'],
  stopped: ['docker'],
  not_installed: ['docker', 'podman-rootless'],
  permission_denied: ['docker'],
  error: ['docker'],
};

function buildEngineSet(scenarioId) {
  const docker = createDockerEngine();
  const podman = createPodmanEngine();
  const ids = SCENARIO_ENGINE_IDS[scenarioId] || ['docker'];
  const list = ids.map((id) => (id === 'docker' ? docker : podman));

  if (scenarioId === 'not_installed') {
    for (const engine of list) {
      engine.installed = false;
      engine.status = 'not_installed';
      engine.reachable = false;
      engine.socket = null;
      engine.endpoint = null;
      engine.message = '未检测到可执行文件';
    }
    return list;
  }

  if (scenarioId === 'stopped' || scenarioId === 'permission_denied' || scenarioId === 'error') {
    for (const engine of list) {
      engine.status = scenarioId;
      engine.reachable = false;
      engine.message = (FAILURE_MESSAGES[scenarioId][engine.kind] || FAILURE_MESSAGES[scenarioId].docker).message;
    }
  }
  return list;
}

// ---------------------------------------------------------------------------
// 内置 Compose / Quadlet 文件内容
// ---------------------------------------------------------------------------

const YAML_EDGE_PROXY = [
  'name: edge-proxy',
  '',
  'services:',
  '  caddy:',
  '    image: caddy:2.8-alpine',
  '    container_name: caddy-edge',
  '    restart: unless-stopped',
  '    ports:',
  '      - "80:80"',
  '      - "443:443"',
  '      - "443:443/udp"',
  '    volumes:',
  '      - ./Caddyfile:/etc/caddy/Caddyfile:ro',
  '      - caddy-data:/data',
  '    environment:',
  '      ACME_EMAIL: ${ACME_EMAIL:-admin@example.com}',
  '    networks:',
  '      - edge-net',
  '',
  'volumes:',
  '  caddy-data:',
  '',
  'networks:',
  '  edge-net:',
  '    name: edge-net',
].join('\n');

const ENV_EDGE_PROXY = [
  '# edge-proxy —— 边缘反向代理栈',
  'ACME_EMAIL=ops@example.com',
].join('\n');

const YAML_DEV_DATA = [
  'name: dev-data',
  '',
  'services:',
  '  postgres:',
  '    image: postgres:16.4-alpine',
  '    container_name: postgres-main',
  '    restart: unless-stopped',
  '    environment:',
  '      POSTGRES_USER: godesk',
  '      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?POSTGRES_PASSWORD 必须在 .env 中设置}',
  '      POSTGRES_DB: godesk',
  '    ports:',
  '      - "127.0.0.1:5432:5432"',
  '    volumes:',
  '      - pgdata:/var/lib/postgresql/data',
  '    healthcheck:',
  '      test: ["CMD-SHELL", "pg_isready -U godesk"]',
  '      interval: 10s',
  '      timeout: 5s',
  '      retries: 5',
  '    networks:',
  '      - lab-net',
  '',
  '  redis:',
  '    image: redis:7.4-alpine',
  '    container_name: redis-cache',
  '    restart: unless-stopped',
  '    command: ["redis-server", "--save", "3600", "1", "--maxmemory", "256mb"]',
  '    ports:',
  '      - "127.0.0.1:6379:6379"',
  '    networks:',
  '      - lab-net',
].join('\n');

const ENV_DEV_DATA = [
  '# dev-data —— 本地开发数据栈',
  'POSTGRES_PASSWORD=dev_pg_5f3a9c',
].join('\n');

const YAML_HOME_LAB = [
  'name: home-lab',
  '',
  'services:',
  '  gitea:',
  '    image: gitea/gitea:1.22.3-rootless',
  '    container_name: gitea',
  '    restart: unless-stopped',
  '    ports:',
  '      - "3000:3000"',
  '      - "2222:22"',
  '    volumes:',
  '      - gitea-data:/var/lib/gitea',
  '      - /srv/gitea/config:/etc/gitea:ro',
  '    environment:',
  '      GITEA__database__PASSWD: ${GITEA_DB_PASS}',
  '      GITEA__server__ROOT_URL: https://git.example.com',
  '    networks:',
  '      - lab-net',
  '',
  '  immich-server:',
  '    image: ghcr.io/immich-app/immich-server:v1.118.2',
  '    container_name: immich-server',
  '    restart: unless-stopped',
  '    ports:',
  '      - "2283:2283"',
  '    volumes:',
  '      - /mnt/photos:/usr/src/app/upload',
  '    environment:',
  '      DB_PASSWORD: ${IMMICH_DB_PASS:-immich_dev}',
  '      IMMICH_MACHINE_LEARNING_URL: http://immich-ml:3003',
  '    depends_on:',
  '      - immich-ml',
  '    networks:',
  '      - lab-net',
  '',
  '  immich-ml:',
  '    image: ghcr.io/immich-app/immich-machine-learning:v1.118.2',
  '    container_name: immich-ml',
  '    restart: unless-stopped',
  '    volumes:',
  '      - /srv/immich/cache:/cache',
  '    networks:',
  '      - lab-net',
  '',
  '  homeassistant:',
  '    image: ghcr.io/home-assistant/home-assistant:2024.11.2',
  '    container_name: homeassistant',
  '    restart: unless-stopped',
  '    network_mode: host',
  '    volumes:',
  '      - ha-config:/config',
  '      - /dev/zigbee:/dev/zigbee',
  '    environment:',
  '      TZ: Asia/Shanghai',
  '',
  '  backup:',
  '    image: alpine:3.20',
  '    container_name: backup-runner',
  '    restart: "no"',
  '    volumes:',
  '      - /srv/backups:/backups',
  '    command: ["sh", "-c", "restic backup /backups && restic forget --keep-daily 7"]',
  '    networks:',
  '      - lab-net',
].join('\n');

const ENV_HOME_LAB = [
  '# home-lab —— 家庭服务器',
  'GITEA_DB_PASS=git_lab_9c21',
  'IMMICH_DB_PASS=',
].join('\n');

const YAML_PODMAN_GITEA = [
  'name: gitea-stack',
  '',
  'services:',
  '  gitea:',
  '    image: docker.io/gitea/gitea:1.22.3-rootless',
  '    container_name: gitea',
  '    restart: unless-stopped',
  '    ports:',
  '      - "3300:3000"',
  '      - "2222:2222"',
  '    volumes:',
  '      - gitea-data:/var/lib/gitea',
  '    environment:',
  '      GITEA__database__PASSWD: ${GITEA_DB_PASS:-git_local}',
  '    networks:',
  '      - gitea-net',
  '',
  '  redis:',
  '    image: docker.io/library/redis:7.4-alpine',
  '    container_name: redis-cache',
  '    ports:',
  '      - "127.0.0.1:6380:6379"',
  '    networks:',
  '      - gitea-net',
].join('\n');

const ENV_PODMAN_GITEA = ['# gitea-stack（rootless）', 'GITEA_DB_PASS=git_local_7ad2'].join('\n');

const YAML_PODMAN_METRICS = [
  'name: lab-metrics',
  '',
  'services:',
  '  uptime-kuma:',
  '    image: docker.io/library/uptime-kuma:1.23.15',
  '    container_name: uptime-kuma',
  '    restart: unless-stopped',
  '    ports:',
  '      - "3001:3001"',
  '    volumes:',
  '      - kuma-data:/app/data',
  '    networks:',
  '      - mon-net',
  '',
  '  watchtower:',
  '    image: docker.io/library/watchtower:1.7.0',
  '    container_name: watchtower',
  '    restart: unless-stopped',
  '    volumes:',
  '      - /run/user/1000/podman/podman.sock:/var/run/docker.sock',
  '    environment:',
  '      WATCHTOWER_POLL_INTERVAL: 3600',
  '      WATCHTOWER_CLEANUP: "true"',
  '    networks:',
  '      - mon-net',
].join('\n');

const ENV_PODMAN_METRICS = ['# lab-metrics —— 旧监控栈（已 down）', 'TZ=Asia/Shanghai'].join('\n');

const QUADLET_CADDY = [
  '[Unit]',
  'Description=Caddy edge proxy (rootless)',
  'After=network-online.target',
  '',
  '[Container]',
  'ContainerName=caddy',
  'Image=docker.io/library/caddy:2.8-alpine',
  'PublishPort=80:80',
  'PublishPort=443:443',
  'Volume=caddy-data:/data',
  'Volume=%h/homelab/Caddyfile:/etc/caddy/Caddyfile:ro',
  'Network=homelab.network',
  'AutoUpdate=registry',
  '',
  '[Service]',
  'Restart=always',
  'TimeoutStartSec=120',
  '',
  '[Install]',
  'WantedBy=default.target',
].join('\n');

const QUADLET_POSTGRES = [
  '[Unit]',
  'Description=PostgreSQL 16 (rootless Quadlet)',
  'After=pgdata-volume.service',
  '',
  '[Container]',
  'ContainerName=postgres',
  'Image=docker.io/library/postgres:16-alpine',
  'PublishPort=127.0.0.1:55432:5432',
  'Volume=pgdata.volume:/var/lib/postgresql/data',
  'Environment=POSTGRES_USER=postgres',
  'Environment=POSTGRES_PASSWORD=pg_quadlet_2f91',
  'Network=homelab.network',
  '',
  '[Service]',
  'Restart=on-failure',
  '',
  '[Install]',
  'WantedBy=default.target',
].join('\n');

const QUADLET_HOMELAB_NET = [
  '[Unit]',
  'Description=Homelab shared bridge network',
  '',
  '[Network]',
  'NetworkName=homelab',
  'Driver=bridge',
  'Subnet=10.89.10.0/24',
  'Gateway=10.89.10.1',
  '',
  '[Install]',
  'WantedBy=default.target',
].join('\n');

const QUADLET_PGDATA_VOL = [
  '[Unit]',
  'Description=PostgreSQL data volume',
  '',
  '[Volume]',
  'VolumeName=pgdata',
  'Driver=local',
  'Label=com.example.purpose=database',
  '',
  '[Install]',
  'WantedBy=default.target',
].join('\n');

// ---------------------------------------------------------------------------
// 数据集构造
// ---------------------------------------------------------------------------

function emptyDataset(engine, options = {}) {
  return {
    engineId: engine.id,
    engine: clone(engine),
    containers: [],
    images: [],
    networks: [],
    volumes: [],
    projects: [],
    pods: [],
    quadlets: [],
    cpuCores: options.cpuCores || 8,
    memTotalBytes: options.memTotalBytes || mb(15.6 * 1024),
    buildCache: options.buildCache || { sizeBytes: 0, count: 0 },
    history: [],
    counters: { ip: 2 },
  };
}

function datasetClock() {
  return Date.now();
}

function seedHistory(dataset, baseCpu, baseMemPercent) {
  const now = datasetClock();
  const rnd = rngFor(`${dataset.engineId}:history`);
  const points = [];
  for (let i = 0; i < 60; i += 1) {
    points.push({
      ts: now - (59 - i) * 15000,
      cpu: Math.max(0.2, round1(baseCpu + Math.sin(i / 6) * 1.8 + rnd() * 1.6)),
      mem: Math.max(0.5, round1(baseMemPercent + Math.sin(i / 9) * 1.4 + rnd() * 1.2)),
    });
  }
  dataset.history = points;
}

function addImage(dataset, spec) {
  const primaryTag = spec.tags && spec.tags[0] ? spec.tags[0] : '';
  const image = {
    id: `sha256:${hexId(`${dataset.engineId}:image:${primaryTag || spec.seed || spec.sizeMB}`, 64)}`,
    repoTags: spec.tags ? spec.tags.slice() : [],
    repoDigests: primaryTag
      ? [`${primaryTag.split(':')[0]}@sha256:${hexId(`${dataset.engineId}:digest:${primaryTag}`, 64)}`]
      : [],
    sizeBytes: mb(spec.sizeMB),
    virtualSizeBytes: mb(spec.sizeMB + 12),
    createdMs: datasetClock() - (ageDays(spec.createdDaysAgo, 20)) * DAY,
    created: iso(datasetClock() - (ageDays(spec.createdDaysAgo, 20)) * DAY),
    architecture: spec.architecture || dataset.engine.arch,
    os: 'linux',
    layers: spec.layers || randInt(6, 14),
  };
  dataset.images.push(image);
  return image;
}

function addNetwork(dataset, spec) {
  const network = {
    id: hexId(`${dataset.engineId}:network:${spec.name}`, 64),
    name: spec.name,
    driver: spec.driver || 'bridge',
    scope: spec.scope || (spec.builtin ? 'local' : 'local'),
    builtin: Boolean(spec.builtin),
    internal: Boolean(spec.internal),
    subnet: spec.subnet || null,
    gateway: spec.gateway || null,
    ipRange: spec.ipRange || null,
    createdMs: datasetClock() - (ageDays(spec.createdDaysAgo, 12)) * DAY,
    created: iso(datasetClock() - (ageDays(spec.createdDaysAgo, 12)) * DAY),
    labels: spec.labels || {},
    options: spec.options || {},
  };
  dataset.networks.push(network);
  return network;
}

function addVolume(dataset, spec) {
  const volume = {
    name: spec.name,
    driver: spec.driver || 'local',
    mountpoint: `/var/lib/docker/volumes/${spec.name}/_data`,
    scope: 'local',
    createdMs: datasetClock() - (ageDays(spec.createdDaysAgo, 20)) * DAY,
    created: iso(datasetClock() - (ageDays(spec.createdDaysAgo, 20)) * DAY),
    labels: spec.labels || {},
    sizeBytes: mb(spec.sizeMB || 4),
    options: {},
  };
  dataset.volumes.push(volume);
  return volume;
}

function addProject(dataset, spec) {
  const project = {
    name: spec.name,
    yaml: spec.yaml,
    env: spec.env || '',
    workingDir: spec.workingDir || '/srv/compose/' + spec.name,
    configFiles: ['compose.yaml'],
    envFile: '.env',
    createdMs: datasetClock() - (ageDays(spec.createdDaysAgo, 20)) * DAY,
    created: iso(datasetClock() - (ageDays(spec.createdDaysAgo, 20)) * DAY),
    updatedMs: datasetClock() - (ageDays(spec.updatedDaysAgo, 1)) * DAY,
    updated: iso(datasetClock() - (ageDays(spec.updatedDaysAgo, 1)) * DAY),
    lastAction: spec.lastAction || 'up',
    serviceDefs: parseComposeServiceDefs(spec.yaml),
  };
  dataset.projects.push(project);
  return project;
}

function addContainer(dataset, spec) {
  const id = spec.id || hexId(`${dataset.engineId}:container:${spec.name}`, 64);
  const now = datasetClock();
  const createdMs = now - (ageDays(spec.createdDaysAgo, 20)) * DAY;
  const startedAtMs = spec.state === 'running' || spec.state === 'paused'
    ? now - (ageDays(spec.startedHoursAgo, 1)) * HOUR
    : null;
  const state = spec.state || 'running';
  const covers = spec.env || [];
  const env = (Array.isArray(covers) ? covers : Object.entries(covers)).map(([key, value]) => ({
    key,
    value: String(value),
    sensitive: isSensitiveEnvKey(key),
  }));

  const container = {
    id,
    name: spec.name,
    image: spec.image,
    imageId: spec.imageId || null,
    command: spec.command || '/bin/sh',
    entrypoint: spec.entrypoint || '',
    role: spec.role || 'generic',
    state,
    health: spec.health || null,
    createdMs,
    created: iso(createdMs),
    startedAtMs,
    exitCode: spec.exitCode === undefined ? (state === 'exited' ? 0 : null) : spec.exitCode,
    restartPolicy: spec.restartPolicy || 'unless-stopped',
    ports: spec.ports || [],
    networks: spec.networks || [],
    mounts: spec.mounts || [],
    compose: spec.compose || null,
    pod: spec.pod || null,
    quadlet: spec.quadlet || null,
    env,
    labels: Object.assign(
      {
        'com.docker.compose.project.working_dir': spec.compose ? (spec.compose.workingDir || '') : undefined,
      },
      spec.labels || {},
    ),
    cpuBase: spec.cpuPercent !== undefined ? spec.cpuPercent : (state === 'running' ? randInt(5, 90) / 10 : 0),
    cpuPercent: spec.cpuPercent !== undefined ? spec.cpuPercent : (state === 'running' ? randInt(5, 90) / 10 : 0),
    memLimitBytes: spec.memLimitBytes || dataset.memTotalBytes,
    memUsedBytes: spec.memUsedBytes !== undefined ? spec.memUsedBytes : (state === 'running' ? mb(randInt(30, 260)) : 0),
    netRxBytes: state === 'running' ? mb(randInt(40, 4200)) : 0,
    netTxBytes: state === 'running' ? mb(randInt(20, 1800)) : 0,
    blockReadBytes: state === 'running' ? mb(randInt(10, 2400)) : 0,
    blockWriteBytes: state === 'running' ? mb(randInt(4, 900)) : 0,
    pids: state === 'running' ? randInt(4, 42) : 0,
    sizeBytes: mb(spec.sizeMB || randInt(6, 160)),
    user: spec.user || 'root',
    cwd: spec.cwd || '/',
    logsCursor: 0,
  };

  // 清理 undefined 的 label 值，避免 JSON 序列化残留
  for (const key of Object.keys(container.labels)) {
    if (container.labels[key] === undefined) delete container.labels[key];
  }
  if (spec.compose) {
    container.labels['com.docker.compose.project'] = spec.compose.project;
    container.labels['com.docker.compose.service'] = spec.compose.service;
    container.labels['com.docker.compose.container-number'] = '1';
  }
  if (spec.quadlet) {
    container.labels['podman.quadlet'] = spec.quadlet;
    container.labels['PODMAN_SYSTEMD_UNIT'] = quadletServiceName(spec.quadlet);
  }

  dataset.containers.push(container);
  return container;
}

function addPod(dataset, spec) {
  const pod = {
    id: hexId(`${dataset.engineId}:pod:${spec.name}`, 64),
    name: spec.name,
    state: spec.state || 'running',
    createdMs: datasetClock() - (ageDays(spec.createdDaysAgo, 5)) * DAY,
    created: iso(datasetClock() - (ageDays(spec.createdDaysAgo, 5)) * DAY),
    ports: spec.ports || [],
    network: spec.network || 'podman',
    infraName: `${spec.name}-infra`,
    infraId: spec.infraId || null,
    labels: spec.labels || {},
  };
  dataset.pods.push(pod);
  return pod;
}

function addQuadlet(dataset, spec) {
  const unit = {
    filename: spec.filename,
    kind: spec.kind,
    content: spec.content,
    status: spec.status || 'active',
    modifiedMs: datasetClock() - (ageDays(spec.modifiedDaysAgo, 2)) * DAY,
    modified: iso(datasetClock() - (ageDays(spec.modifiedDaysAgo, 2)) * DAY),
    fileSize: byteLength(spec.content),
    path: `/home/wangjian/.config/containers/systemd/${spec.filename}`,
    service: quadletServiceName(spec.filename),
    containerName: spec.containerName || '',
  };
  dataset.quadlets.push(unit);
  return unit;
}

function quadletServiceName(filename) {
  const base = String(filename).replace(/\.(container|network|volume|pod|kube)$/i, '');
  if (/\.network$/i.test(filename)) return `${base}-network.service`;
  if (/\.volume$/i.test(filename)) return `${base}-volume.service`;
  if (/\.pod$/i.test(filename)) return `${base}-pod.service`;
  if (/\.kube$/i.test(filename)) return `${base}-kube.service`;
  return `${base}.service`;
}

/** 轻量解析 compose 的 service 定义（服务名 / 镜像 / container_name / ports） */
function parseComposeServiceDefs(yaml) {
  const defs = [];
  if (typeof yaml !== 'string') return defs;
  const lines = yaml.replace(/\r\n?/g, '\n').split('\n');
  let inServices = false;
  let serviceIndent = null;
  let current = null;
  let portsIndent = null;

  const flush = () => {
    if (current) defs.push(current);
    current = null;
    portsIndent = null;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    const content = trimmed;

    if (indent === 0) {
      flush();
      inServices = /^services\s*:/.test(content);
      serviceIndent = null;
      continue;
    }
    if (!inServices) continue;
    if (serviceIndent === null) serviceIndent = indent;

    if (portsIndent !== null && indent > portsIndent && content.startsWith('-')) {
      const item = content.replace(/^-\s*/, '').trim();
      if (!/^(target|published|host_ip|protocol|mode)\s*:/.test(item)) {
        current.ports.push(item.replace(/["']/g, ''));
      }
      continue;
    }
    portsIndent = null;

    const svc = /^([A-Za-z0-9][A-Za-z0-9_.-]*)\s*:\s*(.*)$/.exec(content);
    if (indent === serviceIndent && svc) {
      flush();
      current = { name: svc[1], image: '', containerName: '', networkMode: '', ports: [] };
      continue;
    }
    if (!current) continue;

    const keyValue = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(content);
    if (!keyValue) continue;
    const key = keyValue[1];
    const value = keyValue[2].trim().replace(/["']/g, '');
    if (key === 'image') current.image = value;
    else if (key === 'container_name') current.containerName = value;
    else if (key === 'network_mode') current.networkMode = value;
    else if (key === 'ports') {
      if (value.startsWith('[')) {
        for (const part of value.replace(/^[[]/, '').replace(/[]]$/, '').split(',')) {
          const item = part.trim().replace(/["']/g, '');
          if (item) current.ports.push(item);
        }
      } else {
        portsIndent = indent;
      }
    }
  }
  flush();
  return defs;
}

function parsePortMapping(text) {
  const raw = String(text).trim().replace(/["']/g, '');
  if (!raw) return null;
  const slash = raw.split('/');
  const mapping = slash[0];
  const proto = slash[1] || 'tcp';
  const parts = mapping.split(':');
  let ip = '0.0.0.0';
  let host = null;
  let container = null;
  if (parts.length === 1) {
    container = Number(parts[0]);
  } else if (parts.length === 2) {
    host = Number(parts[0]);
    container = Number(parts[1]);
  } else {
    ip = parts.slice(0, parts.length - 2).join(':');
    host = Number(parts[parts.length - 2]);
    container = Number(parts[parts.length - 1]);
  }
  if (!Number.isFinite(container)) return null;
  return { ip, publicPort: Number.isFinite(host) ? host : null, privatePort: container, type: proto };
}

function labelsForCompose(projectName) {
  return {
    'com.docker.compose.project': projectName,
    'com.docker.compose.version': '2.29.7',
  };
}

// ---------------------------------------------------------------------------
// Docker 数据集
// ---------------------------------------------------------------------------

function seedDocker(empty = false) {
  const engine = createDockerEngine();
  const dataset = emptyDataset(engine, { cpuCores: 8, memTotalBytes: mb(15.6 * 1024) });

  addNetwork(dataset, { name: 'bridge', driver: 'bridge', builtin: true, subnet: '172.17.0.0/16', gateway: '172.17.0.1', createdDaysAgo: 120, options: { 'com.docker.network.bridge.default_bridge': 'true' } });
  addNetwork(dataset, { name: 'host', driver: 'host', builtin: true, createdDaysAgo: 120 });
  addNetwork(dataset, { name: 'none', driver: 'null', builtin: true, createdDaysAgo: 120 });

  if (empty) {
    seedHistory(dataset, 0.6, 2.1);
    return dataset;
  }

  addNetwork(dataset, { name: 'edge-net', driver: 'bridge', subnet: '172.28.0.0/16', gateway: '172.28.0.1', createdDaysAgo: 34, labels: { 'com.docker.compose.project': 'edge-proxy' } });
  addNetwork(dataset, { name: 'lab-net', driver: 'bridge', subnet: '172.29.0.0/16', gateway: '172.29.0.1', createdDaysAgo: 41, labels: { 'com.docker.compose.project': 'home-lab' } });

  addImage(dataset, { tags: ['caddy:2.8-alpine'], sizeMB: 21.4, createdDaysAgo: 36 });
  addImage(dataset, { tags: ['postgres:16.4-alpine'], sizeMB: 91.2, createdDaysAgo: 28 });
  addImage(dataset, { tags: ['redis:7.4-alpine'], sizeMB: 41.6, createdDaysAgo: 30 });
  addImage(dataset, { tags: ['gitea/gitea:1.22.3-rootless'], sizeMB: 268, createdDaysAgo: 24 });
  addImage(dataset, { tags: ['ghcr.io/immich-app/immich-server:v1.118.2'], sizeMB: 1420, createdDaysAgo: 9 });
  addImage(dataset, { tags: ['ghcr.io/immich-app/immich-machine-learning:v1.118.2'], sizeMB: 1860, createdDaysAgo: 9 });
  addImage(dataset, { tags: ['ghcr.io/home-assistant/home-assistant:2024.11.2'], sizeMB: 1120, createdDaysAgo: 22 });
  addImage(dataset, { tags: ['alpine:3.20'], sizeMB: 8.1, createdDaysAgo: 40 });
  addImage(dataset, { tags: ['grafana/agent:v0.40.3'], sizeMB: 132, createdDaysAgo: 18 });
  addImage(dataset, { tags: ['ghcr.io/godesk/legacy-api:0.8.4'], sizeMB: 64.8, createdDaysAgo: 60 });
  addImage(dataset, { tags: ['nginx:1.27-alpine'], sizeMB: 22.6, createdDaysAgo: 15 });
  addImage(dataset, { tags: ['mysql:8.4'], sizeMB: 189, createdDaysAgo: 26 });
  addImage(dataset, { tags: [], sizeMB: 412, createdDaysAgo: 3, layers: 9 });
  addImage(dataset, { tags: [], sizeMB: 78.4, createdDaysAgo: 11, layers: 5 });

  addVolume(dataset, { name: 'caddy-data', sizeMB: 18, createdDaysAgo: 34 });
  addVolume(dataset, { name: 'pgdata', sizeMB: 1433, createdDaysAgo: 28 });
  addVolume(dataset, { name: 'gitea-data', sizeMB: 620, createdDaysAgo: 24 });
  addVolume(dataset, { name: 'ha-config', sizeMB: 96, createdDaysAgo: 22 });
  addVolume(dataset, { name: 'immich-thumbs', sizeMB: 2140, createdDaysAgo: 65, labels: { 'com.docker.compose.project': 'home-lab', 'com.example.legacy': 'true' } });
  addVolume(dataset, { name: 'redis-dump', sizeMB: 12.4, createdDaysAgo: 48 });

  addProject(dataset, { name: 'edge-proxy', yaml: YAML_EDGE_PROXY, env: ENV_EDGE_PROXY, workingDir: '/srv/compose/edge-proxy', createdDaysAgo: 34 });
  addProject(dataset, { name: 'dev-data', yaml: YAML_DEV_DATA, env: ENV_DEV_DATA, workingDir: '/srv/compose/dev-data', createdDaysAgo: 28 });
  addProject(dataset, { name: 'home-lab', yaml: YAML_HOME_LAB, env: ENV_HOME_LAB, workingDir: '/srv/compose/home-lab', createdDaysAgo: 22 });

  const edge = dataset.projects[0];
  const dev = dataset.projects[1];
  const lab = dataset.projects[2];

  addContainer(dataset, {
    name: 'caddy-edge',
    image: 'caddy:2.8-alpine',
    role: 'caddy',
    state: 'running',
    health: 'healthy',
    command: 'caddy run --config /etc/caddy/Caddyfile --adapter caddyfile',
    ports: [pm(80, 80), pm(443, 443), pm(443, 443, 'udp')],
    networks: [{ name: 'edge-net', ip: '172.28.0.2', gateway: '172.28.0.1', mac: macFor('caddy-edge') }],
    mounts: [
      { type: 'bind', source: '/srv/compose/edge-proxy/Caddyfile', destination: '/etc/caddy/Caddyfile', mode: 'ro' },
      { type: 'volume', name: 'caddy-data', destination: '/data', mode: 'rw' },
    ],
    compose: { project: edge.name, service: 'caddy', workingDir: edge.workingDir },
    env: { ACME_EMAIL: 'ops@example.com', XDG_CONFIG_HOME: '/config', XDG_DATA_HOME: '/data' },
    createdDaysAgo: 34,
    startedHoursAgo: 152,
    cwd: '/etc/caddy',
    cpuPercent: 2.8,
    memUsedBytes: mb(46),
    sizeMB: 12,
  });

  addContainer(dataset, {
    name: 'postgres-main',
    image: 'postgres:16.4-alpine',
    role: 'postgres',
    state: 'running',
    health: 'healthy',
    command: 'postgres -c shared_buffers=256MB -c max_connections=120',
    ports: [pm(5432, 5432, 'tcp', '127.0.0.1')],
    networks: [{ name: 'lab-net', ip: '172.29.0.3', gateway: '172.29.0.1', mac: macFor('postgres-main') }],
    mounts: [{ type: 'volume', name: 'pgdata', destination: '/var/lib/postgresql/data', mode: 'rw' }],
    compose: { project: dev.name, service: 'postgres', workingDir: dev.workingDir },
    env: {
      POSTGRES_USER: 'godesk',
      POSTGRES_PASSWORD: 'dev_pg_5f3a9c',
      POSTGRES_DB: 'godesk',
      PGDATA: '/var/lib/postgresql/data',
    },
    createdDaysAgo: 28,
    startedHoursAgo: 36,
    cwd: '/var/lib/postgresql/data',
    user: 'postgres',
    cpuPercent: 4.6,
    memUsedBytes: mb(512),
    sizeMB: 44,
  });

  addContainer(dataset, {
    name: 'redis-cache',
    image: 'redis:7.4-alpine',
    role: 'redis',
    state: 'running',
    health: 'healthy',
    command: 'redis-server --save 3600 1 --maxmemory 256mb',
    ports: [pm(6379, 6379, 'tcp', '127.0.0.1')],
    networks: [{ name: 'lab-net', ip: '172.29.0.4', gateway: '172.29.0.1', mac: macFor('redis-cache') }],
    mounts: [],
    compose: { project: dev.name, service: 'redis', workingDir: dev.workingDir },
    env: {
      REDIS_ARGS: '--save 3600 1 --maxmemory 256mb',
      REDIS_PASSWORD: 'redis_dev_71c0',
    },
    createdDaysAgo: 28,
    startedHoursAgo: 36,
    cwd: '/data',
    cpuPercent: 1.1,
    memUsedBytes: mb(138),
    sizeMB: 8,
  });

  addContainer(dataset, {
    name: 'gitea',
    image: 'gitea/gitea:1.22.3-rootless',
    role: 'gitea',
    state: 'running',
    health: 'healthy',
    command: '/usr/local/bin/gitea web --config /etc/gitea/app.ini',
    ports: [pm(3000, 3000), pm(2222, 22)],
    networks: [{ name: 'lab-net', ip: '172.29.0.5', gateway: '172.29.0.1', mac: macFor('gitea') }],
    mounts: [
      { type: 'volume', name: 'gitea-data', destination: '/var/lib/gitea', mode: 'rw' },
      { type: 'bind', source: '/srv/gitea/config', destination: '/etc/gitea', mode: 'ro' },
    ],
    compose: { project: lab.name, service: 'gitea', workingDir: lab.workingDir },
    env: {
      GITEA__database__PASSWD: 'git_lab_9c21',
      GITEA__server__ROOT_URL: 'https://git.example.com',
      GITEA__server__SSH_PORT: '2222',
      USER_UID: '1000',
      USER_GID: '1000',
    },
    createdDaysAgo: 24,
    startedHoursAgo: 190,
    cwd: '/',
    user: 'git',
    cpuPercent: 6.2,
    memUsedBytes: mb(296),
    sizeMB: 96,
  });

  addContainer(dataset, {
    name: 'immich-server',
    image: 'ghcr.io/immich-app/immich-server:v1.118.2',
    role: 'immich',
    state: 'running',
    health: 'healthy',
    command: '/usr/local/bin/immich start',
    ports: [pm(2283, 2283)],
    networks: [{ name: 'lab-net', ip: '172.29.0.6', gateway: '172.29.0.1', mac: macFor('immich-server') }],
    mounts: [{ type: 'bind', source: '/mnt/photos', destination: '/usr/src/app/upload', mode: 'rw' }],
    compose: { project: lab.name, service: 'immich-server', workingDir: lab.workingDir },
    env: {
      DB_PASSWORD: 'immich_dev',
      IMMICH_MACHINE_LEARNING_URL: 'http://immich-ml:3003',
      TZ: 'Asia/Shanghai',
    },
    createdDaysAgo: 9,
    startedHoursAgo: 200,
    cwd: '/usr/src/app',
    cpuPercent: 12.4,
    memUsedBytes: mb(912),
    sizeMB: 210,
  });

  addContainer(dataset, {
    name: 'immich-ml',
    image: 'ghcr.io/immich-app/immich-machine-learning:v1.118.2',
    role: 'immich-ml',
    state: 'running',
    health: null,
    command: 'python3 -m immich_ml',
    ports: [],
    networks: [{ name: 'lab-net', ip: '172.29.0.7', gateway: '172.29.0.1', mac: macFor('immich-ml') }],
    mounts: [{ type: 'bind', source: '/srv/immich/cache', destination: '/cache', mode: 'rw' }],
    compose: { project: lab.name, service: 'immich-ml', workingDir: lab.workingDir },
    env: {
      MACHINE_LEARNING_CACHE_FOLDER: '/cache',
      MACHINE_LEARNING_MODEL_TTL: '300',
    },
    createdDaysAgo: 9,
    startedHoursAgo: 200,
    cwd: '/usr/src/app',
    cpuPercent: 38.2,
    memUsedBytes: mb(1840),
    sizeMB: 320,
  });

  addContainer(dataset, {
    name: 'homeassistant',
    image: 'ghcr.io/home-assistant/home-assistant:2024.11.2',
    role: 'homeassistant',
    state: 'running',
    health: 'healthy',
    command: 'python3 -m homeassistant --config /config',
    ports: [],
    networks: [{ name: 'host', ip: null, gateway: null, mac: macFor('homeassistant') }],
    mounts: [
      { type: 'volume', name: 'ha-config', destination: '/config', mode: 'rw' },
      { type: 'bind', source: '/dev/zigbee', destination: '/dev/zigbee', mode: 'rw' },
    ],
    compose: { project: lab.name, service: 'homeassistant', workingDir: lab.workingDir },
    env: { TZ: 'Asia/Shanghai' },
    createdDaysAgo: 22,
    startedHoursAgo: 96,
    cwd: '/config',
    cpuPercent: 5.4,
    memUsedBytes: mb(368),
    sizeMB: 88,
  });

  addContainer(dataset, {
    name: 'backup-runner',
    image: 'alpine:3.20',
    role: 'backup',
    state: 'exited',
    exitCode: 0,
    command: 'sh -c "restic backup /backups && restic forget --keep-daily 7"',
    ports: [],
    networks: [{ name: 'lab-net', ip: null, gateway: '172.29.0.1', mac: macFor('backup-runner') }],
    mounts: [{ type: 'bind', source: '/srv/backups', destination: '/backups', mode: 'rw' }],
    compose: { project: lab.name, service: 'backup', workingDir: lab.workingDir },
    env: { RESTIC_REPOSITORY: '/backups/restic', RESTIC_PASSWORD_FILE: '/run/secrets/restic-pass' },
    restartPolicy: 'no',
    createdDaysAgo: 40,
    startedHoursAgo: 62,
    cwd: '/',
    cpuPercent: 0,
    memUsedBytes: 0,
    sizeMB: 3,
  });

  addContainer(dataset, {
    name: 'metrics-agent',
    image: 'grafana/agent:v0.40.3',
    role: 'agent',
    state: 'running',
    health: 'unhealthy',
    command: '/bin/agent -config.file=/etc/agent/agent.yaml',
    ports: [pm(12345, 12345, 'tcp', '127.0.0.1')],
    networks: [{ name: 'bridge', ip: '172.17.0.3', gateway: '172.17.0.1', mac: macFor('metrics-agent') }],
    mounts: [{ type: 'bind', source: '/srv/agent/agent.yaml', destination: '/etc/agent/agent.yaml', mode: 'ro' }],
    env: {
      AGENT_MODE: 'flow',
      REMOTE_WRITE_URL: 'http://192.168.1.12:8428/api/v1/write',
      AGENT_TOKEN: 'agent_tok_4b7e',
    },
    createdDaysAgo: 18,
    startedHoursAgo: 150,
    cwd: '/',
    cpuPercent: 7.8,
    memUsedBytes: mb(210),
    sizeMB: 26,
  });

  addContainer(dataset, {
    name: 'legacy-api',
    image: 'ghcr.io/godesk/legacy-api:0.8.4',
    role: 'legacy',
    state: 'exited',
    exitCode: 137,
    command: '/app/legacy-api --port 8080',
    ports: [pm(8080, 8080)],
    networks: [{ name: 'bridge', ip: null, gateway: '172.17.0.1', mac: macFor('legacy-api') }],
    mounts: [{ type: 'bind', source: '/srv/legacy/config.json', destination: '/app/config.json', mode: 'ro' }],
    env: {
      DATABASE_URL: 'postgres://godesk:dev_pg_5f3a9c@postgres-main:5432/godesk',
      JWT_SECRET: 'legacy_jwt_2a91',
      PORT: '8080',
    },
    createdDaysAgo: 60,
    startedHoursAgo: 148,
    cwd: '/app',
    cpuPercent: 0,
    memUsedBytes: 0,
    sizeMB: 18,
  });

  dataset.buildCache = { sizeBytes: mb(1860), count: 27 };
  const runningCpu = dataset.containers.filter((c) => c.state === 'running').reduce((sum, c) => sum + c.cpuPercent, 0);
  const runningMem = dataset.containers.filter((c) => c.state === 'running').reduce((sum, c) => sum + c.memUsedBytes, 0);
  seedHistory(dataset, Math.min(100, runningCpu / dataset.cpuCores), (runningMem / dataset.memTotalBytes) * 100);
  return dataset;
}

// ---------------------------------------------------------------------------
// Podman 数据集
// ---------------------------------------------------------------------------

function seedPodman() {
  const engine = createPodmanEngine();
  const dataset = emptyDataset(engine, { cpuCores: 4, memTotalBytes: mb(7.7 * 1024) });

  addNetwork(dataset, { name: 'podman', driver: 'bridge', builtin: true, subnet: '10.88.0.0/16', gateway: '10.88.0.1', createdDaysAgo: 90 });
  addNetwork(dataset, { name: 'web-net', driver: 'bridge', subnet: '10.89.1.0/24', gateway: '10.89.1.1', createdDaysAgo: 30 });
  addNetwork(dataset, { name: 'db-net', driver: 'bridge', subnet: '10.89.2.0/24', gateway: '10.89.2.1', createdDaysAgo: 30 });
  addNetwork(dataset, { name: 'mon-net', driver: 'bridge', subnet: '10.89.3.0/24', gateway: '10.89.3.1', createdDaysAgo: 21 });
  addNetwork(dataset, { name: 'gitea-net', driver: 'bridge', subnet: '10.89.4.0/24', gateway: '10.89.4.1', createdDaysAgo: 18, labels: { 'com.podman.compose.project': 'gitea-stack' } });
  addNetwork(dataset, { name: 'homelab', driver: 'bridge', subnet: '10.89.10.0/24', gateway: '10.89.10.1', createdDaysAgo: 12, labels: { 'podman.quadlet': 'homelab.network' } });

  addImage(dataset, { tags: ['quay.io/podman/pause:3.9'], sizeMB: 0.7, createdDaysAgo: 70 });
  addImage(dataset, { tags: ['docker.io/library/nginx:1.27-alpine'], sizeMB: 22.6, createdDaysAgo: 26 });
  addImage(dataset, { tags: ['docker.io/library/postgres:16-alpine'], sizeMB: 92, createdDaysAgo: 30 });
  addImage(dataset, { tags: ['docker.io/grafana/grafana:11.3.1'], sizeMB: 168, createdDaysAgo: 21 });
  addImage(dataset, { tags: ['docker.io/gitea/gitea:1.22.3-rootless'], sizeMB: 268, createdDaysAgo: 18 });
  addImage(dataset, { tags: ['docker.io/library/redis:7.4-alpine'], sizeMB: 41.6, createdDaysAgo: 18 });
  addImage(dataset, { tags: ['docker.io/library/caddy:2.8-alpine'], sizeMB: 21.4, createdDaysAgo: 12 });
  addImage(dataset, { tags: ['docker.io/library/uptime-kuma:1.23.15'], sizeMB: 210, createdDaysAgo: 40 });
  addImage(dataset, { tags: ['docker.io/library/watchtower:1.7.0'], sizeMB: 18.4, createdDaysAgo: 40 });
  addImage(dataset, { tags: [], sizeMB: 64.2, createdDaysAgo: 2, layers: 6 });

  addVolume(dataset, { name: 'pgdata', sizeMB: 486, createdDaysAgo: 30 });
  addVolume(dataset, { name: 'gitea-data', sizeMB: 132, createdDaysAgo: 18 });
  addVolume(dataset, { name: 'grafana-data', sizeMB: 24, createdDaysAgo: 21 });
  addVolume(dataset, { name: 'caddy-data', sizeMB: 6, createdDaysAgo: 12 });
  addVolume(dataset, { name: 'podman-old', sizeMB: 310, createdDaysAgo: 55 });

  addProject(dataset, { name: 'gitea-stack', yaml: YAML_PODMAN_GITEA, env: ENV_PODMAN_GITEA, workingDir: '/home/wangjian/homelab/gitea', createdDaysAgo: 18 });
  addProject(dataset, { name: 'lab-metrics', yaml: YAML_PODMAN_METRICS, env: ENV_PODMAN_METRICS, workingDir: '/home/wangjian/homelab/metrics', createdDaysAgo: 40, lastAction: 'down' });

  // --- Pods ---------------------------------------------------------------
  addPod(dataset, { name: 'web-pod', ports: [pm(8080, 80), pm(8443, 443)], network: 'web-net', createdDaysAgo: 30 });
  addPod(dataset, { name: 'db-pod', ports: [pm(5432, 5432)], network: 'db-net', createdDaysAgo: 30 });
  addPod(dataset, { name: 'monitoring-pod', ports: [pm(3000, 3000)], network: 'mon-net', createdDaysAgo: 21 });

  const [webPod, dbPod, monPod] = dataset.pods;

  addContainer(dataset, {
    name: 'web-pod-infra',
    image: 'quay.io/podman/pause:3.9',
    role: 'infra',
    state: 'running',
    command: '/pause',
    ports: [pm(8080, 80), pm(8443, 443)],
    networks: [{ name: 'web-net', ip: '10.89.1.2', gateway: '10.89.1.1', mac: macFor('web-pod-infra') }],
    pod: { id: webPod.id, name: webPod.name, role: 'infra' },
    env: {},
    createdDaysAgo: 30,
    startedHoursAgo: 240,
    cwd: '/',
    cpuPercent: 0.4,
    memUsedBytes: mb(9),
    sizeMB: 1,
  });

  addContainer(dataset, {
    name: 'nginx',
    image: 'docker.io/library/nginx:1.27-alpine',
    role: 'nginx',
    state: 'running',
    health: 'healthy',
    command: 'nginx -g "daemon off;"',
    ports: [],
    networks: [{ name: 'web-net', ip: '10.89.1.2', gateway: '10.89.1.1', mac: macFor('nginx') }],
    pod: { id: webPod.id, name: webPod.name, role: 'member' },
    env: { NGINX_ENTRYPOINT_QUIET_LOGS: '1' },
    createdDaysAgo: 30,
    startedHoursAgo: 240,
    cwd: '/etc/nginx',
    cpuPercent: 1.2,
    memUsedBytes: mb(28),
    sizeMB: 6,
  });

  addContainer(dataset, {
    name: 'db-pod-infra',
    image: 'quay.io/podman/pause:3.9',
    role: 'infra',
    state: 'running',
    command: '/pause',
    ports: [pm(5432, 5432)],
    networks: [{ name: 'db-net', ip: '10.89.2.2', gateway: '10.89.2.1', mac: macFor('db-pod-infra') }],
    pod: { id: dbPod.id, name: dbPod.name, role: 'infra' },
    env: {},
    createdDaysAgo: 30,
    startedHoursAgo: 240,
    cwd: '/',
    cpuPercent: 0.3,
    memUsedBytes: mb(8),
    sizeMB: 1,
  });

  addContainer(dataset, {
    name: 'pg-main',
    image: 'docker.io/library/postgres:16-alpine',
    role: 'postgres',
    state: 'running',
    health: 'healthy',
    command: 'postgres -c shared_buffers=192MB',
    ports: [],
    networks: [{ name: 'db-net', ip: '10.89.2.2', gateway: '10.89.2.1', mac: macFor('pg-main') }],
    pod: { id: dbPod.id, name: dbPod.name, role: 'member' },
    mounts: [{ type: 'volume', name: 'pgdata', destination: '/var/lib/postgresql/data', mode: 'rw' }],
    env: { POSTGRES_PASSWORD: 'pg_pod_9a13', POSTGRES_DB: 'homelab' },
    createdDaysAgo: 30,
    startedHoursAgo: 240,
    cwd: '/var/lib/postgresql/data',
    user: 'postgres',
    cpuPercent: 2.1,
    memUsedBytes: mb(186),
    sizeMB: 30,
  });

  addContainer(dataset, {
    name: 'monitoring-pod-infra',
    image: 'quay.io/podman/pause:3.9',
    role: 'infra',
    state: 'running',
    command: '/pause',
    ports: [pm(3000, 3000)],
    networks: [{ name: 'mon-net', ip: '10.89.3.2', gateway: '10.89.3.1', mac: macFor('monitoring-pod-infra') }],
    pod: { id: monPod.id, name: monPod.name, role: 'infra' },
    env: {},
    createdDaysAgo: 21,
    startedHoursAgo: 190,
    cwd: '/',
    cpuPercent: 0.3,
    memUsedBytes: mb(8),
    sizeMB: 1,
  });

  addContainer(dataset, {
    name: 'grafana',
    image: 'docker.io/grafana/grafana:11.3.1',
    role: 'grafana',
    state: 'running',
    health: 'healthy',
    command: '/run.sh',
    ports: [],
    networks: [{ name: 'mon-net', ip: '10.89.3.2', gateway: '10.89.3.1', mac: macFor('grafana') }],
    pod: { id: monPod.id, name: monPod.name, role: 'member' },
    mounts: [{ type: 'volume', name: 'grafana-data', destination: '/var/lib/grafana', mode: 'rw' }],
    env: { GF_SECURITY_ADMIN_PASSWORD: 'grafana_adm_6c2d', GF_PATHS_DATA: '/var/lib/grafana' },
    createdDaysAgo: 21,
    startedHoursAgo: 190,
    cwd: '/usr/share/grafana',
    cpuPercent: 3.6,
    memUsedBytes: mb(240),
    sizeMB: 34,
  });

  addContainer(dataset, {
    name: 'gitea',
    image: 'docker.io/gitea/gitea:1.22.3-rootless',
    role: 'gitea',
    state: 'running',
    health: 'healthy',
    command: '/usr/local/bin/gitea web --config /etc/gitea/app.ini',
    ports: [pm(3300, 3000), pm(2222, 2222)],
    networks: [{ name: 'gitea-net', ip: '10.89.4.2', gateway: '10.89.4.1', mac: macFor('gitea') }],
    mounts: [{ type: 'volume', name: 'gitea-data', destination: '/var/lib/gitea', mode: 'rw' }],
    compose: { project: 'gitea-stack', service: 'gitea', workingDir: '/home/wangjian/homelab/gitea' },
    env: { GITEA__database__PASSWD: 'git_local_7ad2' },
    createdDaysAgo: 18,
    startedHoursAgo: 170,
    cwd: '/',
    user: 'git',
    cpuPercent: 2.4,
    memUsedBytes: mb(148),
    sizeMB: 40,
  });

  addContainer(dataset, {
    name: 'redis-cache',
    image: 'docker.io/library/redis:7.4-alpine',
    role: 'redis',
    state: 'running',
    health: 'healthy',
    command: 'redis-server --appendonly yes',
    ports: [pm(6380, 6379, 'tcp', '127.0.0.1')],
    networks: [{ name: 'gitea-net', ip: '10.89.4.3', gateway: '10.89.4.1', mac: macFor('redis-cache') }],
    mounts: [],
    compose: { project: 'gitea-stack', service: 'redis', workingDir: '/home/wangjian/homelab/gitea' },
    env: {},
    createdDaysAgo: 18,
    startedHoursAgo: 170,
    cwd: '/data',
    cpuPercent: 0.6,
    memUsedBytes: mb(22),
    sizeMB: 5,
  });

  addContainer(dataset, {
    name: 'caddy',
    image: 'docker.io/library/caddy:2.8-alpine',
    role: 'caddy',
    state: 'running',
    health: 'healthy',
    command: 'caddy run --config /etc/caddy/Caddyfile',
    ports: [pm(80, 80), pm(443, 443)],
    networks: [{ name: 'homelab', ip: '10.89.10.2', gateway: '10.89.10.1', mac: macFor('caddy') }],
    mounts: [{ type: 'volume', name: 'caddy-data', destination: '/data', mode: 'rw' }],
    quadlet: 'caddy.container',
    env: { XDG_DATA_HOME: '/data' },
    createdDaysAgo: 12,
    startedHoursAgo: 150,
    cwd: '/etc/caddy',
    cpuPercent: 0.9,
    memUsedBytes: mb(32),
    sizeMB: 8,
  });

  addContainer(dataset, {
    name: 'postgres',
    image: 'docker.io/library/postgres:16-alpine',
    role: 'postgres',
    state: 'created',
    command: 'postgres',
    ports: [pm(55432, 5432, 'tcp', '127.0.0.1')],
    networks: [{ name: 'homelab', ip: null, gateway: '10.89.10.1', mac: null }],
    mounts: [{ type: 'volume', name: 'pgdata', destination: '/var/lib/postgresql/data', mode: 'rw' }],
    quadlet: 'postgres.container',
    env: { POSTGRES_USER: 'postgres', POSTGRES_PASSWORD: 'pg_quadlet_2f91' },
    createdDaysAgo: 12,
    cwd: '/var/lib/postgresql/data',
    user: 'postgres',
    cpuPercent: 0,
    memUsedBytes: 0,
    sizeMB: 12,
  });

  addQuadlet(dataset, { filename: 'caddy.container', kind: 'container', content: QUADLET_CADDY, status: 'active', modifiedDaysAgo: 12, containerName: 'caddy' });
  addQuadlet(dataset, { filename: 'postgres.container', kind: 'container', content: QUADLET_POSTGRES, status: 'inactive', modifiedDaysAgo: 8, containerName: 'postgres' });
  addQuadlet(dataset, { filename: 'homelab.network', kind: 'network', content: QUADLET_HOMELAB_NET, status: 'active', modifiedDaysAgo: 12 });
  addQuadlet(dataset, { filename: 'pgdata.volume', kind: 'volume', content: QUADLET_PGDATA_VOL, status: 'active', modifiedDaysAgo: 12 });

  dataset.buildCache = { sizeBytes: 0, count: 0 };
  const runningCpu = dataset.containers.filter((c) => c.state === 'running').reduce((sum, c) => sum + c.cpuPercent, 0);
  const runningMem = dataset.containers.filter((c) => c.state === 'running').reduce((sum, c) => sum + c.memUsedBytes, 0);
  seedHistory(dataset, Math.min(100, runningCpu / dataset.cpuCores), (runningMem / dataset.memTotalBytes) * 100);
  return dataset;
}

// ---------------------------------------------------------------------------
// 全局状态
// ---------------------------------------------------------------------------

function defaultSettings() {
  return {
    composeWorkingDir: '/home/wangjian/homelab/compose',
    defaultEngine: 'auto',
    autoRefreshSeconds: 5,
    terminalShell: 'sh',
    logTailDefault: 200,
    confirmDestructive: true,
    showSystemImages: false,
    composeBinary: 'auto',
    updatedAt: iso(Date.now()),
    registries: [
      {
        id: 'reg-dockerhub',
        name: 'Docker Hub',
        url: 'https://registry-1.docker.io',
        username: 'ezioswj',
        insecure: false,
        reachable: true,
        latencyMs: 68,
        isDefault: true,
      },
      {
        id: 'reg-ghcr',
        name: 'GitHub Container Registry',
        url: 'https://ghcr.io',
        username: 'EziosWJ',
        insecure: false,
        reachable: true,
        latencyMs: 42,
        isDefault: false,
      },
      {
        id: 'reg-local',
        name: 'Local Registry',
        url: 'http://192.168.1.20:5000',
        username: '',
        insecure: true,
        reachable: true,
        latencyMs: 14,
        isDefault: false,
      },
    ],
  };
}

const state = {
  scenario: 'docker',
  activeEngineId: 'docker',
  engines: [],
  datasets: new Map(),
  settings: defaultSettings(),
  listeners: new Set(),
};

function activeEngine() {
  return state.engines.find((engine) => engine.id === state.activeEngineId) || state.engines[0] || null;
}

function metaForCurrentScenario() {
  return SCENARIOS.find((item) => item.id === state.scenario) || SCENARIOS[0];
}

function notifyState() {
  const snapshot = {
    scenario: state.scenario,
    engineId: state.activeEngineId,
    engines: state.engines.map((engine) => ({ id: engine.id, status: engine.status })),
  };
  for (const listener of state.listeners) safeCall(listener, snapshot);
}

function initializeScenario(scenarioId) {
  state.scenario = scenarioId;
  state.engines = buildEngineSet(scenarioId);
  state.datasets.clear();

  for (const engine of state.engines) {
    if (engine.status !== 'online') continue;
    if (engine.id === 'docker') state.datasets.set('docker', seedDocker(scenarioId === 'empty'));
    if (engine.id === 'podman-rootless') state.datasets.set('podman-rootless', seedPodman());
  }

  const primary = metaForCurrentScenario().primaryEngine;
  const available = state.engines.some((engine) => engine.id === primary);
  state.activeEngineId = available ? primary : state.engines[0].id;
}

initializeScenario('docker');

function assertOperational() {
  const engine = activeEngine();
  if (!engine) throw apiError('ENGINE_NOT_INSTALLED', '未检测到任何容器引擎。');
  const failure = failureForEngine(engine);
  if (failure) throw apiError(failure.code, failure.message, failure);
  return engine;
}

function requireDataset() {
  assertOperational();
  const dataset = state.datasets.get(state.activeEngineId);
  if (!dataset) throw apiError('NETWORK_ERROR', '引擎数据集尚未初始化，请刷新后重试。');
  return dataset;
}

function findContainer(dataset, ref) {
  if (!ref) throw apiError('NOT_FOUND', '缺少容器标识。');
  const text = String(ref);
  const found = dataset.containers.find(
    (c) => c.id === text || c.name === text || (text.length >= 4 && c.id.startsWith(text)),
  );
  if (!found) throw apiError('NOT_FOUND', `容器 ${text} 不存在（可能已被删除）。`, {
    details: `已执行 ${dataset.engine.kind} ps -a --filter id=${text}`,
  });
  return found;
}

function findProject(dataset, name) {
  const found = dataset.projects.find((p) => p.name === name);
  if (!found) throw apiError('NOT_FOUND', `Compose 项目 ${name} 不存在。`);
  return found;
}

function findImage(dataset, ref) {
  const text = String(ref || '');
  const found = dataset.images.find(
    (img) => img.id === text || img.id.replace('sha256:', '') === text ||
      (img.repoTags || []).some((tag) => tag === text),
  );
  if (!found) throw apiError('NOT_FOUND', `镜像 ${text} 不存在。`);
  return found;
}

function findNetwork(dataset, ref) {
  const text = String(ref || '');
  const found = dataset.networks.find((n) => n.id === text || n.name === text || n.id.startsWith(text));
  if (!found) throw apiError('NOT_FOUND', `网络 ${text} 不存在。`);
  return found;
}

function findVolume(dataset, name) {
  const found = dataset.volumes.find((v) => v.name === name);
  if (!found) throw apiError('NOT_FOUND', `卷 ${name} 不存在。`);
  return found;
}

function findPod(dataset, ref) {
  const text = String(ref || '');
  const found = dataset.pods.find((p) => p.id === text || p.name === text || p.id.startsWith(text));
  if (!found) throw apiError('NOT_FOUND', `Pod ${text} 不存在。`);
  return found;
}

function binOf(dataset) {
  return dataset.engine.kind === 'podman' ? 'podman' : 'docker';
}

function composeBin(dataset) {
  return dataset.engine.kind === 'podman' ? 'podman compose' : 'docker compose';
}

// ---------------------------------------------------------------------------
// 派生数据
// ---------------------------------------------------------------------------

function containerUptimeSeconds(container) {
  if (container.state !== 'running' && container.state !== 'paused' && container.state !== 'restarting') return 0;
  if (!container.startedAtMs) return 0;
  return Math.max(0, Math.floor((Date.now() - container.startedAtMs) / 1000));
}

function containerStatusText(container) {
  const uptimeText = fmtUptime(containerUptimeSeconds(container)) || '0秒';
  if (container.state === 'running') {
    const suffix = container.health === 'healthy' ? ' (healthy)'
      : container.health === 'unhealthy' ? ' (unhealthy)'
        : container.health === 'starting' ? ' (health: starting)' : '';
    return `Up ${uptimeText}${suffix}`;
  }
  if (container.state === 'paused') return `Up ${uptimeText} (Paused)`;
  if (container.state === 'restarting') return 'Restarting (1) 9 seconds ago';
  if (container.state === 'exited') {
    const ended = container.startedAtMs ? fmtRelative(container.startedAtMs) : '刚刚';
    return `Exited (${container.exitCode === null ? 0 : container.exitCode}) ${ended}`;
  }
  if (container.state === 'dead') return 'Dead';
  return 'Created';
}

function portToText(port) {
  if (!port) return '';
  if (port.publicPort === null || port.publicPort === undefined) {
    return `${port.privatePort}/${port.type}`;
  }
  return `${port.ip || '0.0.0.0'}:${port.publicPort}->${port.privatePort}/${port.type}`;
}

function containerSummary(dataset, container) {
  const unhealthy = container.state === 'running' && container.health === 'unhealthy';
  const memPercent = container.memLimitBytes > 0
    ? round1((container.memUsedBytes / container.memLimitBytes) * 100)
    : 0;
  return {
    id: container.id,
    shortId: shortId(container.id),
    name: container.name,
    image: container.image,
    state: container.state,
    health: container.health,
    displayState: unhealthy ? 'unhealthy' : container.state,
    status: containerStatusText(container),
    statusLabel: statusLabel(unhealthy ? 'unhealthy' : container.state),
    ports: container.ports.map((p) => ({ ...p })),
    portText: container.ports.map(portToText).join(', '),
    networks: (container.networks || []).map((n) => n.name),
    composeProject: container.compose ? container.compose.project : null,
    composeService: container.compose ? container.compose.service : null,
    pod: container.pod ? container.pod.name : null,
    quadlet: container.quadlet || null,
    cpuPercent: round1(container.cpuPercent),
    memUsedBytes: container.memUsedBytes,
    memLimitBytes: container.memLimitBytes,
    memPercent,
    uptimeSeconds: containerUptimeSeconds(container),
    created: container.created,
    restartPolicy: container.restartPolicy,
    labels: { ...container.labels },
  };
}

function imageUsage(dataset, image) {
  const names = [];
  for (const container of dataset.containers) {
    if ((image.repoTags || []).includes(container.image)) names.push(container.name);
  }
  return names;
}

function imageInfo(dataset, image) {
  const usedBy = imageUsage(dataset, image);
  const dangling = !image.repoTags || image.repoTags.length === 0;
  return {
    id: image.id,
    shortId: shortId(image.id),
    repoTags: image.repoTags.slice(),
    repoDigests: image.repoDigests.slice(),
    sizeBytes: image.sizeBytes,
    virtualSizeBytes: image.virtualSizeBytes,
    created: image.created,
    createdMs: image.createdMs,
    architecture: image.architecture,
    os: image.os,
    layers: image.layers,
    dangling,
    unused: usedBy.length === 0,
    containers: usedBy,
    inUse: usedBy.length > 0,
  };
}

function networkContainers(dataset, network) {
  const items = [];
  for (const container of dataset.containers) {
    const attachment = (container.networks || []).find((n) => n.name === network.name);
    if (attachment) {
      items.push({
        id: container.id,
        name: container.name,
        ipv4: attachment.ip || '',
        mac: attachment.mac || '',
        state: container.state,
      });
    }
  }
  return items;
}

function networkInfo(dataset, network) {
  const containers = networkContainers(dataset, network);
  return {
    id: network.id,
    shortId: shortId(network.id),
    name: network.name,
    driver: network.driver,
    scope: network.scope,
    builtin: network.builtin,
    internal: network.internal,
    subnet: network.subnet,
    gateway: network.gateway,
    ipRange: network.ipRange,
    created: network.created,
    labels: { ...network.labels },
    containers,
    containerCount: containers.length,
    unused: containers.length === 0,
  };
}

function volumeContainers(dataset, volume) {
  const items = [];
  for (const container of dataset.containers) {
    for (const mount of container.mounts || []) {
      if (mount.type === 'volume' && mount.name === volume.name) {
        items.push({ id: container.id, name: container.name, destination: mount.destination, mode: mount.mode });
      }
    }
  }
  return items;
}

function volumeInfo(dataset, volume) {
  const containers = volumeContainers(dataset, volume);
  return {
    name: volume.name,
    driver: volume.driver,
    mountpoint: volume.mountpoint,
    scope: volume.scope,
    created: volume.created,
    labels: { ...volume.labels },
    sizeBytes: volume.sizeBytes,
    containers,
    unused: containers.length === 0,
  };
}

function projectServiceRows(dataset, project) {
  const defs = project.serviceDefs && project.serviceDefs.length
    ? project.serviceDefs
    : dataset.containers
      .filter((c) => c.compose && c.compose.project === project.name)
      .map((c) => ({ name: c.compose.service, image: c.image, containerName: c.name, ports: [] }));

  return defs.map((def) => {
    const container = dataset.containers.find(
      (c) => c.compose && c.compose.project === project.name && c.compose.service === def.name,
    );
    return {
      name: def.name,
      image: def.image || (container ? container.image : ''),
      containerId: container ? container.id : null,
      containerName: container ? container.name : (def.containerName || `${project.name}-${def.name}-1`),
      state: container ? container.state : 'stopped',
      health: container ? container.health : null,
      status: container ? containerStatusText(container) : '未创建',
      ports: def.ports || [],
      exists: Boolean(container),
    };
  });
}

function projectStatus(dataset, project) {
  const rows = projectServiceRows(dataset, project);
  if (!rows.length) return 'stopped';
  const running = rows.filter((row) => row.state === 'running' || row.state === 'paused');
  if (running.length === 0) return 'stopped';
  if (running.length < rows.length) return 'partial';
  if (running.some((row) => row.health === 'unhealthy')) return 'degraded';
  return 'running';
}

function projectSummary(dataset, project) {
  const rows = projectServiceRows(dataset, project);
  const status = projectStatus(dataset, project);
  const running = rows.filter((row) => row.state === 'running' || row.state === 'paused').length;
  return {
    name: project.name,
    status,
    statusLabel: statusLabel(status),
    workingDir: project.workingDir,
    configFiles: project.configFiles.slice(),
    envFile: project.envFile,
    services: rows,
    runningServices: running,
    totalServices: rows.length,
    containers: rows.filter((row) => row.containerId).length,
    updated: project.updated,
    createdAt: project.created,
    lastAction: project.lastAction,
  };
}

function projectDetail(dataset, project) {
  const summary = projectSummary(dataset, project);
  return {
    ...summary,
    yaml: project.yaml,
    env: project.env,
    serviceDefs: clone(project.serviceDefs),
    command: `${composeBin(dataset)} -f ${project.workingDir}/compose.yaml ps`,
  };
}

function podMembers(dataset, pod) {
  return dataset.containers.filter((c) => c.pod && c.pod.name === pod.name);
}

function podInfo(dataset, pod) {
  const members = podMembers(dataset, pod);
  const running = members.filter((c) => c.state === 'running' || c.state === 'paused');
  const memberStates = members.map((c) => c.state);
  const state = memberStates.includes('running') ? 'running'
    : memberStates.includes('paused') ? 'paused'
      : members.length && memberStates.every((s) => s === 'created') ? 'created'
        : members.length ? 'exited' : pod.state;
  const cpu = running.reduce((sum, c) => sum + c.cpuPercent, 0);
  const mem = running.reduce((sum, c) => sum + c.memUsedBytes, 0);
  const upSeconds = running.length ? Math.min(...running.map(containerUptimeSeconds)) : 0;
  return {
    id: pod.id,
    shortId: shortId(pod.id),
    name: pod.name,
    state,
    status: state === 'running' ? `Up ${fmtUptime(upSeconds)}` : statusLabel(state),
    statusLabel: statusLabel(state),
    createdAt: pod.created,
    infraId: pod.infraId,
    infraName: pod.infraName,
    network: pod.network,
    ports: pod.ports.map((p) => ({ ...p })),
    portText: pod.ports.map(portToText).join(', '),
    members: members.map((c) => containerSummary(dataset, c)),
    containerCount: members.length,
    cpuPercent: round1(cpu),
    memUsedBytes: mem,
  };
}

function quadletInfo(unit) {
  return {
    filename: unit.filename,
    kind: unit.kind,
    status: unit.status,
    statusLabel: statusLabel(unit.status),
    service: unit.service,
    path: unit.path,
    content: unit.content,
    fileSize: unit.fileSize,
    modified: unit.modified,
    containerName: unit.containerName,
  };
}

function countsOf(dataset) {
  const containers = dataset.containers;
  const running = containers.filter((c) => c.state === 'running').length;
  const stopped = containers.filter((c) => c.state === 'exited' || c.state === 'created' || c.state === 'dead').length;
  const unhealthy = containers.filter((c) => c.state === 'running' && c.health === 'unhealthy').length;
  const composeRunning = dataset.projects.filter((p) => {
    const status = projectStatus(dataset, p);
    return status === 'running' || status === 'partial' || status === 'degraded';
  }).length;
  const imagesDangling = dataset.images.filter((img) => !img.repoTags || !img.repoTags.length).length;
  const imagesSize = dataset.images.reduce((sum, img) => sum + img.sizeBytes, 0);
  const volumesUnused = dataset.volumes.filter((v) => volumeContainers(dataset, v).length === 0).length;
  const podsRunning = dataset.pods.filter((p) => podInfo(dataset, p).state === 'running').length;

  return {
    containersRunning: running,
    containersStopped: stopped,
    containersUnhealthy: unhealthy,
    containersTotal: containers.length,
    composeRunning,
    composeTotal: dataset.projects.length,
    imagesTotal: dataset.images.length,
    imagesDangling,
    imagesSizeBytes: imagesSize,
    networksTotal: dataset.networks.length,
    volumesTotal: dataset.volumes.length,
    volumesUnused,
    podsRunning,
    podsTotal: dataset.pods.length,
    quadletsTotal: dataset.quadlets.length,
  };
}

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

function engineInfo(engine) {
  const dataset = state.datasets.get(engine.id);
  const counts = dataset ? countsOf(dataset) : zeroCounts();
  return {
    ...clone(engine),
    active: engine.id === state.activeEngineId,
    online: engine.status === 'online',
    containerCount: counts.containersTotal,
    containerRunning: counts.containersRunning,
    imageCount: counts.imagesTotal,
    composeCount: counts.composeTotal,
    podCount: counts.podsTotal,
  };
}

function sampleResources(dataset) {
  const now = Date.now();
  const active = dataset.containers.filter((c) => c.state === 'running');
  for (const container of active) {
    const base = container.cpuBase || container.cpuPercent || 0.2;
    container.cpuPercent = Math.max(0, round1(base * (0.72 + Math.random() * 0.66)));
    container.memUsedBytes = Math.max(0, Math.round(container.memUsedBytes * (0.985 + Math.random() * 0.03)));
  }
  const cpuTotal = active.reduce((sum, c) => sum + c.cpuPercent, 0);
  const memUsed = active.reduce((sum, c) => sum + c.memUsedBytes, 0);
  const cpuPercent = Math.min(100, round1(cpuTotal / Math.max(1, dataset.cpuCores)));
  const memPercent = Math.min(100, round1((memUsed / dataset.memTotalBytes) * 100));

  dataset.history.push({ ts: now, cpu: cpuPercent, mem: memPercent });
  if (dataset.history.length > 90) dataset.history.splice(0, dataset.history.length - 90);

  const topContainers = dataset.containers
    .filter((c) => c.state === 'running')
    .sort((a, b) => b.cpuPercent - a.cpuPercent)
    .slice(0, 5)
    .map((c) => ({
      id: c.id,
      name: c.name,
      image: c.image,
      cpuPercent: round1(c.cpuPercent),
      memUsedBytes: c.memUsedBytes,
      memLimitBytes: c.memLimitBytes,
      state: c.health === 'unhealthy' ? 'unhealthy' : c.state,
    }));

  return {
    cpuPercent,
    cpuCores: dataset.cpuCores,
    memUsedBytes: memUsed,
    memTotalBytes: dataset.memTotalBytes,
    history: dataset.history.map((point) => ({ ...point })),
    topContainers,
  };
}

function diskOf(dataset) {
  const imagesSize = dataset.images.reduce((sum, img) => sum + img.sizeBytes, 0);
  const danglingSize = dataset.images.filter((img) => !img.repoTags.length).reduce((sum, img) => sum + img.sizeBytes, 0);
  const containerLayers = dataset.containers.reduce((sum, c) => sum + c.sizeBytes, 0);
  const stoppedLayers = dataset.containers
    .filter((c) => c.state === 'exited' || c.state === 'created' || c.state === 'dead')
    .reduce((sum, c) => sum + c.sizeBytes, 0);
  const volumeSize = dataset.volumes.reduce((sum, v) => sum + v.sizeBytes, 0);
  const unusedVolumeSize = dataset.volumes
    .filter((v) => volumeContainers(dataset, v).length === 0)
    .reduce((sum, v) => sum + v.sizeBytes, 0);

  const breakdown = [
    { key: 'images', label: '镜像', sizeBytes: imagesSize, reclaimableBytes: danglingSize, count: dataset.images.length },
    { key: 'containers', label: '容器可写层', sizeBytes: containerLayers, reclaimableBytes: stoppedLayers, count: dataset.containers.length },
    { key: 'volumes', label: '存储卷', sizeBytes: volumeSize, reclaimableBytes: unusedVolumeSize, count: dataset.volumes.length },
  ];
  if (dataset.engine.capabilities.buildCache && dataset.buildCache && dataset.buildCache.sizeBytes > 0) {
    breakdown.push({
      key: 'build-cache',
      label: '构建缓存',
      sizeBytes: dataset.buildCache.sizeBytes,
      reclaimableBytes: dataset.buildCache.sizeBytes,
      count: dataset.buildCache.count,
    });
  }
  const totalBytes = breakdown.reduce((sum, item) => sum + item.sizeBytes, 0);
  const reclaimableBytes = breakdown.reduce((sum, item) => sum + item.reclaimableBytes, 0);
  return { totalBytes, reclaimableBytes, breakdown };
}

function attentionContainers(dataset) {
  return dataset.containers
    .filter((c) => (c.state === 'running' && c.health === 'unhealthy')
      || (c.state === 'exited' && c.exitCode !== null && c.exitCode !== 0)
      || c.state === 'restarting' || c.state === 'dead')
    .map((c) => containerSummary(dataset, c));
}

// ---------------------------------------------------------------------------
// 场景 / 引擎 API
// ---------------------------------------------------------------------------

export function getScenario() {
  return state.scenario;
}

export async function setScenario(scenarioId) {
  if (!SCENARIO_IDS.includes(scenarioId)) {
    throw apiError('VALIDATION_ERROR', `未知场景 "${scenarioId}"。`, {
      details: `可用场景：${SCENARIO_IDS.join(' / ')}`,
    });
  }
  await sleep(randInt(60, 140));
  initializeScenario(scenarioId);
  notifyState();
  return getEngineContext();
}

export async function getEngineContext() {
  const meta = metaForCurrentScenario();
  const engine = activeEngine();
  const engines = state.engines.map(engineInfo);
  const active = engines.find((item) => item.id === (engine && engine.id)) || engines[0] || null;
  const failure = failureForEngine(engine);
  const dataset = state.datasets.get(state.activeEngineId);
  const counts = dataset ? countsOf(dataset) : zeroCounts();

  return {
    scenario: state.scenario,
    scenarioLabel: meta.label,
    scenarioDescription: meta.description,
    engineId: engine ? engine.id : null,
    engine: active,
    engines,
    capabilities: active ? { ...active.capabilities } : {},
    ready: !failure,
    mode: active && active.installed ? (active.rootless ? 'Rootless' : 'Rootful') : '—',
    socket: active ? active.socket : null,
    counts,
    error: failure
      ? { code: failure.code, message: failure.message, command: failure.command, details: failure.details }
      : null,
    notes: engine && engine.status === 'online'
      ? [
        `${active.name} ${active.version} · ${active.rootless ? 'rootless' : 'rootful'} · ${active.socket}`,
        `Compose ${active.composeVersion} 可用；统计与终端已启用。`,
      ]
      : [],
    settings: { composeWorkingDir: state.settings.composeWorkingDir },
    checkedAt: iso(Date.now()),
  };
}

export async function listEngines() {
  await waitRead();
  return state.engines.map(engineInfo);
}

export async function switchEngine(engineId) {
  await sleep(randInt(80, 160));
  const engine = state.engines.find((item) => item.id === engineId);
  if (!engine) {
    throw apiError('NOT_FOUND', `当前场景下不存在引擎 "${engineId}"。`, {
      details: `可用引擎：${state.engines.map((item) => item.id).join(' / ')}`,
    });
  }
  const failure = failureForEngine(engine);
  if (failure) throw apiError(failure.code, failure.message, failure);
  if (!state.datasets.has(engine.id)) {
    state.datasets.set(engine.id, engine.id === 'docker' ? seedDocker(false) : seedPodman());
  }
  state.activeEngineId = engine.id;
  notifyState();
  return getEngineContext();
}

export async function detectEngines() {
  await sleep(randInt(120, 260));
  const results = state.engines.map((engine) => ({
    engineId: engine.id,
    name: engine.name,
    kind: engine.kind,
    installed: engine.installed,
    reachable: engine.status === 'online',
    status: engine.status,
    version: engine.version,
    socket: engine.socket,
    cli: engine.kind === 'docker' ? '/usr/bin/docker' : '/usr/bin/podman',
    message: engine.message || (engine.status === 'online'
      ? `${engine.name} ${engine.version} 已就绪`
      : '无法连接'),
  }));
  const recommended = state.engines.find((engine) => engine.status === 'online');
  return {
    checkedAt: iso(Date.now()),
    platform: `linux/${state.engines[0] ? state.engines[0].arch : 'amd64'}`,
    host: 'godesk-desk',
    results,
    engines: state.engines.map(engineInfo),
    recommended: recommended ? recommended.id : null,
  };
}

export async function testConnection(config = {}) {
  await sleep(randInt(50, 140));
  const target = state.engines.find(
    (engine) => engine.id === (config.engineId || config.engine || state.activeEngineId),
  ) || activeEngine();
  if (!target) {
    return { ok: false, latencyMs: 3, version: null, message: '未检测到任何引擎。' };
  }
  const failure = failureForEngine(target);
  if (failure) {
    return { ok: false, latencyMs: randInt(4, 38), version: target.version, message: failure.message, code: failure.code };
  }
  return {
    ok: true,
    latencyMs: randInt(14, 88),
    version: `${target.version} (${target.apiVersion})`,
    message: `${target.name} 连接正常：${target.socket}`,
  };
}

export async function resetMockData() {
  await sleep(randInt(60, 150));
  const wasScenario = state.scenario;
  initializeScenario(wasScenario);
  notifyState();
}

export function subscribeState(fn) {
  if (typeof fn !== 'function') return () => {};
  state.listeners.add(fn);
  return () => {
    state.listeners.delete(fn);
  };
}

// ---------------------------------------------------------------------------
// 概览
// ---------------------------------------------------------------------------

export async function getOverview() {
  await waitRead();
  const dataset = requireDataset();
  const engine = activeEngine();
  const counts = countsOf(dataset);
  const resources = sampleResources(dataset);

  return {
    engine: engineInfo(engine),
    counts,
    resources,
    disk: diskOf(dataset),
    attentionContainers: attentionContainers(dataset),
  };
}

// ---------------------------------------------------------------------------
// 容器
// ---------------------------------------------------------------------------

export async function listContainers() {
  await waitRead();
  const dataset = requireDataset();
  return dataset.containers
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((c) => containerSummary(dataset, c));
}

export async function getContainer(id) {
  await waitRead();
  const dataset = requireDataset();
  const container = findContainer(dataset, id);
  const summary = containerSummary(dataset, container);
  const memPercent = container.memLimitBytes > 0
    ? round1((container.memUsedBytes / container.memLimitBytes) * 100)
    : 0;
  const runCommand = [
    `${binOf(dataset)} run -d --name ${container.name}`,
    container.restartPolicy ? `--restart ${container.restartPolicy}` : '',
    container.ports.map((p) => (p.publicPort ? `-p ${p.publicPort}:${p.privatePort}` : `-p ${p.privatePort}`)).join(' '),
    container.env.map((e) => `-e ${e.key}=***`).join(' '),
    container.mounts.map((m) => (m.type === 'volume' ? `-v ${m.name}:${m.destination}` : `-v ${m.source}:${m.destination}:${m.mode}`)).join(' '),
    container.compose ? '' : `--network ${(container.networks[0] || {}).name || 'bridge'}`,
    container.image,
  ].filter(Boolean).join(' \\\n  ');

  return {
    ...summary,
    command: container.command,
    entrypoint: container.entrypoint,
    imageId: container.imageId || '',
    env: container.env.map((item) => ({ ...item })),
    mounts: container.mounts.map((m) => ({ ...m })),
    networkAttachments: (container.networks || []).map((n) => ({ ...n, mac: n.mac || '' })),
    stats: {
      cpuPercent: round1(container.cpuPercent),
      memUsedBytes: container.memUsedBytes,
      memLimitBytes: container.memLimitBytes,
      memPercent,
      netRxBytes: container.netRxBytes,
      netTxBytes: container.netTxBytes,
      blockReadBytes: container.blockReadBytes,
      blockWriteBytes: container.blockWriteBytes,
      pids: container.pids,
      ts: iso(Date.now()),
    },
    logsPreview: generateLogs(container, 30).slice(-30),
    terminal: {
      cwd: container.cwd,
      user: container.user,
      shell: dataset.engine.kind === 'podman' ? 'bash' : 'sh',
    },
    startCommand: runCommand,
    compose: container.compose ? { ...container.compose } : null,
    pod: container.pod ? { ...container.pod } : null,
    quadlet: container.quadlet || null,
  };
}

function normalizeEnvInput(input) {
  const entries = [];
  if (!input) return entries;
  if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item === 'string') {
        const idx = item.indexOf('=');
        if (idx > 0) entries.push([item.slice(0, idx), item.slice(idx + 1)]);
      } else if (item && typeof item === 'object' && item.key) {
        entries.push([item.key, item.value == null ? '' : String(item.value)]);
      }
    }
  } else if (typeof input === 'object') {
    for (const [key, value] of Object.entries(input)) entries.push([key, value == null ? '' : String(value)]);
  }
  return entries.map(([key, value]) => ({ key, value, sensitive: isSensitiveEnvKey(key) }));
}

function normalizePortsInput(input) {
  if (!input) return [];
  const items = typeof input === 'string' ? input.split(/[,\n]/) : input;
  return (Array.isArray(items) ? items : [items])
    .map((item) => {
      if (typeof item === 'string') return parsePortMapping(item);
      if (item && typeof item === 'object') {
        const privatePort = Number(item.privatePort ?? item.containerPort ?? item.container);
        const publicPort = Number(item.publicPort ?? item.hostPort ?? item.host);
        return {
          ip: item.ip || '0.0.0.0',
          publicPort: Number.isFinite(publicPort) ? publicPort : null,
          privatePort: Number.isFinite(privatePort) ? privatePort : null,
          type: item.type || item.protocol || 'tcp',
        };
      }
      return null;
    })
    .filter((port) => port && Number.isFinite(port.privatePort));
}

function normalizeNetworksInput(input) {
  if (!input) return ['bridge'];
  const items = Array.isArray(input) ? input : String(input).split(/[,\s]+/);
  return items.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean);
}

export async function createContainer(payload = {}) {
  await waitWrite();
  const dataset = requireDataset();
  const name = String(payload.name || '').trim();
  if (!name) throw apiError('VALIDATION_ERROR', '容器名称不能为空。');
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) {
    throw apiError('VALIDATION_ERROR', `容器名称 "${name}" 不合法：仅允许字母、数字、下划线与连字符。`);
  }
  if (dataset.containers.some((c) => c.name === name)) {
    throw apiError('VALIDATION_ERROR', `容器名称 "${name}" 已存在。`, {
      command: `${binOf(dataset)} rm ${name}`,
    });
  }
  const image = String(payload.image || '').trim();
  if (!image) throw apiError('VALIDATION_ERROR', '必须提供镜像名称。');

  const networks = normalizeNetworksInput(payload.networks || (dataset.engine.kind === 'podman' ? 'podman' : 'bridge'));
  for (const networkName of networks) {
    if (!dataset.networks.some((n) => n.name === networkName)) {
      throw apiError('NOT_FOUND', `网络 ${networkName} 不存在。`, {
        command: `${binOf(dataset)} network create ${networkName}`,
      });
    }
  }

  if (!dataset.images.some((img) => (img.repoTags || []).includes(image))) {
    addImage(dataset, { tags: [image], sizeMB: randInt(40, 320), createdDaysAgo: 0, seed: `${name}:${Date.now()}` });
  }

  const container = addContainer(dataset, {
    name,
    image,
    role: 'generic',
    state: 'running',
    command: payload.command || '/bin/sh',
    ports: normalizePortsInput(payload.ports),
    networks: networks.map((networkName, index) => {
      const network = dataset.networks.find((n) => n.name === networkName);
      return {
        name: networkName,
        ip: network && network.subnet ? network.subnet.replace(/\.0\/.*$/, `.${index + 2}`) : null,
        gateway: network ? network.gateway : null,
        mac: macFor(`${name}:${networkName}`),
      };
    }),
    mounts: (Array.isArray(payload.volumes) ? payload.volumes : []).map((item) => {
      if (typeof item === 'string') {
        const [source, destination, mode] = item.split(':');
        if (dataset.volumes.some((v) => v.name === source)) {
          return { type: 'volume', name: source, destination: destination || '/data', mode: mode || 'rw' };
        }
        return { type: 'bind', source, destination: destination || '', mode: mode || 'rw' };
      }
      return {
        type: item.type || 'volume',
        name: item.name,
        source: item.source,
        destination: item.destination || '',
        mode: item.mode || 'rw',
      };
    }),
    env: Object.fromEntries(normalizeEnvInput(payload.env).map((e) => [e.key, e.value])),
    labels: payload.labels || {},
    restartPolicy: payload.restartPolicy || 'no',
    createdDaysAgo: 0,
    startedHoursAgo: 0,
    cwd: '/',
    cpuPercent: round1(Math.random() * 2 + 0.2),
    memUsedBytes: mb(randInt(12, 60)),
    sizeMB: 4,
  });
  container.imageId = (dataset.images.find((img) => (img.repoTags || []).includes(image)) || {}).id || null;
  return getContainer(container.id);
}

function applyContainerAction(dataset, container, action) {
  const bin = binOf(dataset);
  switch (action) {
    case 'start': {
      if (container.state === 'running') {
        throw apiError('VALIDATION_ERROR', `容器 ${container.name} 已在运行。`);
      }
      container.state = 'running';
      container.startedAtMs = Date.now();
      container.exitCode = null;
      container.cpuPercent = container.cpuBase || 0.4;
      container.memUsedBytes = container.memUsedBytes || mb(24);
      container.health = container.health === 'unhealthy' ? 'starting' : container.health;
      return;
    }
    case 'stop': {
      if (container.state === 'exited') {
        throw apiError('VALIDATION_ERROR', `容器 ${container.name} 已处于停止状态。`);
      }
      container.state = 'exited';
      container.exitCode = 0;
      container.startedAtMs = null;
      container.cpuPercent = 0;
      container.memUsedBytes = 0;
      container.health = null;
      return;
    }
    case 'restart': {
      container.state = 'running';
      container.startedAtMs = Date.now();
      container.exitCode = null;
      container.health = container.health === 'unhealthy' ? 'starting' : container.health;
      return;
    }
    case 'pause': {
      if (container.state !== 'running') {
        throw apiError('VALIDATION_ERROR', `只有运行中的容器才能暂停（当前：${container.state}）。`);
      }
      container.state = 'paused';
      container.cpuPercent = 0;
      return;
    }
    case 'unpause': {
      if (container.state !== 'paused') {
        throw apiError('VALIDATION_ERROR', `容器 ${container.name} 未处于暂停状态。`);
      }
      container.state = 'running';
      container.startedAtMs = container.startedAtMs || Date.now();
      return;
    }
    default:
      throw apiError('VALIDATION_ERROR', `不支持的操作 "${action}"。`, {
        command: `${bin} start|stop|restart|pause|unpause ${container.name}`,
      });
  }
}

export async function containerAction(id, action) {
  await waitWrite();
  const dataset = requireDataset();
  const container = findContainer(dataset, id);
  applyContainerAction(dataset, container, action);
  return { ok: true, id: container.id, name: container.name, action, state: container.state };
}

export async function batchContainerAction(ids, action) {
  await waitWrite();
  const dataset = requireDataset();
  if (!Array.isArray(ids) || ids.length === 0) {
    throw apiError('VALIDATION_ERROR', '批量操作需要至少一个容器。');
  }
  if (!['start', 'stop', 'restart', 'remove'].includes(action)) {
    throw apiError('VALIDATION_ERROR', `不支持的批量操作 "${action}"。`);
  }
  const results = [];
  for (const ref of ids) {
    try {
      const container = findContainer(dataset, ref);
      if (action === 'remove') {
        const index = dataset.containers.indexOf(container);
        dataset.containers.splice(index, 1);
        results.push({ ok: true, id: container.id, name: container.name, action });
      } else {
        applyContainerAction(dataset, container, action);
        results.push({ ok: true, id: container.id, name: container.name, action, state: container.state });
      }
    } catch (err) {
      results.push({ ok: false, id: ref, name: String(ref), error: err.message, code: err.code || 'ERROR' });
    }
  }
  const succeeded = results.filter((r) => r.ok).length;
  return {
    ok: succeeded === results.length,
    action,
    requested: ids.length,
    succeeded,
    failed: results.length - succeeded,
    results,
  };
}

export async function removeContainer(id, options = {}) {
  await waitWrite();
  const dataset = requireDataset();
  const container = findContainer(dataset, id);
  const force = Boolean(options.force);

  if (!force && (container.state === 'running' || container.state === 'paused' || container.state === 'restarting')) {
    throw apiError('IN_USE', `容器 ${container.name} 正在运行，未强制删除。`, {
      details: `当前状态：${container.state}。请先停止，或勾选「强制删除」。`,
      command: `${binOf(dataset)} rm -f ${container.name}`,
    });
  }

  const index = dataset.containers.indexOf(container);
  dataset.containers.splice(index, 1);

  if (options.removeVolumes) {
    for (const mount of container.mounts || []) {
      if (mount.type !== 'volume' || !mount.name) continue;
      const stillUsed = dataset.containers.some((c) => (c.mounts || []).some((m) => m.type === 'volume' && m.name === mount.name));
      if (!stillUsed) {
        dataset.volumes = dataset.volumes.filter((v) => v.name !== mount.name);
      }
    }
  }

  if (container.pod) {
    const pod = dataset.pods.find((p) => p.name === container.pod.name);
    if (pod && dataset.containers.filter((c) => c.pod && c.pod.name === pod.name).length === 0) {
      dataset.pods = dataset.pods.filter((p) => p.name !== pod.name);
    }
  }

  return { ok: true, removed: true, id: container.id, name: container.name };
}

export async function pruneContainers() {
  await waitWrite();
  const dataset = requireDataset();
  const removable = dataset.containers.filter(
    (c) => c.state === 'exited' || c.state === 'created' || c.state === 'dead',
  );
  const reclaimedBytes = removable.reduce((sum, c) => sum + c.sizeBytes, 0);
  dataset.containers = dataset.containers.filter(
    (c) => !(c.state === 'exited' || c.state === 'created' || c.state === 'dead'),
  );
  dataset.pods = dataset.pods.filter((pod) => dataset.containers.some((c) => c.pod && c.pod.name === pod.name));
  return {
    removedCount: removable.length,
    reclaimedBytes,
    removedNames: removable.map((c) => c.name),
    message: `已删除 ${removable.length} 个已停止容器。`,
  };
}

export async function getContainerStats(id) {
  await waitRead();
  const dataset = requireDataset();
  const container = findContainer(dataset, id);
  const rnd = rngFor(`${container.id}:${Math.floor(Date.now() / 1000)}`);
  const cpu = container.state === 'running' ? round1((container.cpuBase || 0.4) * (0.85 + rnd() * 0.5)) : 0;
  const memPercent = container.memLimitBytes > 0 ? round1((container.memUsedBytes / container.memLimitBytes) * 100) : 0;
  const history = [];
  for (let i = 19; i >= 0; i -= 1) {
    history.push({
      ts: Date.now() - i * 2000,
      cpu: Math.max(0, round1(cpu * (0.7 + rnd() * 0.6))),
      mem: Math.max(0, round1(memPercent * (0.96 + rnd() * 0.08))),
    });
  }
  return {
    id: container.id,
    name: container.name,
    state: container.state,
    cpuPercent: cpu,
    memUsedBytes: container.memUsedBytes,
    memLimitBytes: container.memLimitBytes,
    memPercent,
    netRxBytes: container.netRxBytes,
    netTxBytes: container.netTxBytes,
    blockReadBytes: container.blockReadBytes,
    blockWriteBytes: container.blockWriteBytes,
    pids: container.pids,
    ts: iso(Date.now()),
    history,
  };
}

// ---------------------------------------------------------------------------
// 日志
// ---------------------------------------------------------------------------

const LOG_PROFILES = {
  caddy: [
    ['info', 'stdout', '{"level":"info","logger":"http.log.access","msg":"handled request","remote_ip":"{ip}","method":"GET","uri":"/","status":200,"duration":0.{ms}}'],
    ['info', 'stdout', '{"level":"info","logger":"http.log.access","msg":"handled request","remote_ip":"{ip}","method":"GET","uri":"/assets/app.{ms}.js","status":200,"duration":0.0012}'],
    ['warn', 'stdout', '{"level":"warn","logger":"http.reverse_proxy","msg":"upstream took longer than expected","upstream":"immich-server:2283","duration":2.{ms}}'],
    ['info', 'stdout', '{"level":"info","logger":"tls.obtain","msg":"certificate obtained successfully","identifier":"edge.example.com","issuer":"acme-v02"}'],
    ['info', 'stdout', '{"level":"info","logger":"http.log.access","msg":"handled request","remote_ip":"{ip}","method":"POST","uri":"/api/upload","status":201,"duration":0.{ms}}'],
  ],
  postgres: [
    ['info', 'stdout', '2026-11-27 14:1{ms}:12.331 UTC [42] LOG:  checkpoint starting: time'],
    ['info', 'stdout', '2026-11-27 14:1{ms}:12.518 UTC [42] LOG:  checkpoint complete: wrote 21 buffers (0.1%); 0 WAL file(s) added'],
    ['info', 'stdout', '2026-11-27 14:1{ms}:40.117 UTC [128] LOG:  duration: 12.482 ms  statement: SELECT count(*) FROM "asset"'],
    ['warn', 'stderr', '2026-11-27 14:1{ms}:52.004 UTC [96] WARNING:  database "godesk" has high connection usage (94/120)'],
    ['info', 'stdout', '2026-11-27 14:1{ms}:03.900 UTC [42] LOG:  automatic vacuum of table "godesk.public.asset": index scans: 1'],
  ],
  redis: [
    ['info', 'stdout', '1:M 27 Nov 2026 14:1{ms}:02.114 * Background saving started by pid 812'],
    ['info', 'stdout', '812:C 27 Nov 2026 14:1{ms}:02.377 * DB saved on disk'],
    ['info', 'stdout', '812:C 27 Nov 2026 14:1{ms}:02.381 * RDB: 12 MB of memory used by copy-on-write'],
    ['info', 'stdout', '1:M 27 Nov 2026 14:1{ms}:02.402 * Background saving terminated with success'],
    ['warn', 'stdout', '1:M 27 Nov 2026 14:1{ms}:31.008 # Reached maxmemory, evicting key "session:{ms}"'],
  ],
  gitea: [
    ['info', 'stdout', '2026/11/27 14:1{ms}:04 [INFO] [6f2c1a9] Router: completed GET /api/v1/repos/ezios/homelab for 192.168.1.{ms}:0, 200 OK in 18.2ms'],
    ['info', 'stdout', '2026/11/27 14:1{ms}:11 [INFO] [6f2c1a9] Cron: running job: update_mirrors'],
    ['info', 'stdout', '2026/11/27 14:1{ms}:27 [INFO] [6f2c1a9] Cron: update_mirrors completed, 3 mirrors checked'],
    ['warn', 'stdout', '2026/11/27 14:1{ms}:33 [WARN] [6f2c1a9] SSH: public key auth failed for user "deploy" from 192.168.1.{ms}'],
    ['info', 'stdout', '2026/11/27 14:1{ms}:48 [INFO] [6f2c1a9] Router: completed POST /api/v1/repos/migrate for 192.168.1.{ms}:0, 201 Created in 842ms'],
  ],
  immich: [
    ['info', 'stdout', '[Nest] 1{ms}  - 11/27/2026, 2:1{ms}:04 PM     LOG [MicroservicesService] Starting microservices bootstrap'],
    ['info', 'stdout', '[Nest] 1{ms}  - 11/27/2026, 2:1{ms}:09 PM     LOG [AssetService] Generating thumbnail for asset 8f2c-{ms}'],
    ['info', 'stdout', '[Nest] 1{ms}  - 11/27/2026, 2:1{ms}:18 PM     LOG [MediaService] Transcoding video 4d1a-{ms} (h264 -> h265)'],
    ['warn', 'stdout', '[Nest] 1{ms}  - 11/27/2026, 2:1{ms}:22 PM     WARN [JobService] Job queue "thumbnail" is backlogged (128 pending)'],
    ['info', 'stdout', '[Nest] 1{ms}  - 11/27/2026, 2:1{ms}:37 PM     LOG [AssetService] Indexed 42 new assets from /upload/library'],
  ],
  'immich-ml': [
    ['info', 'stdout', 'INFO:     Started server process [1]'],
    ['info', 'stdout', 'INFO:     Uvicorn running on http://0.0.0.0:3003 (Press CTRL+C to quit)'],
    ['info', 'stdout', 'INFO:     10.89.0.{ms}:51234 - "POST /predict HTTP/1.1" 200 OK'],
    ['info', 'stdout', 'INFO:     Loading model "buffalo_l" into memory (session {ms})'],
    ['warn', 'stdout', 'WARNING:  inference took 2.{ms}s for batch of 4 faces'],
  ],
  homeassistant: [
    ['info', 'stdout', '2026-11-27 14:1{ms}:02.114 INFO (MainThread) [homeassistant.bootstrap] Home Assistant initialized in 4.21s'],
    ['info', 'stdout', '2026-11-27 14:1{ms}:12.441 INFO (MainThread) [homeassistant.components.zha] Zigbee network is up (channel 15)'],
    ['info', 'stdout', '2026-11-27 14:1{ms}:30.882 INFO (SyncWorker_2) [homeassistant.components.mqtt] Connected to broker at 192.168.1.{ms}:1883'],
    ['warn', 'stdout', '2026-11-27 14:1{ms}:44.019 WARNING (MainThread) [homeassistant.helpers.entity] Entity sensor.zigbee_{ms} is unavailable'],
    ['info', 'stdout', '2026-11-27 14:1{ms}:58.201 INFO (MainThread) [homeassistant.components.automation] Automation "夜间灯光" triggered by time'],
  ],
  backup: [
    ['info', 'stdout', 'repository 8f2c9a1e opened (version 2, compression level auto)'],
    ['info', 'stdout', 'using parent snapshot 41ab{ms}'],
    ['info', 'stdout', 'Files:          12 new,     4 changed, 20841 unmodified'],
    ['info', 'stdout', 'Dirs:            0 new,     0 changed,    96 unmodified'],
    ['info', 'stdout', 'Added to the repository: 128.4 MiB (42.1 MiB stored)'],
    ['info', 'stdout', 'snapshot 8f2c9a1e saved'],
  ],
  agent: [
    ['info', 'stdout', 'ts=2026-11-27T06:1{ms}:02.114Z level=info msg="starting agent" mode=flow'],
    ['info', 'stdout', 'ts=2026-11-27T06:1{ms}:09.882Z level=info msg="reloaded configuration" component=prometheus.remote_write'],
    ['warn', 'stderr', 'ts=2026-11-27T06:1{ms}:22.401Z level=warn msg="remote write failed, retrying" url=http://192.168.1.12:8428/api/v1/write err="context deadline exceeded"'],
    ['error', 'stderr', 'ts=2026-11-27T06:1{ms}:41.008Z level=error msg="scrape target down" target=node-exporter:9100'],
    ['warn', 'stderr', 'ts=2026-11-27T06:1{ms}:59.310Z level=warn msg="remote write failed, retrying" err="connection refused"'],
  ],
  legacy: [
    ['info', 'stdout', '{"level":"info","msg":"legacy-api starting","port":8080,"pid":1}'],
    ['info', 'stdout', '{"level":"info","msg":"connected to postgres-main:5432","db":"godesk"}'],
    ['warn', 'stdout', '{"level":"warn","msg":"cache backend unavailable, falling back to memory"}'],
    ['error', 'stderr', '{"level":"error","msg":"memory limit exceeded: allocation of 512 MiB failed"}'],
    ['error', 'stderr', 'fatal error: runtime: out of memory'],
  ],
  nginx: [
    ['info', 'stderr', '2026/11/27 14:1{ms}:02 [notice] 1#1: nginx/1.27.0'],
    ['info', 'stderr', '2026/11/27 14:1{ms}:02 [notice] 1#1: built by gcc 13.2.1 20231014 (Alpine 3.20.3)'],
    ['info', 'stdout', '192.168.1.{ms} - - [27/Nov/2026:14:1{ms}:09 +0800] "GET / HTTP/1.1" 200 612 "-" "curl/8.8.0"'],
    ['info', 'stdout', '192.168.1.{ms} - - [27/Nov/2026:14:1{ms}:16 +0800] "GET /favicon.ico HTTP/1.1" 404 153 "-" "Mozilla/5.0"'],
    ['info', 'stdout', '192.168.1.{ms} - - [27/Nov/2026:14:1{ms}:33 +0800] "POST /api/echo HTTP/1.1" 200 88 "-" "curl/8.8.0"'],
  ],
  grafana: [
    ['info', 'stdout', 'logger=ngalert.scheduler level=info msg="Scheduler started" version=11.3.1'],
    ['info', 'stdout', 'logger=context userId=1 orgId=1 level=info msg="Request Completed" method=GET path=/api/dashboards/uid/homelab status=200'],
    ['info', 'stdout', 'logger=cleanup level=info msg="Completed cleanup jobs" duration=42ms'],
    ['warn', 'stdout', 'logger=plugin.pluginManager level=warn msg="plugin signature validation skipped" pluginId=grafana-clock-panel'],
  ],
  infra: [
    ['info', 'stdout', 'pause: starting'],
    ['debug', 'stdout', 'pause: reaping child processes'],
  ],
  generic: [
    ['info', 'stdout', 'container started'],
    ['info', 'stdout', 'health check passed'],
    ['info', 'stdout', 'serving requests'],
  ],
};

function pickFrom(rnd, values) {
  return values[Math.floor(rnd() * values.length)];
}

function fillLogTemplate(template, rnd, container) {
  return template
    .replace(/{ip}/g, `192.168.1.${randInt(2, 250)}`)
    .replace(/{ms}/g, String(randInt(10, 99)).padStart(2, '0'))
    .replace(/{user}/g, container.name)
    .replace(/{path}/g, pickFrom(rnd, ['/', '/api/health', '/assets/app.js', '/login']));
}

function generateLogs(container, count) {
  const profile = LOG_PROFILES[container.role] || LOG_PROFILES.generic;
  const rnd = mulberry32(hashString(`${container.id}:logs`));
  const now = Date.now();
  const safeCount = Math.max(1, Math.min(2000, count));
  const gap = Math.min(9000, Math.max(900, Math.floor(240000 / safeCount)));
  const start = now - safeCount * gap;
  const lines = [];

  for (let i = 0; i < safeCount; i += 1) {
    const template = profile[Math.floor(rnd() * profile.length)];
    const ts = start + i * gap + Math.floor(rnd() * 400);
    lines.push({
      seq: i + 1,
      ts: iso(Math.min(ts, now)),
      level: container.state === 'exited' && i > safeCount - 3 ? 'error' : template[0],
      stream: template[1],
      message: fillLogTemplate(template[2], rnd, container),
    });
  }

  if (container.state === 'exited') {
    const last = lines[lines.length - 1];
    if (container.exitCode === 137) {
      last.level = 'error';
      last.stream = 'stderr';
      last.message = 'SIGKILL received (exit 137) — container killed, likely OOM';
    } else {
      last.level = 'info';
      last.message = `exit status ${container.exitCode === null ? 0 : container.exitCode}`;
    }
  }
  return lines;
}

export async function getContainerLogs(id, options = {}) {
  await waitRead();
  const dataset = requireDataset();
  const container = findContainer(dataset, id);
  const tail = Number.isFinite(Number(options.tail)) && Number(options.tail) > 0
    ? Math.min(2000, Math.trunc(Number(options.tail)))
    : 200;
  let lines = generateLogs(container, Math.max(tail, 80));
  if (options.search) {
    const query = String(options.search).toLowerCase();
    lines = lines.filter((line) => line.message.toLowerCase().includes(query));
  }
  if (lines.length > tail) lines = lines.slice(-tail);
  return {
    lines,
    container: container.name,
    tail,
    timestamps: Boolean(options.timestamps),
    search: options.search || '',
  };
}

export function streamContainerLogs(id, onLine) {
  const dataset = requireDataset();
  const container = findContainer(dataset, id);
  if (container.state !== 'running' && container.state !== 'paused') {
    throw apiError('VALIDATION_ERROR', `容器 ${container.name} 未运行，无法跟随日志。`);
  }

  const profile = LOG_PROFILES[container.role] || LOG_PROFILES.generic;
  const rnd = mulberry32(hashString(`${container.id}:stream:${Date.now()}`));
  let stopped = false;
  let seq = 0;

  const timer = setInterval(() => {
    if (stopped) return;
    seq += 1;
    const template = profile[Math.floor(rnd() * profile.length)];
    const line = {
      seq,
      ts: iso(Date.now()),
      level: template[0],
      stream: template[1],
      message: fillLogTemplate(template[2], rnd, container),
      follow: true,
    };
    safeCall(onLine, line);
  }, 1500);

  return function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
  };
}

// ---------------------------------------------------------------------------
// 容器终端
// ---------------------------------------------------------------------------

function tokenizeCommand(input) {
  const tokens = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ' ' || ch === '\t') {
      if (current) { tokens.push(current); current = ''; }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

function normalizePath(base, target) {
  let path = target;
  if (!path.startsWith('/')) {
    path = `${base === '/' ? '' : base}/${path}`;
  }
  const parts = path.split('/');
  const stack = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') { if (stack.length) stack.pop(); continue; }
    stack.push(part);
  }
  return `/${stack.join('/')}`;
}

function containerDistro(container) {
  switch (container.role) {
    case 'immich':
    case 'legacy':
      return 'debian';
    case 'homeassistant':
      return 'debian';
    default:
      return 'alpine';
  }
}

function osReleaseText(container) {
  if (containerDistro(container) === 'debian') {
    return [
      'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"',
      'NAME="Debian GNU/Linux"',
      'VERSION_ID="12"',
      'VERSION="12 (bookworm)"',
      'VERSION_CODENAME=bookworm',
      'ID=debian',
      'HOME_URL="https://www.debian.org/"',
    ].join('\n');
  }
  return [
    'NAME="Alpine Linux"',
    'ID=alpine',
    'VERSION_ID=3.20.3',
    'PRETTY_NAME="Alpine Linux v3.20"',
    'HOME_URL="https://alpinelinux.org/"',
  ].join('\n');
}

const CWD_LISTINGS = {
  '/': ['bin', 'dev', 'etc', 'home', 'lib', 'media', 'mnt', 'opt', 'proc', 'root', 'run', 'sbin', 'srv', 'sys', 'tmp', 'usr', 'var'],
  '/etc': ['caddy', 'hostname', 'hosts', 'mime.types', 'nginx', 'os-release', 'passwd', 'resolv.conf', 'shadow'],
  '/etc/caddy': ['Caddyfile'],
  '/etc/nginx': ['conf.d', 'mime.types', 'nginx.conf'],
  '/app': ['config.json', 'legacy-api', 'logs', 'static'],
  '/usr/src/app': ['dist', 'node_modules', 'package.json', 'start.sh', 'upload'],
  '/usr/share/grafana': ['bin', 'conf', 'public', 'VERSION'],
  '/var/log': ['caddy.log', 'messages'],
  '/data': ['caddy', 'certificates', 'redis.pid'],
  '/var/lib/postgresql/data': ['base', 'global', 'pg_hba.conf', 'pg_wal', 'postgresql.conf'],
  '/var/lib/gitea': ['custom', 'data', 'log', 'repositories'],
  '/var/lib/grafana': ['grafana.db', 'plugins', 'provisioning'],
  '/config': ['automations.yaml', 'configuration.yaml', 'home-assistant.log', 'scripts.yaml'],
  '/home': ['wangjian'],
};

function permissionsFor(name) {
  const dirs = new Set(['bin', 'dev', 'etc', 'home', 'lib', 'media', 'mnt', 'opt', 'proc', 'root', 'run', 'sbin', 'srv', 'sys', 'tmp', 'usr', 'var', 'conf.d', 'dist', 'node_modules', 'plugins', 'provisioning', 'static', 'logs']);
  return dirs.has(name) ? 'drwxr-xr-x' : '-rw-r--r--';
}

function fileSizeFor(name) {
  return 4096 + hashString(name) % 8192;
}

function listDirectory(container, path, long) {
  const entries = CWD_LISTINGS[path];
  if (!entries) return null;
  if (!long) return entries.map((entry) => entry).join('\n');
  const rnd = rngFor(`${container.id}:${path}`);
  const lines = [`total ${entries.length * 4}`];
  const date = 'Nov 27 14:0' + randInt(1, 9);
  for (const entry of entries) {
    const isDir = permissionsFor(entry).startsWith('d');
    lines.push([
      permissionsFor(entry),
      isDir ? '2' : '1',
      container.user === 'root' ? 'root' : container.user,
      container.user === 'root' ? 'root' : container.user,
      isDir ? '4096' : String(Math.floor(rnd() * 90000) + 512),
      date,
      entry,
    ].join(' '));
  }
  return lines.join('\n');
}

const SAMPLE_FILES = {
  '/etc/hostname': (c) => shortId(c.id, 12),
  '/etc/hosts': () => '127.0.0.1\tlocalhost\n::1\tlocalhost ip6-localhost ip6-loopback\n172.29.0.2\tgitea\n172.29.0.3\tpostgres-main',
  '/etc/os-release': (c) => osReleaseText(c),
  '/etc/caddy/Caddyfile': () => ':80 {\n\trespond "It works!"\n}\n\nhttps://edge.example.com {\n\treverse_proxy immich-server:2283\n}',
  '/app/config.json': () => JSON.stringify({ port: 8080, database: 'postgres-main', logLevel: 'info' }, null, 2),
  '/usr/src/app/package.json': () => JSON.stringify({ name: 'immich-server', version: '1.118.2', scripts: { start: 'node dist/main.js' } }, null, 2),
  '/etc/nginx/nginx.conf': () => 'user  nginx;\nworker_processes  auto;\nevents { worker_connections 1024; }\nhttp {\n  include /etc/nginx/mime.types;\n  server {\n    listen 80;\n    root /usr/share/nginx/html;\n  }\n}',
  '/config/configuration.yaml': () => 'default_config:\nfrontend:\nhttp:\n  server_port: 8123',
};

function containerProcesses(container) {
  const rows = [{ pid: 1, ppid: 0, user: container.user, cpu: container.cpuPercent, mem: 0.6, cmd: container.command }];
  const extras = {
    caddy: [['caddy', 'caddy process']],
    postgres: [['postgres: checkpointer', ''], ['postgres: walwriter', ''], ['postgres: autovacuum launcher', '']],
    redis: [['redis-server', '']],
    gitea: [['/usr/local/bin/gitea (manager)', '']],
    immich: [['node /usr/src/app/dist/main.js', '']],
    'immich-ml': [['python3 -m immich_ml (worker 1)', ''], ['python3 -m immich_ml (worker 2)', '']],
    homeassistant: [['python3 -m homeassistant', '']],
    agent: [['/bin/agent (wal reader)', '']],
    legacy: [['/app/legacy-api (old)', '']],
    nginx: [['nginx: worker process', '']],
    grafana: [['grafana server', '']],
  };
  const list = extras[container.role] || [];
  let pid = 7;
  for (const [cmd] of list) {
    pid += 1;
    rows.push({ pid, ppid: pid === 8 ? 1 : 7, user: container.user, cpu: round1(container.cpuPercent / (list.length + 2)), mem: 0.4, cmd });
  }
  return rows;
}

function dfOutput(container) {
  const role = container.role;
  const total = role === 'immich' || role === 'immich-ml' ? '120G' : '64G';
  const used = role === 'immich' || role === 'immich-ml' ? '88G' : '23G';
  const avail = role === 'immich' || role === 'immich-ml' ? '32G' : '41G';
  const pct = role === 'immich' || role === 'immich-ml' ? '73%' : '36%';
  const lines = [
    'Filesystem      Size  Used Avail Use% Mounted on',
    `overlay          ${total}  ${used}  ${avail}  ${pct} /`,
    'tmpfs            64M     0   64M   0% /dev',
    'shm              64M     0   64M   0% /dev/shm',
  ];
  if (role === 'immich') lines.push('/dev/sdb1       931G  612G  319G  66% /usr/src/app/upload');
  if (role === 'homeassistant') lines.push('/dev/mmcblk0p8  118G   44G   74G  38% /config');
  return lines.join('\n');
}

function freeOutput(container) {
  const totalGiB = container.memLimitBytes / GB;
  const usedGiB = container.memUsedBytes / GB;
  const freeGiB = Math.max(0.1, totalGiB - usedGiB - totalGiB * 0.12);
  const cacheGiB = totalGiB * 0.12;
  return [
    '               total        used        free      shared  buff/cache   available',
    `Mem:         ${totalGiB.toFixed(2)}Gi  ${usedGiB.toFixed(2)}Gi  ${freeGiB.toFixed(2)}Gi       4.0Mi  ${cacheGiB.toFixed(2)}Gi  ${(freeGiB + cacheGiB).toFixed(2)}Gi`,
    'Swap:             0B          0B          0B',
  ].join('\n');
}

function topOutput(container) {
  const now = new Date();
  const time = `${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}`;
  const uptime = fmtUptime(containerUptimeSeconds(container));
  const procs = containerProcesses(container);
  const running = 1;
  const sleeping = Math.max(0, procs.length - 1);
  return [
    `top - ${time} up ${uptime},  0 users,  load average: 0.14, 0.09, 0.08`,
    `Tasks:   ${procs.length} total,   ${running} running,   ${sleeping} sleeping,   0 stopped,   0 zombie`,
    '%Cpu(s):  2.1 us,  0.7 sy,  0.0 ni, 96.9 id,  0.3 wa',
    `MiB Mem : ${(container.memLimitBytes / MB).toFixed(1)} total, ${(container.memUsedBytes / MB).toFixed(1)} used`,
    '',
    '  PID USER      PR  NI    VIRT    RES    SHR S  %CPU  %MEM     TIME+ COMMAND',
    ...procs.map((proc) => [
      String(proc.pid).padStart(6),
      proc.user.padEnd(9),
      '20',
      ' 0',
      `${Math.round(120 + proc.pid * 7)}m`,
      `${Math.round(8 + proc.mem * 40)}m`,
      '4m',
      'S',
      proc.cpu.toFixed(1),
      proc.mem.toFixed(1),
      `0:0${proc.pid % 9}.${proc.pid % 7}1`,
      proc.cmd,
    ].join(' ')),
    '',
  ].join('\n');
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function runTerminal(container, dataset, shell, rawCommand) {
  const tokens = tokenizeCommand(rawCommand);
  const command = tokens[0] || '';
  const args = tokens.slice(1);
  const ok = (output) => ({ output, cwd: container.cwd, exitCode: 0 });
  const fail = (output, exitCode = 1) => ({ output, cwd: container.cwd, exitCode });
  const hostName = shortId(container.id, 12);

  if (!command) return ok('');

  switch (command) {
    case 'help':
      return ok([
        '支持的命令：',
        '  help                     显示帮助',
        '  pwd | ls [-la] [dir]     工作目录 / 列目录',
        '  cd <dir>                 切换目录',
        '  ps | ps aux              进程列表',
        '  env | id | whoami        环境变量 / 身份',
        '  uname -a | hostname      内核与主机名',
        '  df -h | free -h          磁盘 / 内存',
        '  cat <file>               查看文件',
        '  top                      资源快照',
        '  date | clear | exit      时间 / 清屏 / 退出',
      ].join('\n'));
    case 'pwd':
      return ok(container.cwd);
    case 'ls': {
      const long = args.some((arg) => /^-/.test(arg) && arg.includes('l'));
      const targetArg = args.find((arg) => !arg.startsWith('-'));
      const path = targetArg ? normalizePath(container.cwd, targetArg) : container.cwd;
      const listing = listDirectory(container, path, long);
      if (listing === null) {
        return fail(`ls: ${path}: No such file or directory`, 1);
      }
      return ok(listing);
    }
    case 'cd': {
      const targetArg = args[0];
      if (!targetArg || targetArg === '~') {
        container.cwd = '/';
        return ok('');
      }
      const path = normalizePath(container.cwd, targetArg);
      if (!listDirectory(container, path, false)) {
        return fail(`${shell}: cd: ${path}: No such file or directory`, 1);
      }
      container.cwd = path;
      return ok('');
    }
    case 'ps': {
      const procs = containerProcesses(container);
      if (args.includes('aux')) {
        const header = 'USER       PID %CPU %MEM    VSZ   RSS TTY      STAT START   TIME COMMAND';
        const rows = procs.map((proc) => [
          proc.user.padEnd(9),
          String(proc.pid).padStart(5),
          proc.cpu.toFixed(1).padStart(4),
          proc.mem.toFixed(1).padStart(4),
          '142m'.padStart(6),
          '12m'.padStart(5),
          '?'.padStart(3),
          'Ss'.padStart(8),
          '14:02',
          '0:12',
          proc.cmd,
        ].join(' '));
        return ok([header, ...rows].join('\n'));
      }
      const header = '    PID TTY          TIME CMD';
      const rows = procs.map((proc) => `${String(proc.pid).padStart(7)} ?        00:00:0${proc.pid % 9} ${proc.cmd.split(' ')[0]}`);
      return ok([header, ...rows].join('\n'));
    }
    case 'env':
      return ok(container.env.map((item) => `${item.key}=${item.value}`).join('\n'));
    case 'id': {
      const user = container.user === 'root' ? 'root' : container.user;
      const uid = container.user === 'root' ? 0 : 70;
      return ok(`uid=${uid}(${user}) gid=${uid}(${user}) groups=${uid}(${user})`);
    }
    case 'whoami':
      return ok(container.user);
    case 'hostname':
      return ok(hostName);
    case 'uname':
      return ok(`Linux ${hostName} ${dataset.engine.kernel} #1 SMP ${dataset.engine.platform} GNU/Linux`);
    case 'date':
      return ok(new Date().toString());
    case 'df':
      if (args.includes('-h')) return ok(dfOutput(container));
      return ok('Filesystem     1K-blocks     Used Available Use% Mounted on\noverlay          67108864 24117248  42991616  36% /');
    case 'free':
      if (args.includes('-h') || args.includes('-m')) return ok(freeOutput(container));
      return ok(freeOutput(container));
    case 'cat': {
      const targetArg = args[0];
      if (!targetArg) return ok('');
      const path = normalizePath(container.cwd, targetArg);
      const producer = SAMPLE_FILES[path];
      if (!producer) return fail(`cat: ${path}: No such file or directory`, 1);
      return ok(producer(container));
    }
    case 'top':
      return ok(topOutput(container));
    case 'clear':
      return { output: '', cwd: container.cwd, exitCode: 0, cleared: true };
    case 'exit':
      return { output: '', cwd: container.cwd, exitCode: 0, closed: true };
    default:
      return fail(`${shell}: ${command}: not found`, 127);
  }
}

export async function execTerminalCommand(id, shell, cmd) {
  await sleep(randInt(90, 180));
  const dataset = requireDataset();
  const container = findContainer(dataset, id);
  if (container.state !== 'running' && container.state !== 'paused') {
    throw apiError('VALIDATION_ERROR', `容器 ${container.name} 未运行，无法打开终端。`, {
      command: `${binOf(dataset)} start ${container.name}`,
    });
  }
  const shellName = ['sh', 'bash', 'ash', 'zsh'].includes(String(shell)) ? String(shell) : 'sh';
  return runTerminal(container, dataset, shellName, String(cmd == null ? '' : cmd));
}

// ---------------------------------------------------------------------------
// Compose
// ---------------------------------------------------------------------------

export async function listComposeProjects() {
  await waitRead();
  const dataset = requireDataset();
  return dataset.projects.map((project) => projectSummary(dataset, project));
}

export async function getComposeProject(name) {
  await waitRead();
  const dataset = requireDataset();
  return projectDetail(dataset, findProject(dataset, name));
}

function assertValidCompose(yaml, env) {
  const result = validateComposeYaml(yaml, env || '');
  if (!result.ok) {
    const detail = result.errors.map((item) => `第 ${item.line} 行：${item.message}`).join('\n');
    throw apiError('VALIDATION_ERROR', `Compose 校验失败：${result.errors[0].message}`, {
      details: detail,
    });
  }
  return result;
}

function instantiateServiceContainers(dataset, project) {
  for (const def of project.serviceDefs || []) {
    const exists = dataset.containers.find(
      (c) => c.compose && c.compose.project === project.name && c.compose.service === def.name,
    );
    if (exists) {
      if (exists.state !== 'running') {
        exists.state = 'running';
        exists.startedAtMs = Date.now();
        exists.exitCode = null;
        exists.cpuPercent = exists.cpuBase || 0.4;
      }
      continue;
    }
    const containerName = def.containerName || (def.name === 'caddy' ? 'caddy-edge' : `${project.name}-${def.name}-1`);
    const ports = (def.ports || []).map(parsePortMapping).filter(Boolean);
    const primaryNetwork = dataset.networks.find((n) => (n.labels || {})['com.podman.compose.project'] === project.name)
      || dataset.networks.find((n) => n.name !== 'bridge' && !n.builtin) || dataset.networks.find((n) => n.name === 'bridge');
    addContainer(dataset, {
      name: containerName,
      image: def.image || 'alpine:3.20',
      role: def.name === 'postgres' || def.name === 'db' ? 'postgres'
        : def.name === 'redis' ? 'redis'
          : def.name === 'caddy' ? 'caddy'
            : def.name === 'gitea' ? 'gitea' : 'generic',
      state: 'running',
      command: `/usr/local/bin/${def.name}`,
      ports,
      networks: [{
        name: primaryNetwork ? primaryNetwork.name : 'bridge',
        ip: primaryNetwork && primaryNetwork.subnet ? primaryNetwork.subnet.replace(/\.0\/.*$/, '.9') : null,
        gateway: primaryNetwork ? primaryNetwork.gateway : null,
        mac: macFor(`${project.name}:${def.name}`),
      }],
      compose: { project: project.name, service: def.name, workingDir: project.workingDir },
      env: {},
      createdDaysAgo: 0,
      startedHoursAgo: 0,
      cwd: '/',
      cpuPercent: round1(Math.random() * 2),
      memUsedBytes: mb(randInt(16, 90)),
      sizeMB: 10,
      labels: { 'com.docker.compose.version': '2.29.7' },
    });
  }
  project.updatedMs = Date.now();
  project.updated = iso(project.updatedMs);
  project.lastAction = 'up';
}

export async function createComposeProject(payload = {}) {
  await waitWrite();
  const dataset = requireDataset();
  const name = String(payload.name || '').trim();
  if (!name) throw apiError('VALIDATION_ERROR', 'Compose 项目名称不能为空。');
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) {
    throw apiError('VALIDATION_ERROR', `项目名称 "${name}" 不合法（仅允许字母、数字、下划线与连字符）。`);
  }
  if (dataset.projects.some((project) => project.name === name)) {
    throw apiError('VALIDATION_ERROR', `Compose 项目 "${name}" 已存在。`);
  }
  const yaml = String(payload.yaml || '').trim();
  if (!yaml) throw apiError('VALIDATION_ERROR', '必须提供 compose.yaml 内容。');
  const env = typeof payload.env === 'string' ? payload.env : '';
  assertValidCompose(yaml, env);

  const project = addProject(dataset, {
    name,
    yaml,
    env,
    workingDir: `${state.settings.composeWorkingDir}/${name}`,
    createdDaysAgo: 0,
    lastAction: 'up',
  });
  instantiateServiceContainers(dataset, project);
  return projectDetail(dataset, project);
}

export async function importComposeProject(payload = {}) {
  await waitWrite();
  const dataset = requireDataset();
  const name = String(payload.name || '').trim();
  const mode = payload.mode || 'paste';
  const path = payload.path ? String(payload.path) : '';
  let yaml = typeof payload.yaml === 'string' ? payload.yaml : '';
  let env = typeof payload.env === 'string' ? payload.env : '';

  if (!yaml) {
    if (mode === 'path' && path) {
      throw apiError('VALIDATION_ERROR', `无法读取 ${path}：Mock 环境未挂载该路径。`, {
        details: '请在「文件导入」页粘贴文件内容，或选择已知工作目录下的 compose.yaml。',
        command: `cat ${path}/compose.yaml`,
      });
    }
    throw apiError('VALIDATION_ERROR', '未提供 Compose 文件内容。');
  }
  if (!name) throw apiError('VALIDATION_ERROR', '必须提供项目名称。');
  if (dataset.projects.some((project) => project.name === name)) {
    throw apiError('VALIDATION_ERROR', `Compose 项目 "${name}" 已存在。`);
  }
  assertValidCompose(yaml, env);

  const project = addProject(dataset, {
    name,
    yaml,
    env,
    workingDir: mode === 'path' && path ? path : `${state.settings.composeWorkingDir}/${name}`,
    createdDaysAgo: 0,
    lastAction: 'up',
  });
  instantiateServiceContainers(dataset, project);
  return projectDetail(dataset, project);
}

export async function saveComposeFiles(name, files = {}) {
  await waitWrite();
  const dataset = requireDataset();
  const project = findProject(dataset, name);
  const yaml = typeof files.yaml === 'string' ? files.yaml : project.yaml;
  const env = typeof files.env === 'string' ? files.env : project.env;
  assertValidCompose(yaml, env);
  project.yaml = yaml;
  project.env = env;
  project.serviceDefs = parseComposeServiceDefs(yaml);
  project.updatedMs = Date.now();
  project.updated = iso(project.updatedMs);
  project.configFiles = ['compose.yaml'];
  return projectDetail(dataset, project);
}

export async function validateCompose(name, files = {}) {
  await sleep(randInt(60, 140));
  const dataset = requireDataset();
  const project = name ? dataset.projects.find((p) => p.name === name) : null;
  if (name && !project && !files.yaml) {
    throw apiError('NOT_FOUND', `Compose 项目 ${name} 不存在。`);
  }
  const yaml = typeof files.yaml === 'string' ? files.yaml : (project ? project.yaml : '');
  const env = typeof files.env === 'string' ? files.env : (project ? project.env : '');
  const result = validateComposeYaml(yaml, env);
  return { ...result, project: project ? project.name : null, checkedAt: iso(Date.now()) };
}

function composeStatusLine(project, dataset, action) {
  const rows = projectServiceRows(dataset, project);
  const names = rows.map((row) => row.containerName);
  return names;
}

function buildComposeChunks(dataset, project, action) {
  const bin = composeBin(dataset);
  const file = `${project.workingDir}/compose.yaml`;
  const rows = projectServiceRows(dataset, project);
  const chunks = [];
  const actionLabel = action === 'recreate' ? 'up -d --force-recreate' : action;
  chunks.push({ level: 'muted', line: `> ${bin} -f ${file} ${actionLabel}` });

  if (action === 'up' || action === 'recreate') {
    chunks.push({ level: 'info', line: '[+] Running 3/3' });
    chunks.push({ level: 'success', line: ` ✔ Network ${(dataset.networks.find((n) => !n.builtin && (n.labels || {})['com.docker.compose.project'] === project.name) || {}).name || project.name + '_default'}   Created` });
    for (const row of (rows.length ? rows : project.serviceDefs)) {
      const name = row.containerName || row.name;
      const verb = action === 'recreate' ? 'Recreated' : 'Started';
      chunks.push({ level: 'success', line: ` ✔ Container ${name}   ${verb}` });
    }
  } else if (action === 'down') {
    chunks.push({ level: 'info', line: '[+] Running 3/3' });
    for (const name of composeStatusLine(project, dataset, action)) {
      chunks.push({ level: 'success', line: ` ✔ Container ${name}   Removed` });
    }
    chunks.push({ level: 'success', line: ` ✔ Network ${project.name}_default   Removed` });
  } else if (action === 'restart') {
    for (const name of composeStatusLine(project, dataset, action)) {
      chunks.push({ level: 'success', line: ` ✔ Container ${name}   Restarted` });
    }
  } else if (action === 'pull') {
    for (const def of project.serviceDefs || []) {
      chunks.push({ level: 'info', line: `[+] Pulling ${def.name} (${def.image || 'image'})` });
      chunks.push({ level: 'success', line: ` ✔ ${def.image || def.name}   Pulled` });
    }
  } else if (action === 'remove') {
    for (const name of composeStatusLine(project, dataset, action)) {
      chunks.push({ level: 'success', line: ` ✔ Container ${name}   Removed` });
    }
    chunks.push({ level: 'warn', line: ` ! 项目 ${project.name} 的容器与网络已移除（卷保留）` });
  }
  chunks.push({ level: 'info', line: `Compose 操作 ${action} 完成。` });
  return chunks;
}

function applyComposeAction(dataset, project, action) {
  switch (action) {
    case 'up':
    case 'recreate': {
      if (action === 'recreate') {
        for (const row of projectServiceRows(dataset, project)) {
          if (row.containerId) {
            dataset.containers = dataset.containers.filter((c) => c.id !== row.containerId);
          }
        }
      }
      instantiateServiceContainers(dataset, project);
      project.lastAction = action === 'recreate' ? 'recreate' : 'up';
      break;
    }
    case 'down': {
      const ids = dataset.containers
        .filter((c) => c.compose && c.compose.project === project.name)
        .map((c) => c.id);
      dataset.containers = dataset.containers.filter((c) => !ids.includes(c.id));
      project.lastAction = 'down';
      break;
    }
    case 'restart': {
      for (const container of dataset.containers.filter((c) => c.compose && c.compose.project === project.name)) {
        container.state = 'running';
        container.startedAtMs = Date.now();
        container.exitCode = null;
        container.cpuPercent = container.cpuBase || 0.4;
      }
      project.lastAction = 'restart';
      break;
    }
    case 'pull': {
      for (const def of project.serviceDefs || []) {
        if (!def.image) continue;
        if (!dataset.images.some((img) => (img.repoTags || []).includes(def.image))) {
          addImage(dataset, { tags: [def.image], sizeMB: randInt(30, 260), createdDaysAgo: 0, seed: `${def.image}:pull` });
        }
      }
      project.lastAction = 'pull';
      break;
    }
    case 'remove': {
      dataset.containers = dataset.containers.filter((c) => !(c.compose && c.compose.project === project.name));
      dataset.projects = dataset.projects.filter((p) => p.name !== project.name);
      break;
    }
    default:
      break;
  }
  project.updatedMs = Date.now();
  project.updated = iso(project.updatedMs);
}

export function runComposeAction(name, action, onChunk) {
  const dataset = state.datasets.get(state.activeEngineId);
  let project = null;
  let failure = null;

  try {
    assertOperational();
    if (!dataset) throw apiError('NETWORK_ERROR', '引擎数据集尚未初始化。');
    if (!['up', 'down', 'restart', 'pull', 'recreate', 'remove'].includes(action)) {
      throw apiError('VALIDATION_ERROR', `不支持的 Compose 操作 "${action}"。`);
    }
    project = findProject(dataset, name);
    const activeServices = project
      ? projectServiceRows(dataset, project).filter((row) => row.state === 'running' || row.state === 'paused').length
      : 0;
    if (action === 'remove' && activeServices > 0) {
      throw apiError('IN_USE', `项目 ${project.name} 仍有 ${activeServices} 个运行中的服务，请先 down 再删除。`, {
        details: 'docker compose down 会停止并移除容器；卷与镜像会保留。',
        command: `${composeBin(dataset)} -f ${project.workingDir}/compose.yaml down`,
      });
    }
  } catch (err) {
    failure = err;
  }

  let cancelled = false;
  let timer = null;
  let rejectFn = null;

  const promise = new Promise((resolve, reject) => {
    rejectFn = reject;
    if (failure) { reject(failure); return; }

    const chunks = buildComposeChunks(dataset, project, action);
    let index = 0;
    const step = () => {
      if (cancelled) return;
      if (index >= chunks.length) {
        applyComposeAction(dataset, project, action);
        const payload = action === 'remove'
          ? { ok: true, action, name }
          : { ok: true, action, project: projectDetail(dataset, project) };
        resolve(payload);
        return;
      }
      const chunk = chunks[index];
      index += 1;
      safeCall(onChunk, chunk.line, chunk.level);
      timer = setTimeout(step, randInt(110, 190));
    };
    timer = setTimeout(step, 90);
  });

  return {
    promise,
    cancel() {
      if (cancelled) return;
      cancelled = true;
      if (timer) clearTimeout(timer);
      if (rejectFn) rejectFn(apiError('CANCELLED', `已取消 Compose 操作 ${action}。`));
    },
  };
}

// ---------------------------------------------------------------------------
// 镜像
// ---------------------------------------------------------------------------

export async function listImages() {
  await waitRead();
  const dataset = requireDataset();
  return dataset.images
    .slice()
    .sort((a, b) => {
      const tagA = a.repoTags[0] || '<none>';
      const tagB = b.repoTags[0] || '<none>';
      return tagA.localeCompare(tagB);
    })
    .map((img) => imageInfo(dataset, img));
}

function normalizeImageRef(reference, registry) {
  const ref = String(reference || '').trim();
  if (!ref) return null;
  if (/^\S+:\S+$/.test(ref) || ref.includes('@')) return ref;
  let host = '';
  if (registry && registry !== 'docker.io') host = `${registry.replace(/^https?:\/\//, '').replace(/\/$/, '')}/`;
  return `${host}${ref}:latest`;
}

export function pullImage(reference, registry, onProgress) {
  let cancelled = false;
  let timer = null;
  let rejectFn = null;
  const dataset = state.datasets.get(state.activeEngineId);
  const ref = normalizeImageRef(reference, registry);

  const promise = new Promise((resolve, reject) => {
    rejectFn = reject;
    try {
      assertOperational();
      if (!dataset) throw apiError('NETWORK_ERROR', '引擎数据集尚未初始化。');
      if (!ref) throw apiError('VALIDATION_ERROR', '镜像引用不能为空。');
    } catch (err) {
      reject(err);
      return;
    }

    const rnd = rngFor(ref);
    const registryHost = ref.includes('/') ? ref.split('/')[0] : 'docker.io';
    const layerCount = 4 + Math.floor(rnd() * 4);
    const layers = Array.from({ length: layerCount }, (_, i) => ({
      id: hexId(`${ref}:layer:${i}`, 12),
      status: 'Pulling fs layer',
      percent: 0,
      sizeBytes: mb(4 + rnd() * 40),
    }));
    let progress = 0;
    let index = 0;
    let stage = `Pulling from ${registryHost}`;

    const emit = (line) => {
      safeCall(onProgress, {
        stage,
        percent: Math.round(progress),
        layers: layers.map((layer) => ({ ...layer })),
        line,
      });
    };

    emit(`> docker pull ${ref}`);
    emit(`${registryHost}: Pulling from ${ref.split('/').slice(0, 2).join('/')}`);

    const step = () => {
      if (cancelled) return;
      const layer = layers[index % layers.length];
      const phase = index / (layerCount * 3);
      if (phase < 0.35) {
        layer.status = 'Downloading';
        layer.percent = Math.min(100, Math.round(phase / 0.35 * 100));
        emit(`${layer.id}: Downloading  ${(layer.sizeBytes / MB).toFixed(1)}MB / ${(layer.sizeBytes / MB).toFixed(1)}MB`);
      } else if (phase < 0.7) {
        layer.status = 'Extracting';
        layer.percent = 100;
        emit(`${layer.id}: Extracting  ${(layer.sizeBytes / MB).toFixed(1)}MB`);
      } else {
        layer.status = 'Pull complete';
        layer.percent = 100;
        emit(`${layer.id}: Pull complete`);
      }
      index += 1;
      progress = Math.min(100, Math.round((index / (layerCount * 3)) * 100));
      if (index >= layerCount * 3) {
        stage = '完成';
        progress = 100;
        emit(`Digest: sha256:${hexId(`${ref}:digest`, 64)}`);
        emit(`Status: Downloaded newer image for ${ref}`);
        let image = dataset.images.find((img) => (img.repoTags || []).includes(ref));
        if (!image) {
          const sizeMBTotal = layers.reduce((sum, layer) => sum + layer.sizeBytes, 0) / MB;
          image = addImage(dataset, {
            tags: [ref],
            sizeMB: Math.round(sizeMBTotal),
            createdDaysAgo: 0,
            layers: layerCount,
            architecture: dataset.engine.arch,
          });
        }
        resolve({
          ok: true,
          reference: ref,
          image: imageInfo(dataset, image),
          layers: layers.map((layer) => ({ ...layer })),
        });
        return;
      }
      timer = setTimeout(step, randInt(80, 150));
    };
    timer = setTimeout(step, 90);
  });

  return {
    promise,
    cancel() {
      if (cancelled) return;
      cancelled = true;
      if (timer) clearTimeout(timer);
      if (rejectFn) rejectFn(apiError('CANCELLED', `已取消拉取 ${ref}。`));
    },
  };
}

export async function addImageTag(id, newRepoTag) {
  await waitWrite();
  const dataset = requireDataset();
  const image = findImage(dataset, id);
  const tag = String(newRepoTag || '').trim();
  if (!tag) throw apiError('VALIDATION_ERROR', '新标签不能为空。');
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-/]*:\S+$/.test(tag)) {
    throw apiError('VALIDATION_ERROR', `镜像标签 "${tag}" 不合法（应形如 repo:tag）。`);
  }
  if (dataset.images.some((img) => (img.repoTags || []).includes(tag))) {
    throw apiError('VALIDATION_ERROR', `标签 ${tag} 已存在。`);
  }
  image.repoTags.push(tag);
  return imageInfo(dataset, image);
}

export async function removeImageTag(id, repoTag) {
  await waitWrite();
  const dataset = requireDataset();
  const image = findImage(dataset, id);
  const tag = String(repoTag || '');
  if (!image.repoTags.includes(tag)) {
    throw apiError('NOT_FOUND', `镜像 ${id} 不含标签 ${tag}。`);
  }
  image.repoTags = image.repoTags.filter((item) => item !== tag);
  return imageInfo(dataset, image);
}

export async function removeImage(id, options = {}) {
  await waitWrite();
  const dataset = requireDataset();
  const image = findImage(dataset, id);
  const usedBy = imageUsage(dataset, image);
  if (usedBy.length && !options.force) {
    throw apiError('IN_USE', `镜像 ${image.repoTags[0] || shortId(image.id)} 正被 ${usedBy.length} 个容器使用。`, {
      details: `使用中的容器：${usedBy.join('、')}`,
      command: `${binOf(dataset)} rmi ${image.repoTags[0] || image.id}`,
    });
  }
  dataset.images = dataset.images.filter((img) => img.id !== image.id);
  return {
    ok: true,
    removed: true,
    id: image.id,
    repoTags: image.repoTags,
    containers: usedBy,
    reclaimedBytes: image.sizeBytes,
  };
}

export async function pruneImages(options = {}) {
  await waitWrite();
  const dataset = requireDataset();
  const allUnused = Boolean(options.allUnused);
  const removable = dataset.images.filter((img) => {
    if (imageUsage(dataset, img).length) return false;
    if (!img.repoTags.length) return true;
    return allUnused;
  });
  const reclaimedBytes = removable.reduce((sum, img) => sum + img.sizeBytes, 0);
  dataset.images = dataset.images.filter((img) => !removable.includes(img));
  return {
    removedCount: removable.length,
    reclaimedBytes,
    removedNames: removable.map((img) => img.repoTags[0] || `<none> (${shortId(img.id, 8)})`),
    message: `已清理 ${removable.length} 个镜像，回收 ${reclaimedBytes} 字节。`,
  };
}

// ---------------------------------------------------------------------------
// 网络
// ---------------------------------------------------------------------------

export async function listNetworks() {
  await waitRead();
  const dataset = requireDataset();
  return dataset.networks
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((network) => networkInfo(dataset, network));
}

export async function getNetwork(id) {
  await waitRead();
  const dataset = requireDataset();
  const network = findNetwork(dataset, id);
  const info = networkInfo(dataset, network);
  return {
    ...info,
    ipam: {
      driver: 'default',
      subnet: network.subnet,
      gateway: network.gateway,
      ipRange: network.ipRange,
    },
    options: { ...network.options },
    containersDetail: info.containers,
    removeCommand: `${binOf(dataset)} network rm ${network.name}`,
  };
}

export async function createNetwork(payload = {}) {
  await waitWrite();
  const dataset = requireDataset();
  const name = String(payload.name || '').trim();
  if (!name) throw apiError('VALIDATION_ERROR', '网络名称不能为空。');
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) {
    throw apiError('VALIDATION_ERROR', `网络名称 "${name}" 不合法。`);
  }
  if (dataset.networks.some((n) => n.name === name)) {
    throw apiError('VALIDATION_ERROR', `网络 ${name} 已存在。`);
  }
  const subnet = payload.subnet ? String(payload.subnet).trim() : '';
  if (subnet && !/^(\d{1,3}\.){3}\d{1,3}\/\d{1,32}$/.test(subnet)) {
    throw apiError('VALIDATION_ERROR', `子网 "${subnet}" 不是合法的 CIDR（例如 10.20.0.0/24）。`);
  }
  const gateway = payload.gateway ? String(payload.gateway).trim() : '';
  if (gateway && !/^(\d{1,3}\.){3}\d{1,3}$/.test(gateway)) {
    throw apiError('VALIDATION_ERROR', `网关 "${gateway}" 不是合法 IPv4 地址。`);
  }
  const network = addNetwork(dataset, {
    name,
    driver: payload.driver || 'bridge',
    internal: Boolean(payload.internal),
    subnet: subnet || null,
    gateway: gateway || (subnet ? subnet.replace(/\.\d+\/\d+$/, '.1') : null),
    createdDaysAgo: 0,
    labels: payload.labels || {},
  });
  return networkInfo(dataset, network);
}

export async function removeNetwork(id) {
  await waitWrite();
  const dataset = requireDataset();
  const network = findNetwork(dataset, id);
  if (network.builtin) {
    throw apiError('IN_USE', `内置网络 ${network.name} 不可删除。`, {
      details: 'bridge / host / none / podman 属于引擎内置网络。',
      command: `${binOf(dataset)} network ls`,
    });
  }
  const attached = networkContainers(dataset, network);
  if (attached.length) {
    throw apiError('IN_USE', `网络 ${network.name} 仍被 ${attached.length} 个容器连接。`, {
      details: `关联容器：${attached.map((c) => c.name).join('、')}`,
      command: `${binOf(dataset)} network disconnect ${network.name} <container>`,
    });
  }
  dataset.networks = dataset.networks.filter((n) => n.id !== network.id);
  return { ok: true, removed: true, name: network.name };
}

export async function disconnectContainerFromNetwork(networkId, containerId) {
  await waitWrite();
  const dataset = requireDataset();
  const network = findNetwork(dataset, networkId);
  const container = findContainer(dataset, containerId);
  const before = (container.networks || []).length;
  container.networks = (container.networks || []).filter((n) => n.name !== network.name);
  if (container.networks.length === before) {
    throw apiError('NOT_FOUND', `容器 ${container.name} 未连接到网络 ${network.name}。`);
  }
  return { ok: true, network: network.name, container: container.name };
}

// ---------------------------------------------------------------------------
// 卷
// ---------------------------------------------------------------------------

export async function listVolumes() {
  await waitRead();
  const dataset = requireDataset();
  return dataset.volumes.slice().sort((a, b) => a.name.localeCompare(b.name)).map((volume) => volumeInfo(dataset, volume));
}

export async function getVolume(name) {
  await waitRead();
  const dataset = requireDataset();
  const volume = findVolume(dataset, name);
  const info = volumeInfo(dataset, volume);
  return {
    ...info,
    mountCommand: `${binOf(dataset)} run --rm -v ${volume.name}:/data alpine ls /data`,
    inspect: {
      CreatedAt: volume.created,
      Driver: volume.driver,
      Mountpoint: volume.mountpoint,
      Labels: { ...volume.labels },
      Scope: volume.scope,
    },
  };
}

export async function createVolume(payload = {}) {
  await waitWrite();
  const dataset = requireDataset();
  const name = String(payload.name || '').trim();
  if (!name) throw apiError('VALIDATION_ERROR', '卷名称不能为空。');
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) {
    throw apiError('VALIDATION_ERROR', `卷名称 "${name}" 不合法。`);
  }
  if (dataset.volumes.some((v) => v.name === name)) {
    throw apiError('VALIDATION_ERROR', `卷 ${name} 已存在。`);
  }
  const volume = addVolume(dataset, {
    name,
    driver: payload.driver || 'local',
    createdDaysAgo: 0,
    labels: typeof payload.labels === 'string'
      ? Object.fromEntries(payload.labels.split(',').map((pair) => pair.split('=').map((s) => s.trim())).filter((p) => p[0]))
      : (payload.labels || {}),
  });
  return volumeInfo(dataset, volume);
}

export async function removeVolume(name, options = {}) {
  await waitWrite();
  const dataset = requireDataset();
  const volume = findVolume(dataset, name);
  const attached = volumeContainers(dataset, volume);
  if (attached.length && !options.force) {
    throw apiError('IN_USE', `卷 ${volume.name} 正被 ${attached.length} 个容器挂载。`, {
      details: `挂载容器：${attached.map((c) => `${c.name}:${c.destination}`).join('、')}`,
      command: `${binOf(dataset)} volume rm -f ${volume.name}`,
    });
  }
  if (options.force) {
    for (const container of dataset.containers) {
      container.mounts = (container.mounts || []).filter((m) => !(m.type === 'volume' && m.name === volume.name));
    }
  }
  dataset.volumes = dataset.volumes.filter((v) => v.name !== volume.name);
  return { ok: true, removed: true, name: volume.name, reclaimedBytes: volume.sizeBytes };
}

export async function pruneVolumes() {
  await waitWrite();
  const dataset = requireDataset();
  const removable = dataset.volumes.filter((v) => volumeContainers(dataset, v).length === 0);
  const reclaimedBytes = removable.reduce((sum, v) => sum + v.sizeBytes, 0);
  dataset.volumes = dataset.volumes.filter((v) => !removable.includes(v));
  return {
    removedCount: removable.length,
    reclaimedBytes,
    removedNames: removable.map((v) => v.name),
    message: `已清理 ${removable.length} 个未使用卷。`,
  };
}

// ---------------------------------------------------------------------------
// Pods（Podman）
// ---------------------------------------------------------------------------

export async function listPods() {
  await waitRead();
  const dataset = requireDataset();
  if (!dataset.engine.capabilities.pods) return [];
  return dataset.pods.map((pod) => podInfo(dataset, pod));
}

export async function getPod(id) {
  await waitRead();
  const dataset = requireDataset();
  if (!dataset.engine.capabilities.pods) {
    throw apiError('VALIDATION_ERROR', '当前引擎（Docker）不支持 Pod。');
  }
  const pod = findPod(dataset, id);
  const info = podInfo(dataset, pod);
  return {
    ...info,
    infra: info.members.find((m) => m.name === pod.infraName) || null,
    sharedIp: (info.members[0] && info.members[0].networks) || [],
    command: `${binOf(dataset)} pod inspect ${pod.name}`,
  };
}

export async function createPod(payload = {}) {
  await waitWrite();
  const dataset = requireDataset();
  if (!dataset.engine.capabilities.pods) {
    throw apiError('VALIDATION_ERROR', '当前引擎（Docker）不支持 Pod，请切换到 Podman。');
  }
  const name = String(payload.name || '').trim();
  if (!name) throw apiError('VALIDATION_ERROR', 'Pod 名称不能为空。');
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) {
    throw apiError('VALIDATION_ERROR', `Pod 名称 "${name}" 不合法。`);
  }
  if (dataset.pods.some((pod) => pod.name === name)) {
    throw apiError('VALIDATION_ERROR', `Pod ${name} 已存在。`);
  }
  const networkName = payload.network ? String(payload.network) : 'podman';
  if (!dataset.networks.some((n) => n.name === networkName)) {
    throw apiError('NOT_FOUND', `网络 ${networkName} 不存在。`);
  }
  const ports = normalizePortsInput(payload.ports);

  const pod = addPod(dataset, { name, ports, network: networkName, state: 'created', createdDaysAgo: 0 });

  if (!dataset.images.some((img) => (img.repoTags || []).includes('quay.io/podman/pause:3.9'))) {
    addImage(dataset, { tags: ['quay.io/podman/pause:3.9'], sizeMB: 0.7, createdDaysAgo: 0, seed: 'pause' });
  }

  const network = dataset.networks.find((n) => n.name === networkName);
  const infra = addContainer(dataset, {
    name: `${name}-infra`,
    image: 'quay.io/podman/pause:3.9',
    role: 'infra',
    state: 'created',
    command: '/pause',
    ports,
    networks: [{
      name: networkName,
      ip: network && network.subnet ? network.subnet.replace(/\.0\/.*$/, '.2') : null,
      gateway: network ? network.gateway : null,
      mac: macFor(`${name}-infra`),
    }],
    pod: { id: pod.id, name, role: 'infra' },
    env: {},
    createdDaysAgo: 0,
    cpuPercent: 0,
    memUsedBytes: 0,
    sizeMB: 1,
  });
  pod.infraId = infra.id;
  return podInfo(dataset, pod);
}

function applyPodAction(dataset, pod, action) {
  const members = podMembers(dataset, pod);
  switch (action) {
    case 'start':
      pod.state = 'running';
      for (const container of members) {
        container.state = 'running';
        container.startedAtMs = Date.now();
        container.exitCode = null;
        container.cpuPercent = container.cpuBase || 0.3;
      }
      break;
    case 'stop':
      for (const container of members) {
        container.state = 'exited';
        container.exitCode = 0;
        container.startedAtMs = null;
        container.cpuPercent = 0;
        container.memUsedBytes = 0;
      }
      pod.state = 'exited';
      break;
    case 'restart':
      for (const container of members) {
        container.state = 'running';
        container.startedAtMs = Date.now();
        container.exitCode = null;
      }
      pod.state = 'running';
      break;
    case 'pause':
      for (const container of members) container.state = 'paused';
      pod.state = 'paused';
      break;
    case 'unpause':
      for (const container of members) container.state = 'running';
      pod.state = 'running';
      break;
    default:
      throw apiError('VALIDATION_ERROR', `不支持的 Pod 操作 "${action}"。`);
  }
}

export async function podAction(id, action) {
  await waitWrite();
  const dataset = requireDataset();
  if (!dataset.engine.capabilities.pods) throw apiError('VALIDATION_ERROR', '当前引擎不支持 Pod。');
  const pod = findPod(dataset, id);
  applyPodAction(dataset, pod, action);
  return { ok: true, pod: pod.name, action, state: pod.state };
}

export async function removePod(id, options = {}) {
  await waitWrite();
  const dataset = requireDataset();
  if (!dataset.engine.capabilities.pods) throw apiError('VALIDATION_ERROR', '当前引擎不支持 Pod。');
  const pod = findPod(dataset, id);
  const state = podInfo(dataset, pod).state;
  if (state === 'running' && !options.force) {
    throw apiError('IN_USE', `Pod ${pod.name} 仍在运行，需要先停止或强制删除。`, {
      details: 'podman pod rm 会同时删除 infra 容器与所有成员容器。',
      command: `${binOf(dataset)} pod rm -f ${pod.name}`,
    });
  }
  dataset.containers = dataset.containers.filter((c) => !(c.pod && c.pod.name === pod.name));
  dataset.pods = dataset.pods.filter((p) => p.id !== pod.id);
  return { ok: true, removed: true, name: pod.name };
}

// ---------------------------------------------------------------------------
// Quadlet（Podman）
// ---------------------------------------------------------------------------

export async function listQuadlets() {
  await waitRead();
  const dataset = requireDataset();
  if (!dataset.engine.capabilities.quadlet) return [];
  return dataset.quadlets.map(quadletInfo);
}

function validateQuadlet(filename, content) {
  const name = String(filename || '').trim();
  if (!/^[a-z0-9][a-z0-9.-]*\.(container|network|volume|pod|kube)$/.test(name)) {
    throw apiError('VALIDATION_ERROR', `Quadlet 文件名 "${name}" 不合法（如 caddy.container）。`);
  }
  if (!content || !String(content).trim()) {
    throw apiError('VALIDATION_ERROR', 'Quadlet 内容不能为空。');
  }
  const kind = name.split('.').pop();
  const section = { container: '[Container]', network: '[Network]', volume: '[Volume]', pod: '[Pod]', kube: '[Kube]' }[kind];
  if (!String(content).includes(section)) {
    throw apiError('VALIDATION_ERROR', `Quadlet 内容缺少 ${section} 段。`, {
      details: `文件名 ${name} 对应 ${kind} 类型，必须包含 ${section} 段。`,
    });
  }
  if (kind === 'container' && !/Image=\S+/.test(content)) {
    throw apiError('VALIDATION_ERROR', 'Quadlet [Container] 段缺少 Image= 行。');
  }
  return { name, kind };
}

export async function saveQuadlet(filename, content) {
  await waitWrite();
  const dataset = requireDataset();
  if (!dataset.engine.capabilities.quadlet) {
    throw apiError('VALIDATION_ERROR', '当前引擎（Docker）不支持 Quadlet。');
  }
  const { name, kind } = validateQuadlet(filename, content);
  let unit = dataset.quadlets.find((item) => item.filename === name);
  if (!unit) {
    unit = addQuadlet(dataset, { filename: name, kind, content: String(content), status: 'inactive', modifiedDaysAgo: 0 });
  }
  unit.content = String(content);
  unit.kind = kind;
  unit.fileSize = byteLength(unit.content);
  unit.modifiedMs = Date.now();
  unit.modified = iso(unit.modifiedMs);
  unit.service = quadletServiceName(name);
  const containerMatch = /ContainerName=(\S+)/.exec(unit.content);
  unit.containerName = containerMatch ? containerMatch[1] : '';
  return quadletInfo(unit);
}

export async function reloadQuadlets() {
  await sleep(randInt(120, 240));
  const dataset = requireDataset();
  if (!dataset.engine.capabilities.quadlet) {
    throw apiError('VALIDATION_ERROR', '当前引擎（Docker）不支持 Quadlet。');
  }
  const units = dataset.quadlets.map(quadletInfo);
  const lines = [
    '===== systemctl --user daemon-reload =====',
    `> 正在扫描 /home/wangjian/.config/containers/systemd … 找到 ${units.length} 个单元`,
    `> 已生成 ${units.filter((u) => u.kind === 'container').length} 个容器单元、${units.filter((u) => u.kind === 'network').length} 个网络单元、${units.filter((u) => u.kind === 'volume').length} 个卷单元`,
    ...units.map((unit) => `> ${unit.service.padEnd(28)} ${unit.status === 'active' ? 'active (running)' : unit.status === 'inactive' ? 'inactive (dead)' : unit.status}`),
    `> 已应用 ${units.length} 个 Quadlet 单元配置（未重启容器）。`,
  ];
  return { ok: true, output: lines.join('\n'), units };
}

// ---------------------------------------------------------------------------
// 设置
// ---------------------------------------------------------------------------

function settingsSnapshot() {
  return {
    ...clone(state.settings),
    engines: state.engines.map((engine) => ({
      id: engine.id,
      name: engine.name,
      version: engine.version,
      rootless: engine.rootless,
      status: engine.status,
      installed: engine.installed,
      socket: engine.socket,
    })),
  };
}

export async function getSettings() {
  await waitRead();
  return settingsSnapshot();
}

export async function saveSettings(patch = {}) {
  await waitWrite();
  if (patch && typeof patch !== 'object') throw apiError('VALIDATION_ERROR', '设置必须是对象。');
  const next = { ...state.settings };
  if (patch.composeWorkingDir !== undefined) {
    const dir = String(patch.composeWorkingDir).trim();
    if (!dir.startsWith('/')) {
      throw apiError('VALIDATION_ERROR', 'Compose 工作目录必须是绝对路径。');
    }
    next.composeWorkingDir = dir.replace(/\/+$/, '');
  }
  if (patch.terminalShell !== undefined) {
    if (!['sh', 'bash', 'ash', 'zsh'].includes(patch.terminalShell)) {
      throw apiError('VALIDATION_ERROR', `不支持的 Shell "${patch.terminalShell}"。`);
    }
    next.terminalShell = patch.terminalShell;
  }
  if (patch.logTailDefault !== undefined) {
    const tail = Number(patch.logTailDefault);
    if (!Number.isFinite(tail) || tail < 20 || tail > 2000) {
      throw apiError('VALIDATION_ERROR', '默认日志行数需在 20–2000 之间。');
    }
    next.logTailDefault = Math.trunc(tail);
  }
  if (patch.autoRefreshSeconds !== undefined) {
    const seconds = Number(patch.autoRefreshSeconds);
    if (!Number.isFinite(seconds) || seconds < 1 || seconds > 60) {
      throw apiError('VALIDATION_ERROR', '自动刷新间隔需在 1–60 秒之间。');
    }
    next.autoRefreshSeconds = Math.trunc(seconds);
  }
  for (const key of ['confirmDestructive', 'showSystemImages']) {
    if (patch[key] !== undefined) next[key] = Boolean(patch[key]);
  }
  for (const key of ['defaultEngine', 'composeBinary']) {
    if (patch[key] !== undefined) next[key] = String(patch[key]);
  }
  next.updatedAt = iso(Date.now());
  state.settings = next;
  return settingsSnapshot();
}

export async function addRegistry(entry = {}) {
  await waitWrite();
  const name = String(entry.name || '').trim();
  const url = String(entry.url || '').trim();
  if (!name) throw apiError('VALIDATION_ERROR', '仓库名称不能为空。');
  if (!/^https?:\/\/[^\s/]+/.test(url)) {
    throw apiError('VALIDATION_ERROR', `仓库地址 "${url}" 不合法（需以 http:// 或 https:// 开头）。`);
  }
  if (state.settings.registries.some((registry) => registry.url === url)) {
    throw apiError('VALIDATION_ERROR', `仓库 ${url} 已存在。`);
  }
  const id = `reg-${String(entry.slug || name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}-${state.settings.registries.length + 1}`;
  state.settings.registries.push({
    id,
    name,
    url: url.replace(/\/+$/, ''),
    username: entry.username ? String(entry.username) : '',
    insecure: Boolean(entry.insecure),
    reachable: true,
    latencyMs: randInt(20, 120),
    isDefault: false,
  });
  state.settings.updatedAt = iso(Date.now());
  return settingsSnapshot();
}

export async function removeRegistry(id) {
  await waitWrite();
  const index = state.settings.registries.findIndex((registry) => registry.id === id);
  if (index < 0) throw apiError('NOT_FOUND', `仓库 ${id} 不存在。`);
  const [removed] = state.settings.registries.splice(index, 1);
  if (removed.isDefault && state.settings.registries.length) {
    state.settings.registries[0].isDefault = true;
  }
  state.settings.updatedAt = iso(Date.now());
  return settingsSnapshot();
}

export async function testRegistry(id) {
  await sleep(randInt(120, 320));
  const registry = state.settings.registries.find((item) => item.id === id);
  if (!registry) throw apiError('NOT_FOUND', `仓库 ${id} 不存在。`);
  const rnd = rngFor(`${registry.id}:${Date.now()}`);
  const latencyMs = randInt(14, 160);
  const ok = registry.url.startsWith('https://') ? rnd() > 0.05 : rnd() > 0.15;
  registry.latencyMs = latencyMs;
  registry.reachable = ok;
  return {
    ok,
    latencyMs,
    message: ok
      ? `Registry 响应正常（HTTP 200，${latencyMs}ms）`
      : '连接失败：dial tcp i/o timeout（检查内网仓库或 insecure 配置）',
  };
}

// ---------------------------------------------------------------------------
// 默认 API 对象（供 web/api.js 转发；未来替换为 Lua 后端传输层）
// ---------------------------------------------------------------------------

const api = {
  getScenario,
  setScenario,
  getEngineContext,
  listEngines,
  switchEngine,
  detectEngines,
  testConnection,
  resetMockData,

  getOverview,

  listContainers,
  getContainer,
  createContainer,
  containerAction,
  batchContainerAction,
  removeContainer,
  pruneContainers,
  getContainerStats,
  getContainerLogs,
  streamContainerLogs,
  execTerminalCommand,

  listComposeProjects,
  getComposeProject,
  createComposeProject,
  importComposeProject,
  saveComposeFiles,
  validateCompose,
  runComposeAction,

  listImages,
  pullImage,
  addImageTag,
  removeImageTag,
  removeImage,
  pruneImages,

  listNetworks,
  getNetwork,
  createNetwork,
  removeNetwork,
  disconnectContainerFromNetwork,

  listVolumes,
  getVolume,
  createVolume,
  removeVolume,
  pruneVolumes,

  listPods,
  getPod,
  createPod,
  podAction,
  removePod,
  listQuadlets,
  saveQuadlet,
  reloadQuadlets,

  getSettings,
  saveSettings,
  addRegistry,
  removeRegistry,
  testRegistry,
};

export default api;
