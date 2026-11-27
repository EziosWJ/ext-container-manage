-- lua/engines/common.lua
-- Docker / Podman 引擎共享的常量、归一化与参数构建工具。
-- 目标运行时：Extension-Host v0.3.x（GopherLua，Lua 5.1 语法）。

local util = require("lib.util")
local errors = require("lib.errors")

local M = {}

-- ---------------------------------------------------------------------------
-- 能力矩阵与内置网络
-- ---------------------------------------------------------------------------

M.CAP_DOCKER = {
  compose = true,
  pods = false,
  quadlet = false,
  stats = true,
  terminal = true,
  prune = true,
  buildCache = true,
}

M.CAP_PODMAN = {
  compose = true,
  pods = true,
  quadlet = true,
  stats = true,
  terminal = true,
  prune = true,
  buildCache = false,
}

M.BUILTIN_NETWORKS = {
  bridge = true,
  host = true,
  none = true,
  podman = true,
}

-- ---------------------------------------------------------------------------
-- 基础辅助
-- ---------------------------------------------------------------------------

function M.copy_table(t)
  local out = {}
  if type(t) == "table" then
    for key, value in pairs(t) do
      out[key] = value
    end
  end
  return out
end

function M.zero_counts()
  return {
    containersRunning = 0,
    containersStopped = 0,
    containersUnhealthy = 0,
    containersTotal = 0,
    composeRunning = 0,
    composeTotal = 0,
    imagesTotal = 0,
    imagesDangling = 0,
    imagesSizeBytes = 0,
    networksTotal = 0,
    volumesTotal = 0,
    volumesUnused = 0,
    podsRunning = 0,
    podsTotal = 0,
    quadletsTotal = 0,
  }
end

-- ---------------------------------------------------------------------------
-- 状态 / 健康 / 运行时长
-- ---------------------------------------------------------------------------

local STATE_ALIASES = {
  stopped = "exited",
  configured = "created",
  removing = "exited",
}

function M.normalize_state(state_str)
  local state = util.trim(state_str):lower()
  if state == "" then
    return ""
  end
  return STATE_ALIASES[state] or state
end

local HEALTH_VALUES = {
  healthy = true,
  unhealthy = true,
  starting = true,
}

function M.normalize_health(health_str)
  local health = util.trim(health_str):lower()
  if health == "" or health == "none" then
    return nil
  end
  if HEALTH_VALUES[health] then
    return health
  end
  return nil
end

function M.compute_uptime_seconds(state, started_at)
  local state_name = M.normalize_state(state)
  if state_name ~= "running" and state_name ~= "paused" and state_name ~= "restarting" then
    return 0
  end

  local epoch = util.parse_timestamp_epoch(started_at)
  if type(epoch) ~= "number" or epoch <= 0 then
    return 0
  end

  local now = os.time()
  if epoch >= now then
    return 0
  end
  return math.max(0, math.floor(now - epoch))
end

-- ---------------------------------------------------------------------------
-- 端口
-- ---------------------------------------------------------------------------

local function to_integer(value)
  if type(value) == "number" then
    if value ~= value or value == math.huge or value == -math.huge then
      return nil
    end
    return math.floor(value)
  end
  if type(value) == "string" then
    local text = util.trim(value)
    if text == "" then
      return nil
    end
    local number = tonumber(text)
    if not number or number ~= number or number == math.huge or number == -math.huge then
      return nil
    end
    return math.floor(number)
  end
  return nil
end

local function normalize_protocol(value)
  if type(value) ~= "string" then
    return "tcp"
  end
  local protocol = util.trim(value):lower()
  if protocol == "" then
    return "tcp"
  end
  return protocol
end

local function normalize_ip(value)
  if type(value) ~= "string" then
    return "0.0.0.0"
  end
  local ip = util.trim(value)
  if ip == "" then
    return "0.0.0.0"
  end
  -- 统一使用带方括号的 IPv6 写法，便于 port_to_text / UI 直接拼接。
  if ip:find(":", 1, true) and ip:sub(1, 1) ~= "[" then
    return "[" .. ip .. "]"
  end
  return ip
end

local function make_port(ip, public_value, private_value, protocol_value)
  local private_port = to_integer(private_value)
  if private_port == nil or private_port <= 0 then
    return nil
  end

  local public_port = to_integer(public_value)
  if public_port ~= nil and public_port <= 0 then
    public_port = nil
  end

  return {
    ip = normalize_ip(ip),
    publicPort = public_port,
    privatePort = private_port,
    type = normalize_protocol(protocol_value),
  }
end

local function parse_port_table(spec)
  local ip = spec.ip
  if ip == nil then ip = spec.hostIp end
  if ip == nil then ip = spec.HostIp end
  if ip == nil then ip = spec.host_ip end

  local public_value = spec.publicPort
  if public_value == nil then public_value = spec.hostPort end
  if public_value == nil then public_value = spec.host_port end
  if public_value == nil then public_value = spec.PublicPort end
  if public_value == nil then public_value = spec.published end

  local private_value = spec.privatePort
  if private_value == nil then private_value = spec.containerPort end
  if private_value == nil then private_value = spec.container_port end
  if private_value == nil then private_value = spec.PrivatePort end
  if private_value == nil then private_value = spec.target end
  if private_value == nil then private_value = spec.container end

  local protocol_value = spec.type
  if protocol_value == nil then protocol_value = spec.protocol end
  if protocol_value == nil then protocol_value = spec.proto end
  if protocol_value == nil then protocol_value = spec.Type end
  if protocol_value == nil then protocol_value = spec.Protocol end

  return make_port(ip, public_value, private_value, protocol_value)
end

local function strip_wrapping_quotes(value)
  local text = util.trim(value)
  if #text >= 2 then
    local first = text:sub(1, 1)
    local last = text:sub(-1)
    if (first == '"' and last == '"') or (first == "'" and last == "'") then
      return util.trim(text:sub(2, -2))
    end
  end
  return text
end

local function split_protocol(spec)
  local base, protocol = spec:match("^(.-)/([%a]+)$")
  if base then
    return base, protocol
  end
  return spec, nil
end

-- "0.0.0.0:8080->80" / "[::]:5432->5432" / "8080->80"
local function parse_arrow_spec(spec)
  local arrow = spec:find("->", 1, true)
  if not arrow then
    return nil
  end

  local left = util.trim(spec:sub(1, arrow - 1))
  local private_value = util.trim(spec:sub(arrow + 2))
  local ip = nil
  local public_value = nil

  if left:sub(1, 1) == "[" then
    local host_ip, host_port = left:match("^%[([^%]]*)%]:(%d+)$")
    if not host_ip then
      return nil
    end
    ip = host_ip
    public_value = host_port
  else
    -- 用最后一个冒号切分，兼容未加方括号的 IPv6 写法。
    local host_ip, host_port = left:match("^(.*):(%d+)$")
    if host_ip then
      ip = util.trim(host_ip)
      public_value = host_port
    else
      public_value = left
    end
  end

  return ip, public_value, private_value
end

-- "127.0.0.1:5432:5432" / "[::]:5432:5432" / "8080:80" / "80"
local function parse_run_spec(spec)
  if spec:sub(1, 1) == "[" then
    local ip, public_value, private_value = spec:match("^%[([^%]]*)%]:(%d+):(%d+)$")
    if not ip then
      return nil
    end
    return ip, public_value, private_value
  end

  local parts = util.split(spec, ":")
  if #parts == 1 then
    return nil, nil, parts[1]
  end
  if #parts == 2 then
    return nil, parts[1], parts[2]
  end

  local ip_parts = {}
  for i = 1, #parts - 2 do
    ip_parts[#ip_parts + 1] = parts[i]
  end
  return table.concat(ip_parts, ":"), parts[#parts - 1], parts[#parts]
end

function M.parse_port_spec(spec)
  if type(spec) == "table" then
    return parse_port_table(spec)
  end
  if type(spec) ~= "string" then
    return nil
  end

  local text = strip_wrapping_quotes(spec)
  if text == "" then
    return nil
  end

  local base, protocol = split_protocol(text)
  local ip, public_value, private_value
  if base:find("->", 1, true) then
    ip, public_value, private_value = parse_arrow_spec(base)
  else
    ip, public_value, private_value = parse_run_spec(base)
  end

  if private_value == nil then
    return nil
  end
  return make_port(ip, public_value, private_value, protocol)
end

local function canonical_ip(ip)
  local text = tostring(ip or ""):lower()
  if text:sub(1, 1) == "[" and text:sub(-1) == "]" then
    text = text:sub(2, -2)
  end
  return text
end

local function port_key(port)
  return canonical_ip(port.ip) .. "|"
    .. tostring(port.publicPort or "") .. "|"
    .. tostring(port.privatePort) .. "|"
    .. tostring(port.type or "tcp")
end

local function port_binding_key(port)
  return tostring(port.publicPort or "") .. "|"
    .. tostring(port.privatePort) .. "|"
    .. tostring(port.type or "tcp")
end

-- 去重；当 0.0.0.0 与 [::] 指向同一发布规则时，只保留 IPv4 通配地址。
local function dedupe_ports(ports)
  local unique = {}
  local seen = {}
  for i = 1, #ports do
    local port = ports[i]
    local key = port_key(port)
    if not seen[key] then
      seen[key] = true
      unique[#unique + 1] = port
    end
  end

  local wildcard = {}
  for i = 1, #unique do
    local port = unique[i]
    if canonical_ip(port.ip) == "0.0.0.0" then
      wildcard[port_binding_key(port)] = true
    end
  end

  local filtered = {}
  for i = 1, #unique do
    local port = unique[i]
    if canonical_ip(port.ip) ~= "::" or not wildcard[port_binding_key(port)] then
      filtered[#filtered + 1] = port
    end
  end
  return filtered
end

function M.parse_ports_string(ports_str)
  local ports = {}
  if type(ports_str) ~= "string" then
    return ports
  end

  for _, raw in ipairs(util.split(ports_str, ",")) do
    local entry = util.trim(raw)
    if entry ~= "" then
      local port = M.parse_port_spec(entry)
      if port then
        ports[#ports + 1] = port
      end
    end
  end

  return dedupe_ports(ports)
end

local function inspect_sort(a, b)
  if a.privatePort ~= b.privatePort then
    return a.privatePort < b.privatePort
  end
  local a_type = tostring(a.type or "")
  local b_type = tostring(b.type or "")
  if a_type ~= b_type then
    return a_type < b_type
  end
  if a.publicPort ~= b.publicPort then
    if a.publicPort == nil then return true end
    if b.publicPort == nil then return false end
    return a.publicPort < b.publicPort
  end
  return tostring(a.ip or "") < tostring(b.ip or "")
end

function M.parse_inspect_ports(port_map)
  local ports = {}
  if type(port_map) ~= "table" then
    return ports
  end

  for raw_key, bindings in pairs(port_map) do
    if type(raw_key) == "string" then
      local private_text, protocol = raw_key:match("^(%d+)/([%a]+)$")
      if not private_text then
        private_text = raw_key:match("^(%d+)$")
        protocol = "tcp"
      end

      local private_port = to_integer(private_text)
      if private_port and private_port > 0 then
        local added = false
        if type(bindings) == "table" then
          -- 兼容单个 binding 与 binding 数组
          if bindings.HostPort ~= nil or bindings.HostIp ~= nil
            or bindings.hostPort ~= nil or bindings.hostIp ~= nil then
            bindings = { bindings }
          end

          for i = 1, #bindings do
            local binding = bindings[i]
            if type(binding) == "table" then
              local port = make_port(
                binding.HostIp or binding.hostIp or binding.ip,
                binding.HostPort or binding.hostPort or binding.publicPort,
                private_port,
                protocol
              )
              if port then
                ports[#ports + 1] = port
                added = true
              end
            end
          end
        end

        if not added then
          ports[#ports + 1] = {
            ip = "0.0.0.0",
            publicPort = nil,
            privatePort = private_port,
            type = normalize_protocol(protocol),
          }
        end
      end
    end
  end

  ports = dedupe_ports(ports)
  table.sort(ports, inspect_sort)
  return ports
end

function M.ports_text(ports)
  if type(ports) == "string" then
    return util.trim(ports)
  end
  if type(ports) ~= "table" then
    return ""
  end

  local parts = {}
  for i = 1, #ports do
    local text = util.port_to_text(ports[i])
    if text ~= "" then
      parts[#parts + 1] = text
    end
  end
  return table.concat(parts, ", ")
end

-- ---------------------------------------------------------------------------
-- 环境变量 / 挂载
-- ---------------------------------------------------------------------------

local function sorted_string_keys(t)
  local keys = {}
  for key in pairs(t) do
    if type(key) == "string" then
      keys[#keys + 1] = key
    end
  end
  table.sort(keys)
  return keys
end

local function is_array(t)
  if type(t) ~= "table" then
    return false
  end

  local count = 0
  local max_index = 0
  local only_integers = true
  for key in pairs(t) do
    count = count + 1
    if type(key) == "number" and key >= 1 and key == math.floor(key) then
      if key > max_index then
        max_index = key
      end
    else
      only_integers = false
    end
  end
  return count == 0 or (only_integers and max_index == count)
end

function M.parse_env_list(env_arr)
  local items = {}
  if env_arr == nil then
    return util.array(items)
  end
  if type(env_arr) ~= "table" then
    env_arr = { tostring(env_arr) }
  end

  local function append(key, value)
    key = util.trim(key)
    if key == "" then
      return
    end
    items[#items + 1] = {
      key = key,
      value = value == nil and "" or tostring(value),
      sensitive = util.is_sensitive_env(key),
    }
  end

  if is_array(env_arr) then
    for i = 1, #env_arr do
      local entry = env_arr[i]
      if type(entry) == "string" then
        local key, value = entry:match("^([^=]+)=(.*)$")
        if key then
          append(key, value)
        else
          append(entry, "")
        end
      elseif type(entry) == "table" then
        local key = entry.key
        if key == nil then key = entry.Key end
        if key == nil then key = entry.name end
        if key == nil then key = entry.Name end
        if key ~= nil then
          local value = entry.value
          if value == nil then value = entry.Value end
          append(key, value)
        end
      end
    end
  else
    local keys = sorted_string_keys(env_arr)
    for i = 1, #keys do
      append(keys[i], env_arr[keys[i]])
    end
  end

  return util.array(items)
end

function M.parse_mounts(mounts_arr)
  local items = {}
  if type(mounts_arr) ~= "table" then
    return util.array(items)
  end

  for i = 1, #mounts_arr do
    local mount = mounts_arr[i]
    if type(mount) == "table" then
      local read_only = mount.RW == false or mount.Mode == "ro"
      items[#items + 1] = {
        type = mount.Type or "volume",
        name = mount.Name or "",
        source = mount.Source or "",
        destination = mount.Destination or "",
        mode = read_only and "ro" or "rw",
      }
    end
  end

  return util.array(items)
end

-- ---------------------------------------------------------------------------
-- 日志
-- ---------------------------------------------------------------------------

local LOG_TS_PATTERN =
  "^(%d%d%d%d%-%d%d%-%d%dT%d%d:%d%d:%d%d%.?%d*[Zz%+%-]?[%d:]*)[ \t]+(.*)$"

local function infer_log_level(stream, message)
  if stream == "stderr" then
    return "error"
  end

  local text = message:lower()
  if text:find("error", 1, true) or text:find("fatal", 1, true)
    or text:find("panic", 1, true) or text:find("exception", 1, true) then
    return "error"
  end
  if text:find("warn", 1, true) then
    return "warn"
  end
  if text:find("debug", 1, true) then
    return "debug"
  end
  return "info"
end

local function sort_log_lines(lines)
  if #lines < 2 then
    return
  end

  local index_of = {}
  local all_have_ts = true
  local all_parse = true
  for i = 1, #lines do
    local line = lines[i]
    index_of[line] = i
    if line.ts == nil then
      all_have_ts = false
    elseif util.parse_timestamp_epoch(line.ts) == nil then
      all_parse = false
    end
  end
  if not all_have_ts then
    return
  end

  if all_parse then
    table.sort(lines, function(a, b)
      local a_epoch = util.parse_timestamp_epoch(a.ts)
      local b_epoch = util.parse_timestamp_epoch(b.ts)
      if a_epoch == b_epoch then
        return index_of[a] < index_of[b]
      end
      return a_epoch < b_epoch
    end)
    return
  end

  table.sort(lines, function(a, b)
    if a.ts == b.ts then
      return index_of[a] < index_of[b]
    end
    return a.ts < b.ts
  end)
end

function M.parse_log_lines(stdout_str, stderr_str, options)
  if type(options) ~= "table" then
    options = {}
  end

  local lines = {}

  local function append_stream(text, stream)
    if type(text) ~= "string" or text == "" then
      return
    end
    for _, raw in ipairs(util.split_lines(text)) do
      local ts, message = raw:match(LOG_TS_PATTERN)
      if ts then
        lines[#lines + 1] = {
          ts = ts,
          level = infer_log_level(stream, message),
          stream = stream,
          message = message,
        }
      else
        lines[#lines + 1] = {
          level = infer_log_level(stream, raw),
          stream = stream,
          message = raw,
        }
      end
    end
  end

  append_stream(stdout_str, "stdout")
  append_stream(stderr_str, "stderr")

  sort_log_lines(lines)

  local search = options.search
  if type(search) == "string" and util.trim(search) ~= "" then
    local needle = util.trim(search):lower()
    local filtered = {}
    for i = 1, #lines do
      if lines[i].message:lower():find(needle, 1, true) then
        filtered[#filtered + 1] = lines[i]
      end
    end
    lines = filtered
  end

  local tail = tonumber(options.tail)
  if tail ~= nil then
    tail = math.floor(tail)
    if tail < 0 then
      tail = 0
    end
    if #lines > tail then
      local trimmed = {}
      local start = #lines - tail + 1
      for i = start, #lines do
        trimmed[#trimmed + 1] = lines[i]
      end
      lines = trimmed
    end
  end

  for i = 1, #lines do
    lines[i].seq = i
  end

  return util.array(lines)
end

-- ---------------------------------------------------------------------------
-- docker/podman run 参数
-- ---------------------------------------------------------------------------

local RESTART_POLICIES = {
  no = true,
  always = true,
  ["unless-stopped"] = true,
  ["on-failure"] = true,
}

local function normalize_list(value)
  if value == nil then
    return {}
  end
  if type(value) == "table" then
    if is_array(value) then
      return value
    end
    return { value }
  end
  return { value }
end

local function format_port_ip(ip)
  if type(ip) ~= "string" then
    return nil
  end
  local text = util.trim(ip)
  if text == "" or text == "0.0.0.0" then
    return nil
  end
  if text:find(":", 1, true) and text:sub(1, 1) ~= "[" then
    return "[" .. text .. "]"
  end
  return text
end

local function format_port_arg(port)
  local protocol = port.type or "tcp"
  local private_port = tostring(port.privatePort)
  if port.publicPort == nil then
    return private_port .. "/" .. protocol
  end

  local ip = format_port_ip(port.ip)
  if ip then
    return ip .. ":" .. tostring(port.publicPort) .. ":" .. private_port .. "/" .. protocol
  end
  return tostring(port.publicPort) .. ":" .. private_port .. "/" .. protocol
end

local function append_ports(args, ports)
  local list = normalize_list(ports)
  for i = 1, #list do
    local entry = list[i]
    local port = nil
    if type(entry) == "string" or type(entry) == "table" then
      port = M.parse_port_spec(entry)
    end
    if port then
      args[#args + 1] = "-p"
      args[#args + 1] = format_port_arg(port)
    end
  end
end

local function append_volumes(args, volumes)
  local list = normalize_list(volumes)
  for i = 1, #list do
    local entry = list[i]
    local spec = nil

    if type(entry) == "string" then
      spec = util.trim(entry)
    elseif type(entry) == "table" then
      local source = entry.source
      if source == nil then source = entry.Source end
      if source == nil then source = entry.name end
      if source == nil then source = entry.Name end

      local destination = entry.destination
      if destination == nil then destination = entry.Destination end
      if destination == nil then destination = entry.target end
      if destination == nil then destination = entry.Target end

      if type(source) == "string" and type(destination) == "string" then
        source = util.trim(source)
        destination = util.trim(destination)
        if source ~= "" and destination ~= "" then
          spec = source .. ":" .. destination
          local mode = entry.mode
          if mode == nil then mode = entry.Mode end
          if type(mode) == "string" and util.trim(mode) ~= "" then
            spec = spec .. ":" .. util.trim(mode)
          end
        end
      end
    end

    if spec ~= nil and spec ~= "" then
      args[#args + 1] = "-v"
      args[#args + 1] = spec
    end
  end
end

local function append_env(args, env)
  if env == nil then
    return
  end
  if type(env) == "string" then
    if util.trim(env) ~= "" then
      args[#args + 1] = "-e"
      args[#args + 1] = env
    end
    return
  end
  if type(env) ~= "table" then
    return
  end

  local function append_spec(spec)
    if type(spec) == "string" and spec ~= "" then
      args[#args + 1] = "-e"
      args[#args + 1] = spec
    end
  end

  if is_array(env) then
    for i = 1, #env do
      local entry = env[i]
      if type(entry) == "string" then
        append_spec(entry)
      elseif type(entry) == "table" then
        local key = entry.key
        if key == nil then key = entry.Key end
        if key == nil then key = entry.name end
        if key == nil then key = entry.Name end
        if type(key) == "string" and key ~= "" then
          local value = entry.value
          if value == nil then value = entry.Value end
          if value == nil then value = "" end
          append_spec(key .. "=" .. tostring(value))
        end
      end
    end
    return
  end

  local keys = sorted_string_keys(env)
  for i = 1, #keys do
    local key = keys[i]
    if key ~= "" then
      append_spec(key .. "=" .. tostring(env[key]))
    end
  end
end

local function append_labels(args, labels)
  if labels == nil then
    return
  end
  if type(labels) == "string" then
    if util.trim(labels) ~= "" then
      args[#args + 1] = "--label"
      args[#args + 1] = labels
    end
    return
  end
  if type(labels) ~= "table" then
    return
  end

  if is_array(labels) then
    for i = 1, #labels do
      local entry = labels[i]
      if type(entry) == "string" and entry ~= "" then
        args[#args + 1] = "--label"
        args[#args + 1] = entry
      end
    end
    return
  end

  local keys = sorted_string_keys(labels)
  for i = 1, #keys do
    local key = keys[i]
    if key ~= "" then
      args[#args + 1] = "--label"
      args[#args + 1] = key .. "=" .. tostring(labels[key])
    end
  end
end

local function append_network(args, networks)
  local first = nil
  if type(networks) == "string" then
    first = networks
  elseif type(networks) == "table" then
    if is_array(networks) then
      first = networks[1]
    else
      first = networks.name or networks.Name
    end
  end

  if type(first) == "table" then
    first = first.name or first.Name
  end
  if type(first) == "string" and util.trim(first) ~= "" then
    args[#args + 1] = "--network"
    args[#args + 1] = util.trim(first)
  end
end

local function tokenize_command(command)
  local tokens = {}
  local current = {}
  local quote = nil
  local escaped = false

  for i = 1, #command do
    local char = command:sub(i, i)
    if escaped then
      current[#current + 1] = char
      escaped = false
    elseif char == "\\" and quote ~= "'" then
      escaped = true
    elseif quote then
      if char == quote then
        quote = nil
      else
        current[#current + 1] = char
      end
    elseif char == '"' or char == "'" then
      quote = char
    elseif char == " " or char == "\t" or char == "\n" or char == "\r" then
      if #current > 0 then
        tokens[#tokens + 1] = table.concat(current)
        current = {}
      end
    else
      current[#current + 1] = char
    end
  end

  if #current > 0 then
    tokens[#tokens + 1] = table.concat(current)
  end
  return tokens
end

local function append_command(args, command)
  if type(command) == "string" then
    if util.trim(command) ~= "" then
      local tokens = tokenize_command(command)
      for i = 1, #tokens do
        args[#args + 1] = tokens[i]
      end
    end
    return
  end

  if type(command) == "table" and is_array(command) then
    for i = 1, #command do
      local token = command[i]
      if type(token) == "string" then
        args[#args + 1] = token
      elseif type(token) == "number" then
        args[#args + 1] = tostring(token)
      end
    end
  end
end

function M.build_run_args(payload, kind)
  if type(payload) ~= "table" then
    return nil, errors.new("VALIDATION_ERROR", "创建参数必须是对象")
  end

  local binary = kind == "podman" and "podman" or "docker"

  if not util.is_valid_name(payload.name) then
    return nil, errors.new("VALIDATION_ERROR", "容器名称不合法", {
      details = "仅允许字母、数字、下划线、点和连字符，且不能以符号开头",
      command = binary .. " run --name <name> ...",
    })
  end

  local image = payload.image
  if type(image) ~= "string" or image == ""
    or image:find("%s") ~= nil or image:find("%z") ~= nil then
    return nil, errors.new("VALIDATION_ERROR", "镜像名称不合法", {
      details = "镜像名称必须是非空字符串，且不能包含空白字符或 NUL",
      command = binary .. " run --name <name> <image>",
    })
  end

  local args = { "run", "-d", "--name", payload.name }

  local restart_policy = payload.restartPolicy
  if type(restart_policy) == "string" then
    restart_policy = util.trim(restart_policy)
    if restart_policy ~= "" and
      (RESTART_POLICIES[restart_policy] or restart_policy:match("^on%-failure:%d+$")) then
      args[#args + 1] = "--restart"
      args[#args + 1] = restart_policy
    end
  end

  append_ports(args, payload.ports)
  append_volumes(args, payload.volumes)
  append_env(args, payload.env)
  append_labels(args, payload.labels)
  append_network(args, payload.networks)

  args[#args + 1] = image
  append_command(args, payload.command)

  return args, nil
end

-- ---------------------------------------------------------------------------
-- docker/podman system df
-- ---------------------------------------------------------------------------

local DF_TYPES = {
  images = { key = "images", label = "镜像" },
  containers = { key = "containers", label = "容器可写层" },
  ["local volumes"] = { key = "volumes", label = "存储卷" },
  volumes = { key = "volumes", label = "存储卷" },
  ["build cache"] = { key = "build-cache", label = "构建缓存" },
}

function M.parse_df_rows(rows, kind)
  local breakdown = {}
  local total_bytes = 0
  local reclaimable_bytes = 0

  if type(rows) ~= "table" then
    return {
      totalBytes = 0,
      reclaimableBytes = 0,
      breakdown = util.array(breakdown),
    }
  end

  local is_podman = type(kind) == "string" and kind:lower():find("podman", 1, true) ~= nil

  for i = 1, #rows do
    local row = rows[i]
    if type(row) == "table" then
      local raw_type = row.Type
      if raw_type == nil then raw_type = row.type end
      if raw_type == nil then raw_type = "" end

      local mapped = DF_TYPES[util.trim(raw_type):lower()]
      if mapped then
        local size_bytes = util.parse_bytes(row.Size or row.size)
        local row_reclaimable = util.parse_bytes(row.Reclaimable or row.reclaimable)
        local count = tonumber(row.TotalCount or row.Total or row.totalCount or row.total) or 0
        count = math.floor(count)

        if not (is_podman and mapped.key == "build-cache" and size_bytes == 0 and count == 0) then
          breakdown[#breakdown + 1] = {
            key = mapped.key,
            label = mapped.label,
            sizeBytes = size_bytes,
            reclaimableBytes = row_reclaimable,
            count = count,
          }
          total_bytes = total_bytes + size_bytes
          reclaimable_bytes = reclaimable_bytes + row_reclaimable
        end
      end
    end
  end

  return {
    totalBytes = total_bytes,
    reclaimableBytes = reclaimable_bytes,
    breakdown = util.array(breakdown),
  }
end

-- ---------------------------------------------------------------------------
-- 终端命令包装
-- ---------------------------------------------------------------------------

local shell_seq = 0

function M.exec_shell_wrap(cmd)
  local command = type(cmd) == "string" and cmd or ""
  if util.trim(command) == "" then
    command = ":"
  end

  shell_seq = shell_seq + 1
  local sentinel = string.format(
    "__CM_TERM_%d_%d_%d__",
    os.time(),
    math.floor(os.clock() * 1000),
    shell_seq
  )

  local wrapped = table.concat({
    "{",
    command,
    "}",
    "__cm_term_rc=$?",
    "__cm_term_cwd=$(command pwd 2>/dev/null || printf '%s' \"$PWD\")",
    "printf '\\n%s %s\\n' '" .. sentinel .. "' \"$__cm_term_cwd\"",
    "exit \"$__cm_term_rc\"",
  }, "\n")

  return wrapped, sentinel
end

return M
