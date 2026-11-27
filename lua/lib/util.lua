-- lua/lib/util.lua
-- 通用工具：JSON 响应、请求体解析、时间 / 容量 / 百分比格式化等。
-- 目标运行时：Extension-Host v0.3.x（GopherLua，Lua 5.1 语法）。

local M = {}

-- ---------------------------------------------------------------------------
-- JSON 辅助
-- ---------------------------------------------------------------------------

function M.array(tbl)
  if tbl == nil then
    return host.json.array()
  end
  return host.json.array(tbl)
end

function M.json_response(status, data)
  return {
    status = status or 200,
    headers = {
      ["content-type"] = "application/json; charset=utf-8",
      ["cache-control"] = "no-store",
    },
    body = host.json.encode(data),
  }
end

function M.decode_json_body(request)
  local body = request and request.body or ""
  if type(body) ~= "string" then
    body = tostring(body)
  end
  if M.trim(body) == "" then
    return {}
  end

  local ok, decoded = pcall(host.json.decode, body)
  if not ok then
    return nil, "请求体不是有效的 JSON：" .. tostring(decoded)
  end
  if type(decoded) ~= "table" then
    return nil, "请求体必须是 JSON 对象或数组"
  end
  return decoded
end

function M.parse_ndjson(text)
  if type(text) ~= "string" or M.trim(text) == "" then
    return {}
  end

  local trimmed = M.trim(text)
  if trimmed:sub(1, 1) == "[" then
    local ok, decoded = pcall(host.json.decode, trimmed)
    if not ok or type(decoded) ~= "table" then
      return {}
    end
    return decoded
  end

  local out = {}
  for _, line in ipairs(M.split_lines(text)) do
    local item = M.trim(line)
    if item ~= "" then
      local ok, decoded = pcall(host.json.decode, item)
      if ok and type(decoded) == "table" then
        out[#out + 1] = decoded
      end
    end
  end
  return out
end

-- ---------------------------------------------------------------------------
-- 字符串辅助
-- ---------------------------------------------------------------------------

function M.trim(s)
  if s == nil then
    return ""
  end
  if type(s) ~= "string" then
    s = tostring(s)
  end
  return (s:match("^%s*(.-)%s*$")) or ""
end

function M.split(str, sep)
  str = str or ""
  if type(str) ~= "string" then
    str = tostring(str)
  end
  if sep == nil or sep == "" then
    return { str }
  end

  local out = {}
  local pos = 1
  while true do
    local first, last = str:find(sep, pos, true)
    if not first then
      out[#out + 1] = str:sub(pos)
      break
    end
    out[#out + 1] = str:sub(pos, first - 1)
    pos = last + 1
  end
  return out
end

function M.split_lines(str)
  if str == nil then
    return {}
  end
  if type(str) ~= "string" then
    str = tostring(str)
  end

  local out = {}
  local pos = 1
  while true do
    local first = str:find("\n", pos, true)
    if not first then
      local tail = str:sub(pos)
      if tail ~= "" then
        if tail:sub(-1) == "\r" then
          tail = tail:sub(1, -2)
        end
        out[#out + 1] = tail
      end
      break
    end

    local line = str:sub(pos, first - 1)
    if line:sub(-1) == "\r" then
      line = line:sub(1, -2)
    end
    out[#out + 1] = line
    pos = first + 1
  end
  return out
end

-- ---------------------------------------------------------------------------
-- 数值辅助
-- ---------------------------------------------------------------------------

function M.round1(n)
  return math.floor((tonumber(n) or 0) * 10 + 0.5) / 10
end

local BYTE_UNITS = {
  b = 1,
  -- IEC：1024 进制
  kib = 1024,
  mib = 1024 * 1024,
  gib = 1024 * 1024 * 1024,
  tib = 1024 * 1024 * 1024 * 1024,
  pib = 1024 * 1024 * 1024 * 1024 * 1024,
  -- SI：1000 进制
  kb = 1000,
  mb = 1000 * 1000,
  gb = 1000 * 1000 * 1000,
  tb = 1000 * 1000 * 1000 * 1000,
  pb = 1000 * 1000 * 1000 * 1000 * 1000,
  -- 裸单位：1024 进制
  k = 1024,
  m = 1024 * 1024,
  g = 1024 * 1024 * 1024,
  t = 1024 * 1024 * 1024 * 1024,
}

function M.parse_bytes(str)
  if str == nil then
    return 0
  end
  if type(str) == "number" then
    return math.floor(str + 0.5)
  end
  if type(str) ~= "string" then
    return 0
  end

  local s = M.trim(str)
  if s == "" then
    return 0
  end

  -- 去掉尾部注释，例如 "11.23GB (88%)" / "42.9MB (12%)"
  s = s:gsub("%s*%b()%s*$", "")
  s = M.trim(s)

  local num, unit = s:match("^([%d%.]+)%s*([%a]*)$")
  if not num then
    return 0
  end

  local value = tonumber(num)
  if not value then
    return 0
  end

  local mult
  if unit == nil or unit == "" then
    mult = 1
  else
    mult = BYTE_UNITS[unit:lower()]
  end
  if not mult then
    return 0
  end

  return math.floor(value * mult + 0.5)
end

function M.parse_io_pair(str)
  if type(str) ~= "string" then
    return 0, 0
  end
  local a, b = str:match("^(.-)%s*/%s*(.-)$")
  if not a then
    return M.parse_bytes(str), 0
  end
  return M.parse_bytes(a), M.parse_bytes(b)
end

function M.parse_percent(str)
  if type(str) == "number" then
    return M.round1(str)
  end
  if type(str) ~= "string" then
    return 0
  end
  local num = str:match("^%s*([%-%+]?%d+%.?%d*)")
  if not num then
    return 0
  end
  return M.round1(tonumber(num) or 0)
end

function M.short_id(id, len)
  if type(id) ~= "string" then
    return ""
  end
  local s = id:gsub("^sha256:", "")
  return s:sub(1, tonumber(len) or 12)
end

-- ---------------------------------------------------------------------------
-- 时间辅助（全部按 UTC 计算，不依赖本地时区）
-- ---------------------------------------------------------------------------

function M.iso_now()
  return os.date("!%Y-%m-%dT%H:%M:%SZ")
end

function M.now_ms()
  return os.time() * 1000
end

-- Howard Hinnant days_from_civil：把公历日期换算成 1970-01-01 起的天数。
local function days_from_civil(y, m, d)
  if m <= 2 then
    y = y - 1
  end
  local era = math.floor(y / 400)
  local yoe = y - era * 400
  local mp = (m + 9) % 12
  local doy = math.floor((153 * mp + 2) / 5) + d - 1
  local doe = yoe * 365 + math.floor(yoe / 4) - math.floor(yoe / 100) + doy
  return era * 146097 + doe - 719468
end

function M.parse_timestamp_epoch(str)
  if str == nil then
    return nil
  end

  if type(str) == "number" then
    if str > 1e11 then
      return str / 1000
    end
    return str
  end
  if type(str) ~= "string" then
    return nil
  end

  local s = M.trim(str)
  if s == "" then
    return nil
  end

  -- 纯数字：Unix 秒或毫秒（> 1e11 视为毫秒）
  if s:match("^%-?%d+%.?%d*$") then
    local n = tonumber(s)
    if not n then
      return nil
    end
    if n > 1e11 then
      return n / 1000
    end
    return n
  end

  -- RFC3339 / Docker 时间戳共用同一前缀：
  --   2026-11-24T12:25:03.123Z
  --   2026-11-24T12:25:03+08:00
  --   2026-11-24 20:25:03 +0800 CST
  --   2026-11-27 00:19:26.1401521 +0000 UTC
  local y, mo, d, h, mi, se, frac, rest =
    s:match("^(%d%d%d%d)%-(%d%d)%-(%d%d)[Tt ](%d%d):(%d%d):(%d%d)(%.?%d*)(.*)$")
  if not y then
    return nil
  end

  y, mo, d = tonumber(y), tonumber(mo), tonumber(d)
  h, mi, se = tonumber(h), tonumber(mi), tonumber(se)
  if not (y and mo and d and h and mi and se) then
    return nil
  end

  local frac_seconds = 0
  if frac and frac ~= "" then
    frac_seconds = tonumber("0" .. frac) or 0
  end

  local seconds = days_from_civil(y, mo, d) * 86400
    + h * 3600 + mi * 60 + se + frac_seconds

  rest = M.trim(rest or "")
  if rest ~= "" then
    local sign, zh, zm = rest:match("^([%+%-])(%d%d):?(%d%d)")
    if sign then
      local offset = tonumber(zh) * 3600 + tonumber(zm) * 60
      if sign == "-" then
        offset = -offset
      end
      seconds = seconds - offset
    end
    -- "Z" 或其它尾部标记按 UTC 处理
  end

  return seconds
end

function M.epoch_to_iso(epoch)
  if type(epoch) ~= "number" then
    return ""
  end
  return os.date("!%Y-%m-%dT%H:%M:%SZ", math.floor(epoch))
end

function M.normalize_timestamp(str)
  if str == nil then
    return ""
  end
  if type(str) == "number" then
    local epoch = M.parse_timestamp_epoch(str)
    if not epoch then
      return tostring(str)
    end
    return M.epoch_to_iso(epoch)
  end
  if type(str) ~= "string" then
    return ""
  end
  if M.trim(str) == "" then
    return ""
  end

  local epoch = M.parse_timestamp_epoch(str)
  if not epoch then
    return str
  end
  return M.epoch_to_iso(epoch)
end

-- ---------------------------------------------------------------------------
-- 其它格式化 / 校验
-- ---------------------------------------------------------------------------

function M.parse_kv_csv(str)
  local out = {}
  if type(str) ~= "string" or M.trim(str) == "" then
    return out
  end

  for _, pair in ipairs(M.split(str, ",")) do
    local p = M.trim(pair)
    if p ~= "" then
      local k, v = p:match("^([^=]+)=(.*)$")
      if k then
        out[k] = v
      else
        out[p] = ""
      end
    end
  end
  return out
end

local SENSITIVE_ENV_KEYS = {
  "PASSWORD",
  "PASSWD",
  "SECRET",
  "TOKEN",
  "CREDENTIAL",
  "AUTH",
  "PRIVATE",
  "_KEY",
  "KEY",
}

function M.is_sensitive_env(key)
  if type(key) ~= "string" then
    return false
  end
  local upper = key:upper()
  for _, needle in ipairs(SENSITIVE_ENV_KEYS) do
    if upper:find(needle, 1, true) then
      return true
    end
  end
  return false
end

function M.parse_bool(v)
  if v == true or v == 1 then
    return true
  end
  if type(v) == "string" then
    local s = v:lower()
    return s == "1" or s == "true" or s == "yes"
  end
  return false
end

function M.is_valid_name(name)
  return type(name) == "string"
    and name:match("^[A-Za-z0-9][A-Za-z0-9_.-]*$") ~= nil
end

local STATUS_LABELS = {
  running = "运行中",
  paused = "已暂停",
  restarting = "重启中",
  exited = "已停止",
  created = "已创建",
  dead = "已损坏",
  unhealthy = "异常",
  stopped = "已停止",
  partial = "部分运行",
  degraded = "降级",
}

function M.status_label(state)
  if type(state) ~= "string" then
    return ""
  end
  return STATUS_LABELS[state:lower()] or state
end

function M.port_to_text(port)
  if port == nil then
    return ""
  end
  if type(port) == "string" then
    return M.trim(port)
  end
  if type(port) ~= "table" then
    return ""
  end

  local proto = port.type or port.protocol or port.proto or "tcp"
  local private = port.privatePort or port.private_port or port.containerPort or port.container_port or port.target
    or port.PrivatePort or port.container
  local public = port.publicPort or port.public_port or port.hostPort or port.host_port or port.published
    or port.PublicPort or port.host
  local ip = port.ip or port.host_ip or port.HostIp or port.hostIp or ""

  if private == nil then
    return ""
  end

  local base = tostring(private) .. "/" .. tostring(proto)
  if public == nil or tostring(public) == "" or tostring(public) == "0" then
    return base
  end

  local prefix = ""
  if ip ~= nil and tostring(ip) ~= "" then
    prefix = tostring(ip) .. ":"
  end
  return prefix .. tostring(public) .. "->" .. base
end

return M
