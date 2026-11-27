/**
 * web/format.js — ext-container-manage 纯展示 / 校验工具
 *
 * 契约见 contract.md §3：本文件的全部导出名与方法签名必须保持稳定。
 * 本模块零依赖、无副作用，可同时在浏览器 (ESM) 与 Node 中直接使用。
 * 视图中所有输出都必须经过 textContent 渲染，本文件只返回字符串 / 纯数据。
 */

const DASH = '—';
const MASK = '••••••••';
const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
const SENSITIVE_KEY_RE = /(PASSWORD|SECRET|TOKEN|KEY|PRIVATE|DSN|AUTH|CREDENTIAL)/i;

/** 状态 → 中文标签（contract.md §3 明确列出的映射，额外补充少量同义状态） */
const STATE_LABELS = {
  running: '运行中',
  exited: '已停止',
  paused: '已暂停',
  restarting: '重启中',
  unhealthy: '异常',
  created: '已创建',
  dead: '已中止',
  degraded: '降级',
  stopped: '已停止',
  partial: '部分运行',
  active: '运行中',
  inactive: '未启动',
  failed: '失败',
  healthy: '健康',
  starting: '启动中',
  unknown: '未知',
};

/** 状态 → 语义色板（success / warning / danger / info / neutral） */
const STATE_TONES = {
  running: 'success',
  active: 'success',
  healthy: 'success',
  paused: 'warning',
  restarting: 'warning',
  starting: 'warning',
  degraded: 'warning',
  partial: 'warning',
  unhealthy: 'danger',
  dead: 'danger',
  failed: 'danger',
  error: 'danger',
  created: 'info',
  exited: 'neutral',
  stopped: 'neutral',
  inactive: 'neutral',
  unknown: 'neutral',
};

function toFiniteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function toDate(value) {
  if (value === null || value === undefined || value === '') return null;
  let d = null;
  if (value instanceof Date) d = value;
  else if (typeof value === 'number') d = new Date(value);
  else if (typeof value === 'string') d = new Date(value);
  if (!d || Number.isNaN(d.getTime())) return null;
  return d;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** 128.4 MB / 512 B / — */
export function fmtBytes(bytes) {
  const n = toFiniteNumber(bytes);
  if (n === null || n < 0) return DASH;
  if (n === 0) return '0 B';
  let i = 0;
  let v = n;
  while (v >= 1024 && i < BYTE_UNITS.length - 1) {
    v /= 1024;
    i += 1;
  }
  const digits = i === 0 ? 0 : 1;
  return `${v.toFixed(digits)} ${BYTE_UNITS[i]}`;
}

/** 14.2% */
export function fmtPercent(value, digits = 1) {
  const n = toFiniteNumber(value);
  if (n === null) return DASH;
  const d = Number.isFinite(Number(digits)) ? Math.min(4, Math.max(0, Math.trunc(Number(digits)))) : 1;
  return `${n.toFixed(d)}%`;
}

/** 2026-11-27 14:22:10（本地时区） */
export function fmtDateTime(isoOrMs) {
  const d = toDate(isoOrMs);
  if (!d) return DASH;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ` +
    `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** 3 分钟前 / 2 天前 / 刚刚 */
export function fmtRelative(isoOrMs) {
  const d = toDate(isoOrMs);
  if (!d) return DASH;
  const diffSeconds = Math.max(0, Math.round((Date.now() - d.getTime()) / 1000));
  if (diffSeconds < 30) return '刚刚';
  if (diffSeconds < 60) return `${diffSeconds} 秒前`;
  const minutes = Math.floor(diffSeconds / 60);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months} 个月前`;
  return `${Math.floor(months / 12)} 年前`;
}

/** 4天 12小时 / 3小时 12分钟 / 12分钟 30秒 / 8秒 */
export function fmtUptime(seconds) {
  const n = toFiniteNumber(seconds);
  if (n === null || n < 0) return DASH;
  const total = Math.floor(n);
  if (total < 60) return `${total}秒`;
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (days > 0) return hours > 0 ? `${days}天 ${hours}小时` : `${days}天`;
  if (hours > 0) return minutes > 0 ? `${hours}小时 ${minutes}分钟` : `${hours}小时`;
  return secs > 0 ? `${minutes}分钟 ${secs}秒` : `${minutes}分钟`;
}

/** a1b2c3d4e5f6 */
export function shortId(id, len = 12) {
  if (id === null || id === undefined) return '';
  const text = String(id).replace(/^sha256:/i, '');
  const n = Number.isFinite(Number(len)) ? Math.max(0, Math.trunc(Number(len))) : 12;
  return text.slice(0, n);
}

/** running → 运行中；未知状态回退为「未知」 */
export function statusLabel(state) {
  if (state === null || state === undefined) return '未知';
  const key = String(state).toLowerCase();
  return STATE_LABELS[key] || STATE_LABELS[String(state)] || String(state) || '未知';
}

/** 状态语义色板 */
export function statusTone(state) {
  if (state === null || state === undefined) return 'neutral';
  const key = String(state).toLowerCase();
  return STATE_TONES[key] || 'neutral';
}

/** PASSWORD|SECRET|TOKEN|KEY|PRIVATE|DSN|AUTH|CREDENTIAL */
export function isSensitiveEnvKey(key) {
  if (typeof key !== 'string' || key === '') return false;
  return SENSITIVE_KEY_RE.test(key);
}

/** 固定返回 8 个掩码圆点 */
export function maskEnvValue(val) {
  if (val === null || val === undefined || val === '') return '';
  return MASK;
}

function normalizeLines(text) {
  if (typeof text !== 'string' || text === '') return [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** 超大文件时退化为「公共前缀 + 中段全量替换 + 公共后缀」，避免 O(n*m) 内存爆炸 */
function coarseDiff(a, b) {
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix += 1;

  const out = [];
  for (let i = 0; i < prefix; i += 1) {
    out.push({ type: 'same', oldLine: i + 1, newLine: i + 1, text: a[i] });
  }
  for (let i = prefix; i < a.length - suffix; i += 1) {
    out.push({ type: 'del', oldLine: i + 1, newLine: null, text: a[i] });
  }
  for (let j = prefix; j < b.length - suffix; j += 1) {
    out.push({ type: 'add', oldLine: null, newLine: j + 1, text: b[j] });
  }
  for (let k = 0; k < suffix; k += 1) {
    const oi = a.length - suffix + k;
    const ni = b.length - suffix + k;
    out.push({ type: 'same', oldLine: oi + 1, newLine: ni + 1, text: a[oi] });
  }
  return out;
}

/** 行级 LCS diff；返回 [{ type: "same"|"add"|"del", oldLine, newLine, text }] */
export function diffLines(oldText, newText) {
  const a = normalizeLines(oldText);
  const b = normalizeLines(newText);
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];
  if (n === 0) return b.map((text, j) => ({ type: 'add', oldLine: null, newLine: j + 1, text }));
  if (m === 0) return a.map((text, i) => ({ type: 'del', oldLine: i + 1, newLine: null, text }));
  if (n * m > 4000000) return coarseDiff(a, b);

  const width = m + 1;
  const dp = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      const idx = i * width + j;
      if (a[i] === b[j]) dp[idx] = dp[(i + 1) * width + (j + 1)] + 1;
      else dp[idx] = Math.max(dp[(i + 1) * width + j], dp[i * width + (j + 1)]);
    }
  }

  const out = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ type: 'same', oldLine: i + 1, newLine: j + 1, text: a[i] });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
      out.push({ type: 'del', oldLine: i + 1, newLine: null, text: a[i] });
      i += 1;
    } else {
      out.push({ type: 'add', oldLine: null, newLine: j + 1, text: b[j] });
      j += 1;
    }
  }
  while (i < n) {
    out.push({ type: 'del', oldLine: i + 1, newLine: null, text: a[i] });
    i += 1;
  }
  while (j < m) {
    out.push({ type: 'add', oldLine: null, newLine: j + 1, text: b[j] });
    j += 1;
  }
  return out;
}

/** { added, removed } */
export function diffStats(lines) {
  const stats = { added: 0, removed: 0 };
  if (!Array.isArray(lines)) return stats;
  for (const line of lines) {
    if (!line) continue;
    if (line.type === 'add') stats.added += 1;
    else if (line.type === 'del') stats.removed += 1;
  }
  return stats;
}

function stripQuotesAndComment(text) {
  let s = String(text).trim();
  const quote = s[0];
  if (quote === '"' || quote === "'") {
    const end = s.lastIndexOf(quote);
    if (end > 0) return s.slice(1, end);
  }
  const hash = s.indexOf(' #');
  if (hash >= 0) s = s.slice(0, hash);
  return s.trim();
}

function isPortSpec(spec) {
  if (typeof spec !== 'string' || spec === '') return false;
  const m = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(spec);
  if (!m) return false;
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : start;
  return start >= 1 && start <= 65535 && end >= 1 && end <= 65535 && end >= start;
}

function firstPortNumber(spec) {
  const m = /^(\d{1,5})/.exec(spec);
  if (!m) return null;
  const n = Number(m[1]);
  return n >= 1 && n <= 65535 ? n : null;
}

function analysePort(text) {
  const cleaned = stripQuotesAndComment(text).replace(/["']/g, '').trim();
  if (!cleaned) return { error: '端口映射为空。' };
  const slash = cleaned.lastIndexOf('/');
  const mapping = slash >= 0 ? cleaned.slice(0, slash) : cleaned;
  const protocol = slash >= 0 ? cleaned.slice(slash + 1) : 'tcp';
  if (!/^(tcp|udp|sctp)$/.test(protocol)) {
    return { error: `端口协议 "${protocol}" 无效（只支持 tcp / udp / sctp）。` };
  }
  const parts = mapping.split(':');
  if (parts.length > 3) {
    return { error: `端口映射 "${cleaned}" 分段过多，应为 "宿主端口:容器端口" 形式。` };
  }
  if (parts.length === 1) {
    const only = parts[0].trim();
    if (!isPortSpec(only)) return { error: `容器端口 "${only}" 非法。` };
    return { hostPort: null, containerPort: only, protocol };
  }
  const host = parts[parts.length - 2].trim();
  const container = parts[parts.length - 1].trim();
  if (parts.length === 3) {
    const bindIp = parts[0].trim();
    const ipOk = /^(\d{1,3}\.){3}\d{1,3}$/.test(bindIp) ||
      (!/^\d+$/.test(bindIp) && /^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(bindIp)) ||
      /^\[[0-9a-fA-F:]+\]$/.test(bindIp);
    if (!ipOk) {
      return { error: `端口映射 "${cleaned}" 的绑定地址 "${bindIp}" 非法。` };
    }
  }
  if (!isPortSpec(container)) return { error: `容器端口 "${container}" 非法。` };
  if (!isPortSpec(host)) return { error: `宿主机端口 "${host}" 非法。` };
  return { hostPort: firstPortNumber(host), containerPort: container, protocol };
}

/**
 * 客户端 Compose 校验（不引入 YAML 解析库，做结构级实用检查）
 * @returns {{ok: boolean, errors: Array<{line:number,message:string}>,
 *            warnings: Array<{line:number,message:string}>,
 *            services: string[], ports: string[], envRefs: string[]}}
 */
export function validateComposeYaml(yamlText, envText = '') {
  const result = { ok: false, errors: [], warnings: [], services: [], ports: [], envRefs: [] };
  const error = (line, message) => result.errors.push({ line, message });
  const warn = (line, message) => result.warnings.push({ line, message });

  if (typeof yamlText !== 'string' || yamlText.trim() === '') {
    error(1, 'Compose 内容为空：请粘贴 compose.yaml 或导入文件。');
    return result;
  }

  const lines = yamlText.replace(/\r\n?/g, '\n').split('\n');
  const services = [];
  const serviceMeta = new Map();
  const portOccupancy = new Map();
  const blocks = [];

  let hasServices = false;
  let servicesAt = 0;
  let inServices = false;
  let serviceIndent = null;
  let currentService = null;
  let portsIndent = null;
  let inPortList = false;
  let tabWarned = 0;

  const recordKey = (line, indent, key) => {
    while (blocks.length && blocks[blocks.length - 1].indent > indent) blocks.pop();
    const top = blocks[blocks.length - 1];
    if (top && top.indent === indent) {
      if (top.keys.has(key)) {
        error(line, `重复的键 "${key}"：同一层级出现多次，YAML 会静默覆盖。`);
        return;
      }
      top.keys.add(key);
    } else {
      blocks.push({ indent, keys: new Set([key]) });
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const lineNo = i + 1;
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;

    const lead = /^[ \t]*/.exec(raw)[0];
    const indent = lead.length;
    if (lead.includes('\t') && tabWarned < 3) {
      tabWarned += 1;
      warn(lineNo, '使用了 Tab 缩进：YAML 只允许空格缩进，解析可能失败。');
    }
    const content = raw.slice(indent);

    if (indent === 0) {
      inServices = false;
      serviceIndent = null;
      currentService = null;
      portsIndent = null;
      inPortList = false;
      const top = /^([A-Za-z0-9_.-]+)\s*:[ \t]*(.*)$/.exec(content);
      if (top) {
        const key = top[1];
        if (key === 'services') {
          hasServices = true;
          servicesAt = lineNo;
          inServices = true;
        } else if (key === 'version') {
          warn(lineNo, 'version 字段已废弃，新版 Compose 可直接省略。');
        }
        recordKey(lineNo, 0, key);
      }
      continue;
    }

    const keyLine = /^([A-Za-z0-9][A-Za-z0-9_.-]*)\s*:\s*(.*)$/.exec(content);
    if (keyLine) recordKey(lineNo, indent, keyLine[1]);

    if (!inServices || servicesAt === 0 || lineNo <= servicesAt) continue;

    if (serviceIndent === null) serviceIndent = indent;

    if (indent === serviceIndent) {
      const svc = /^([A-Za-z0-9][A-Za-z0-9_.-]*)\s*:\s*(.*)$/.exec(content);
      if (svc) {
        currentService = svc[1];
        if (!serviceMeta.has(currentService)) {
          serviceMeta.set(currentService, { line: lineNo, indent, hasImage: false, hasBuild: false });
          services.push(currentService);
        }
        portsIndent = null;
        inPortList = false;
        continue;
      }
      error(lineNo, 'services 下应为「服务名:」形式的映射，当前行无法识别。');
      continue;
    }

    if (!currentService) continue;
    const meta = serviceMeta.get(currentService);

    if (inPortList) {
      if (content.startsWith('-') && indent > portsIndent) {
        if (/^-\s*(target|published|host_ip|protocol|mode)\s*:/.test(content)) continue; // 长语法，跳过
        const item = content.replace(/^-\s*/, '').trim();
        if (item.startsWith('{')) continue;
        const parsed = analysePort(item);
        if (parsed.error) {
          error(lineNo, parsed.error);
        } else {
          const cleaned = stripQuotesAndComment(item).trim();
          result.ports.push(cleaned);
          if (parsed.hostPort !== null) {
            const key = `${parsed.hostPort}/${parsed.protocol || 'tcp'}`;
            const entry = portOccupancy.get(key) || [];
            entry.push({ service: currentService, line: lineNo, port: parsed.hostPort, protocol: parsed.protocol || 'tcp' });
            portOccupancy.set(key, entry);
          }
        }
        continue;
      }
      inPortList = false;
      portsIndent = null;
    }

    const child = /^([A-Za-z0-9][A-Za-z0-9_.-]*)\s*:\s*(.*)$/.exec(content);
    if (!child) continue;
    const key = child[1];
    if (key === 'ports') {
      const inline = child[2].trim();
      if (inline.startsWith('[')) {
        const inner = inline.replace(/^[[]/, '').replace(/[]]$/, '');
        for (const part of inner.split(',')) {
          const item = part.trim();
          if (!item) continue;
          const parsed = analysePort(item);
          if (parsed.error) {
            error(lineNo, parsed.error);
          } else {
            result.ports.push(stripQuotesAndComment(item).trim());
            if (parsed.hostPort !== null) {
              const key = `${parsed.hostPort}/${parsed.protocol || 'tcp'}`;
              const entry = portOccupancy.get(key) || [];
              entry.push({ service: currentService, line: lineNo, port: parsed.hostPort, protocol: parsed.protocol || 'tcp' });
              portOccupancy.set(key, entry);
            }
          }
        }
        continue;
      }
      if (inline !== '') {
        error(lineNo, `ports 必须是列表（如 "- \"8080:80\""）或流式数组，当前值 "${inline}" 无法解析。`);
        continue;
      }
      inPortList = true;
      portsIndent = indent;
      continue;
    }
    if (key === 'image') meta.hasImage = true;
    else if (key === 'build') meta.hasBuild = true;
  }

  if (!hasServices) {
    error(1, '缺少顶层 "services:" 节点，Compose 文件必须以 services 开头。');
  } else if (services.length === 0) {
    error(servicesAt || 1, 'services 节点下未解析到任何服务名。');
  }

  for (const name of services) {
    const meta = serviceMeta.get(name);
    if (meta && !meta.hasImage && !meta.hasBuild) {
      warn(meta.line, `服务 "${name}" 未声明 image 或 build，无法构建或启动。`);
    }
  }

  for (const entries of portOccupancy.values()) {
    if (entries.length <= 1) continue;
    const first = entries[0];
    for (let k = 1; k < entries.length; k += 1) {
      const protoLabel = entries[k].protocol === 'tcp' ? '' : `/${entries[k].protocol}`;
      warn(entries[k].line,
        `宿主机端口 ${entries[k].port}${protoLabel} 已被服务 "${first.service}"（第 ${first.line} 行）占用，启动时会端口冲突。`);
    }
  }

  // 明显的冒号语法错误：键与值之间缺少空格
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('-')) continue;
    if (trimmed.startsWith('"') || trimmed.startsWith("'") || trimmed.startsWith('{') || trimmed.startsWith('[')) continue;
    const bad = /^([A-Za-z0-9_][A-Za-z0-9_.-]*):([^\s].*)$/.exec(trimmed);
    if (bad) {
      error(i + 1, `键 "${bad[1]}" 的冒号后缺少空格，"${trimmed}" 会被 YAML 当作纯标量。`);
    }
  }

  // 变量引用：${VAR} / ${VAR:-default} / ${VAR:?err}
  const envMap = parseEnvFile(envText || '');
  const refRegex = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?-|:?\?|:?\+|-|\?|\+)([^}]*))?\}/g;
  const bareRegex = /(^|[^$\u0000])\$([A-Za-z_][A-Za-z0-9_]*)/g;
  const envRefs = new Map();

  const registerRef = (name, lineNo, op) => {
    if (!name) return;
    const hasDefault = op === ':-' || op === '-' || op === ':+' || op === '+';
    const required = op === ':?' || op === '?';
    const entry = envRefs.get(name) || { name, line: lineNo, hasDefault: false, required: false };
    entry.hasDefault = entry.hasDefault || hasDefault;
    entry.required = entry.required || required;
    envRefs.set(name, entry);
  };

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const scan = lines[i].replace(/\$\$/g, '\u0000');
    for (const match of scan.matchAll(refRegex)) registerRef(match[1], i + 1, match[2] || '');
    for (const match of scan.matchAll(bareRegex)) registerRef(match[2], i + 1, '');
  }

  for (const entry of envRefs.values()) {
    result.envRefs.push(entry.name);
    if (envMap.has(entry.name)) continue;
    if (entry.required) {
      error(entry.line, `变量 \${${entry.name}} 为必填（:? 语法），但 .env 中未定义，Compose 会直接失败。`);
    } else if (!entry.hasDefault) {
      warn(entry.line, `变量 \${${entry.name}} 未在 .env 中定义且无默认值，运行时将展开为空。`);
    }
  }

  result.services = services;
  result.ok = result.errors.length === 0;
  return result;
}

/** 读取 .env：支持 export、引号、空行、注释、行尾注释与跨行引号 */
export function parseEnvFile(envText) {
  const map = new Map();
  if (typeof envText !== 'string' || envText.trim() === '') return map;
  const lines = envText.replace(/\r\n?/g, '\n').split('\n');

  const findClosingQuote = (body, quote) => {
    for (let i = 0; i < body.length; i += 1) {
      if (quote === '"' && body[i] === '\\') { i += 1; continue; }
      if (body[i] === quote) return i;
    }
    return -1;
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    i += 1;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*(.*)$/.exec(trimmed);
    if (!match) continue;

    const key = match[1];
    let value = match[2] == null ? '' : match[2];

    if (value.startsWith('"') || value.startsWith("'")) {
      const quote = value[0];
      let body = value.slice(1);
      let end = findClosingQuote(body, quote);
      while (end < 0 && i < lines.length) {
        body += `\n${lines[i]}`;
        i += 1;
        end = findClosingQuote(body, quote);
      }
      const inner = end >= 0 ? body.slice(0, end) : body;
      value = quote === '"'
        ? inner.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\')
        : inner;
    } else {
      value = value.replace(/\s+#.*$/, '').trim();
    }

    map.set(key, value);
  }
  return map;
}

/** UTF-8 字节长度 */
export function byteLength(str) {
  if (typeof str !== 'string') {
    if (str === null || str === undefined) return 0;
    str = String(str);
  }
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(str).length;
  }
  let bytes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) { bytes += 4; i += 1; } else bytes += 3;
  }
  return bytes;
}
