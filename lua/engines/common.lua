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
        local raw_active = tonumber(row.Active or row.active)
        local active_count = raw_active ~= nil and math.floor(raw_active) or nil

        if not (is_podman and mapped.key == "build-cache" and size_bytes == 0 and count == 0) then
          breakdown[#breakdown + 1] = {
            key = mapped.key,
            label = mapped.label,
            sizeBytes = size_bytes,
            reclaimableBytes = row_reclaimable,
            count = count,
            activeCount = active_count,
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

-- ---------------------------------------------------------------------------
-- 镜像引用归一化
-- ---------------------------------------------------------------------------

-- 返回 full_ref（实际传给 pull 的引用）与 display_ref（带 tag/digest，便于匹配 repoTags）。
function M.normalize_image_ref(reference, registry)
  local ref = util.trim(reference)
  if ref == "" then
    return "", ""
  end

  local reg = util.trim(registry)
  local reg_lower = reg:lower()
  if reg_lower:sub(1, 8) == "https://" then
    reg = util.trim(reg:sub(9))
  elseif reg_lower:sub(1, 7) == "http://" then
    reg = util.trim(reg:sub(8))
  end
  reg = reg:gsub("/+$", "")
  reg_lower = reg:lower()

  local full_ref = ref
  local slash = ref:find("/", 1, true)
  local has_explicit_registry = false
  if slash ~= nil then
    local head = ref:sub(1, slash - 1)
    if head:find(".", 1, true) ~= nil
      or head:find(":", 1, true) ~= nil
      or head:lower() == "localhost" then
      has_explicit_registry = true
    end
  end

  if not has_explicit_registry and reg ~= ""
    and reg_lower ~= "docker.io"
    and reg_lower ~= "registry-1.docker.io" then
    full_ref = reg .. "/" .. ref
  end

  local last_slash = 0
  local cursor = 1
  while true do
    local found = full_ref:find("/", cursor, true)
    if found == nil then
      break
    end
    last_slash = found
    cursor = found + 1
  end

  local tail = last_slash > 0 and full_ref:sub(last_slash + 1) or full_ref
  local has_digest = full_ref:find("@", 1, true) ~= nil
  local has_tag = tail:find(":", 1, true) ~= nil

  local display_ref = full_ref
  if not has_digest and not has_tag then
    display_ref = full_ref .. ":latest"
  end

  return full_ref, display_ref
end

-- ---------------------------------------------------------------------------
-- 拉取进度跟踪（Docker / Podman 非 TTY 输出）
-- ---------------------------------------------------------------------------

local function pull_progress_bytes(text)
  if type(text) ~= "string" then
    return nil, nil
  end
  local lower = text:lower()
  local cur_num, cur_unit, total_num, total_unit =
    lower:match("(%d+%.?%d*)%s*([kmgtp]?i?b)%s*/%s*(%d+%.?%d*)%s*([kmgtp]?i?b)")
  if cur_num == nil or total_num == nil then
    return nil, nil
  end
  local cur = util.parse_bytes(cur_num .. cur_unit)
  local total = util.parse_bytes(total_num .. total_unit)
  if total <= 0 then
    return nil, nil
  end
  return cur, total
end

local function pull_clamp(value, low, high)
  local number = math.floor(value)
  if number < low then
    return low
  end
  if number > high then
    return high
  end
  return number
end

local function pull_layer_update(self, id, status, percent, size_bytes)
  local layer = self.layer_by_id[id]
  if layer == nil then
    layer = {
      id = id,
      status = status,
      percent = percent or 0,
      sizeBytes = size_bytes or 0,
    }
    self.layers[#self.layers + 1] = layer
    self.layer_by_id[id] = layer
    return layer
  end

  if status ~= nil then
    layer.status = status
  end
  -- 进度只允许前进；未知（0 / nil）时允许首次赋值。
  if percent ~= nil and (layer.percent == nil or layer.percent == 0 or percent > layer.percent) then
    layer.percent = percent
  end
  if size_bytes ~= nil and size_bytes > (layer.sizeBytes or 0) then
    layer.sizeBytes = size_bytes
  end
  return layer
end

local function pull_layers_array(self)
  local out = {}
  for i = 1, #self.layers do
    local layer = self.layers[i]
    out[#out + 1] = {
      id = layer.id,
      status = layer.status,
      percent = layer.percent or 0,
      sizeBytes = layer.sizeBytes or 0,
    }
  end
  return util.array(out)
end

local function pull_recompute(self)
  if #self.layers > 0 then
    local sum = 0
    local all_done = true
    for i = 1, #self.layers do
      local percent = self.layers[i].percent or 0
      sum = sum + percent
      if percent < 100 then
        all_done = false
      end
    end

    local average = math.floor(sum / #self.layers)
    if average < self.floor then
      average = self.floor
    end
    if not self.finalized and not all_done and average > 99 then
      average = 99
    end
    self.percent = average
  elseif self.percent < self.floor then
    self.percent = self.floor
  end
end

local function pull_apply_docker(self, line)
  local trimmed = util.trim(line)
  local lower = trimmed:lower()

  if trimmed:match("^[Dd]igest:%s*(.*)$") then
    self.stage = "校验摘要"
    self.floor = math.max(self.floor, 95)
    return true
  end
  if trimmed:match("^[Ss]tatus:%s*(.*)$") then
    self.stage = "整理镜像"
    self.floor = math.max(self.floor, 98)
    self.finalized = true
    return true
  end
  if lower:find("pulling from", 1, true) ~= nil
    or lower:find("using default tag", 1, true) ~= nil then
    self.stage = "解析镜像清单"
    self.floor = math.max(self.floor, 5)
    return true
  end

  local id, rest = trimmed:match("^([0-9a-fA-F]+):%s*(.+)$")
  if id == nil or #id < 6 or #id > 64 then
    return false
  end

  local status = nil
  if lower:find("pulling fs layer", 1, true) ~= nil then
    status = "Pulling fs layer"
  elseif lower:find("already exists", 1, true) ~= nil then
    status = "Already exists"
  elseif lower:find("pull complete", 1, true) ~= nil then
    status = "Pull complete"
  elseif lower:find("download complete", 1, true) ~= nil then
    status = "Download complete"
  elseif lower:find("verifying checksum", 1, true) ~= nil then
    status = "Verifying Checksum"
  elseif lower:find("extracting", 1, true) ~= nil then
    status = "Extracting"
  elseif lower:find("downloading", 1, true) ~= nil then
    status = "Downloading"
  elseif lower:find("retrying", 1, true) ~= nil then
    status = "Retrying"
  elseif lower:find("waiting", 1, true) ~= nil then
    status = "Waiting"
  end

  if status == nil then
    return false
  end

  local cur, total = pull_progress_bytes(rest)
  local percent = 0
  local size_bytes = 0

  if status == "Pulling fs layer" then
    percent = 10
  elseif status == "Waiting" then
    percent = 15
  elseif status == "Retrying" then
    percent = 20
  elseif status == "Downloading" then
    if total ~= nil then
      percent = pull_clamp((cur / total) * 70, 15, 70)
      size_bytes = total
    else
      percent = 40
    end
  elseif status == "Verifying Checksum" then
    percent = 72
  elseif status == "Download complete" then
    percent = 78
  elseif status == "Extracting" then
    if total ~= nil then
      percent = pull_clamp(78 + (cur / total) * 20, 78, 98)
      size_bytes = total
    else
      percent = 88
    end
  elseif status == "Pull complete" or status == "Already exists" then
    percent = 100
  end

  pull_layer_update(self, id, status, percent, size_bytes)

  if status == "Extracting" or status == "Pull complete" then
    self.stage = "解压镜像层"
  elseif status == "Verifying Checksum" then
    self.stage = "校验镜像层"
  elseif status ~= "Already exists" then
    self.stage = "下载镜像层"
  end
  return true
end

local function pull_short_digest(value)
  local text = util.trim(value)
  text = text:gsub("^sha256:", "")
  return text:sub(1, 12)
end

local function pull_apply_podman(self, line)
  local trimmed = util.trim(line)
  local lower = trimmed:lower()

  if lower:find("trying to pull", 1, true) ~= nil then
    self.stage = "连接镜像仓库"
    self.floor = math.max(self.floor, 5)
    return true
  end
  if lower:find("getting image source signatures", 1, true) ~= nil then
    self.stage = "获取镜像签名"
    self.floor = math.max(self.floor, 12)
    return true
  end
  if lower:find("writing manifest to image destination", 1, true) ~= nil then
    self.stage = "写入镜像清单"
    self.floor = math.max(self.floor, 96)
    return true
  end
  if lower:find("storing signatures", 1, true) ~= nil then
    self.stage = "保存签名"
    self.floor = math.max(self.floor, 98)
    return true
  end

  local blob_id = trimmed:match("[Cc]opying blob%s+([%w:]+)")
  if blob_id ~= nil then
    local id = pull_short_digest(blob_id)
    local done = lower:find("done", 1, true) ~= nil
      or lower:find("skipped", 1, true) ~= nil
    local cur, total = pull_progress_bytes(trimmed)
    local percent = 45
    local size_bytes = 0

    if done then
      percent = 100
    elseif total ~= nil then
      size_bytes = total
    end

    pull_layer_update(self, id, done and "Pull complete" or "Downloading", percent, size_bytes)
    self.stage = done and "解压镜像层" or "下载镜像层"
    return true
  end

  local config_id = trimmed:match("[Cc]opying config%s+([%w:]+)")
  if config_id ~= nil then
    local id = "config-" .. pull_short_digest(config_id)
    local done = lower:find("done", 1, true) ~= nil
      or lower:find("skipped", 1, true) ~= nil
    pull_layer_update(self, id, done and "Pull complete" or "Downloading", done and 100 or 85, 0)
    self.stage = done and "校验镜像层" or "下载镜像层"
    return true
  end

  return false
end

local function pull_split_complete(text)
  local lines = {}
  local start = 1
  local index = 1
  local length = #text
  while index <= length do
    local char = text:sub(index, index)
    if char == "\n" or char == "\r" then
      if index > start then
        lines[#lines + 1] = text:sub(start, index - 1)
      end
      start = index + 1
    end
    index = index + 1
  end
  return lines, text:sub(start)
end

local function pull_process_line(self, stream, line)
  local trimmed = util.trim(line)
  if trimmed == "" then
    return nil
  end

  if stream ~= "stdout" then
    self.stderr_lines[#self.stderr_lines + 1] = trimmed
    if #self.stderr_lines > 200 then
      table.remove(self.stderr_lines, 1)
    end
  else
    self.line_count = self.line_count + 1
    self.recent_lines[#self.recent_lines + 1] = trimmed
    if #self.recent_lines > 20 then
      table.remove(self.recent_lines, 1)
    end
  end

  if self.kind == "podman" then
    pull_apply_podman(self, trimmed)
  else
    pull_apply_docker(self, trimmed)
  end
  pull_recompute(self)

  return {
    stage = self.stage,
    percent = self.percent,
    layers = pull_layers_array(self),
    line = trimmed,
  }
end

function M.new_pull_tracker(engine_kind, reference)
  local kind = "docker"
  if type(engine_kind) == "string" and engine_kind:lower():find("podman", 1, true) then
    kind = "podman"
  end

  local tracker = {
    kind = kind,
    reference = type(reference) == "string" and reference or "",
    stage = "准备拉取",
    percent = 0,
    floor = 0,
    finalized = false,
    layers = {},
    layer_by_id = {},
    recent_lines = {},
    stderr_lines = {},
    line_count = 0,
    buffers = { stdout = "", stderr = "" },
  }

  function tracker:feed(stream, chunk)
    if type(chunk) ~= "string" then
      chunk = tostring(chunk or "")
    end
    local stream_name = stream == "stderr" and "stderr" or "stdout"
    local buffer = (self.buffers[stream_name] or "") .. chunk
    local lines, remainder = pull_split_complete(buffer)
    self.buffers[stream_name] = remainder

    local events = {}
    for i = 1, #lines do
      local event = pull_process_line(self, stream_name, lines[i])
      if event ~= nil then
        events[#events + 1] = event
      end
    end
    return util.array(events)
  end

  function tracker:flush()
    local events = {}

    local stdout_remainder = self.buffers.stdout or ""
    if util.trim(stdout_remainder) ~= "" then
      local event = pull_process_line(self, "stdout", stdout_remainder)
      if event ~= nil then
        events[#events + 1] = event
      end
    end
    self.buffers.stdout = ""

    local stderr_remainder = self.buffers.stderr or ""
    if util.trim(stderr_remainder) ~= "" then
      pull_process_line(self, "stderr", stderr_remainder)
    end
    self.buffers.stderr = ""

    return util.array(events)
  end

  function tracker:snapshot()
    local lines_copy = {}
    for i = 1, #self.recent_lines do
      lines_copy[#lines_copy + 1] = self.recent_lines[i]
    end
    return {
      stage = self.stage,
      percent = self.percent,
      layers = pull_layers_array(self),
      lines = util.array(lines_copy),
    }
  end

  function tracker:stderr_summary()
    local lines = {}
    for i = 1, #self.stderr_lines do
      lines[#lines + 1] = self.stderr_lines[i]
    end

    local pending = util.trim(self.buffers.stderr or "")
    if pending ~= "" then
      lines[#lines + 1] = pending
    end

    local start = #lines - 20 + 1
    if start < 1 then
      start = 1
    end

    local tail = {}
    for i = start, #lines do
      tail[#tail + 1] = lines[i]
    end
    return table.concat(tail, "\n")
  end

  return tracker
end

-- ---------------------------------------------------------------------------
-- Compose 解析
-- ---------------------------------------------------------------------------

local function compose_path_parts(path)
  local text = util.trim(path)
  if text == "" then
    return "", ""
  end

  local trimmed = text
  while #trimmed > 1 and trimmed:sub(-1) == "/" do
    trimmed = trimmed:sub(1, -2)
  end
  if trimmed == "/" then
    return "/", ""
  end

  local last_slash = 0
  local cursor = 1
  while true do
    local found = trimmed:find("/", cursor, true)
    if found == nil then
      break
    end
    last_slash = found
    cursor = found + 1
  end

  if last_slash == 0 then
    return "", trimmed
  end

  local dir = trimmed:sub(1, last_slash - 1)
  if dir == "" then
    dir = "/"
  end
  return dir, trimmed:sub(last_slash + 1)
end

local function compose_first_config_file(value)
  if type(value) == "table" then
    for i = 1, #value do
      local text = util.trim(tostring(value[i] or ""))
      if text ~= "" then
        return text
      end
    end
    return ""
  end
  if type(value) == "string" then
    for _, part in ipairs(util.split(value, ",")) do
      local text = util.trim(part)
      if text ~= "" then
        return text
      end
    end
  end
  return ""
end

local function compose_derive_status(raw, running, total)
  local lower = util.trim(raw):lower()
  local first = lower:match("^([%a%-]+)") or ""

  if total > 0 then
    if running >= total then
      return "running"
    end
    if running > 0 then
      return "partial"
    end
    if first == "created" then
      return "created"
    end
    if first == "restarting" then
      return "restarting"
    end
    if lower:find("exited", 1, true) ~= nil
      or lower:find("stopped", 1, true) ~= nil then
      return "exited"
    end
    if first ~= "" then
      return M.normalize_state(first)
    end
    return "exited"
  end

  if first == "" then
    return ""
  end
  return M.normalize_state(first)
end

function M.parse_compose_ls_rows(rows)
  local out = {}
  if type(rows) ~= "table" then
    return util.array(out)
  end

  local list = rows
  if rows[1] == nil then
    if rows.Name ~= nil or rows.name ~= nil then
      list = { rows }
    else
      return util.array(out)
    end
  end

  for i = 1, #list do
    local row = list[i]
    if type(row) == "table" then
      local name = util.trim(tostring(row.Name or row.name or ""))
      if name ~= "" then
        local status_raw = util.trim(tostring(row.Status or row.status or ""))

        local config_files = row.ConfigFiles
        if config_files == nil then config_files = row.configFiles end
        if config_files == nil then config_files = row.ConfigFile end
        if config_files == nil then config_files = row.configFile end

        local config_path = compose_first_config_file(config_files)
        local working_dir, config_file = compose_path_parts(config_path)

        local running_count = 0
        local total_count = 0
        for state_name, count in status_raw:gmatch("([%a%-]+)%s*%((%d+)%)") do
          local number = tonumber(count) or 0
          total_count = total_count + number
          if state_name:lower() == "running" then
            running_count = running_count + number
          end
        end

        out[#out + 1] = {
          name = name,
          status = compose_derive_status(status_raw, running_count, total_count),
          statusRaw = status_raw,
          runningCount = running_count,
          totalCount = total_count,
          workingDir = working_dir,
          configFile = config_file,
          configFilePath = config_path,
        }
      end
    end
  end

  return util.array(out)
end

-- 兼容短字符串语法与 Compose canonical 长端口对象。
local function compose_port_text(entry)
  if type(entry) == "string" then
    return util.trim(entry)
  end
  if type(entry) ~= "table" then
    return ""
  end

  local target = entry.target
  if target == nil then target = entry.Target end
  if target == nil then target = entry.containerPort end
  if target == nil then target = entry.privatePort end

  local published = entry.published
  if published == nil then published = entry.Published end
  if published == nil then published = entry.publicPort end
  if published == nil then published = entry.hostPort end

  local host_ip = entry.host_ip
  if host_ip == nil then host_ip = entry.hostIp end
  if host_ip == nil then host_ip = entry.hostIP end
  if host_ip == nil then host_ip = entry.HostIP end
  if host_ip == nil then host_ip = entry.ip end

  local protocol = entry.protocol
  if protocol == nil then protocol = entry.Protocol end

  if target == nil then
    return ""
  end

  local target_text = tostring(target)
  local proto = util.trim(tostring(protocol or "tcp")):lower()
  if proto == "" then
    proto = "tcp"
  end

  if published == nil or tostring(published) == "" then
    return target_text .. "/" .. proto
  end

  local published_text = tostring(published)
  local host_text = type(host_ip) == "string" and util.trim(host_ip) or ""
  if host_text ~= "" then
    return host_text .. ":" .. published_text .. ":" .. target_text .. "/" .. proto
  end
  return published_text .. ":" .. target_text
end

function M.parse_compose_config_json(decoded)
  local services_out = {}
  local ports_out = {}
  local service_details = {}
  local global_seen = {}

  if type(decoded) ~= "table" then
    return {
      services = util.array(services_out),
      ports = util.array(ports_out),
      serviceDetails = service_details,
    }
  end

  local services = decoded.services
  if type(services) ~= "table" then
    services = decoded.Services
  end
  if type(services) ~= "table" then
    return {
      services = util.array(services_out),
      ports = util.array(ports_out),
      serviceDetails = service_details,
    }
  end

  local names = sorted_string_keys(services)
  for i = 1, #names do
    local name = names[i]
    local config = services[name]
    local detail = {
      name = name,
      image = "",
      ports = util.array({}),
    }

    if type(config) == "table" then
      local image = config.image
      if image == nil then image = config.Image end
      if image ~= nil then
        detail.image = tostring(image)
      end

      local raw_ports = config.ports
      if raw_ports == nil then raw_ports = config.Ports end

      local service_ports = {}
      local service_seen = {}
      if type(raw_ports) == "table" then
        local entries = is_array(raw_ports) and raw_ports or { raw_ports }
        for j = 1, #entries do
          local text = compose_port_text(entries[j])
          if text ~= "" and not service_seen[text] then
            service_seen[text] = true
            service_ports[#service_ports + 1] = text
            if not global_seen[text] then
              global_seen[text] = true
              ports_out[#ports_out + 1] = text
            end
          end
        end
      end
      detail.ports = util.array(service_ports)
    end

    services_out[#services_out + 1] = name
    service_details[name] = detail
  end

  return {
    services = util.array(services_out),
    ports = util.array(ports_out),
    serviceDetails = service_details,
  }
end

local function yaml_clean_scalar(value)
  local text = util.trim(value)
  if text == "" then
    return ""
  end

  local quote = text:sub(1, 1)
  if quote == '"' or quote == "'" then
    local close = nil
    local index = 2
    while index <= #text do
      local char = text:sub(index, index)
      if quote == '"' and char == "\\" then
        index = index + 2
      elseif char == quote then
        close = index
        break
      else
        index = index + 1
      end
    end
    if close ~= nil then
      return text:sub(2, close - 1)
    end
    return text:sub(2)
  end

  local comment = text:find(" #", 1, true)
  if comment ~= nil then
    text = text:sub(1, comment - 1)
  end
  return util.trim(text)
end

local function parse_env_text(env_text)
  local env_map = {}
  if type(env_text) ~= "string" or util.trim(env_text) == "" then
    return env_map
  end

  local lines = util.split_lines(env_text)
  for i = 1, #lines do
    local line = util.trim(lines[i])
    if line ~= "" and line:sub(1, 1) ~= "#" then
      local key, value = line:match("^export%s+([A-Za-z_][A-Za-z0-9_.]*)%s*=%s*(.*)$")
      if key == nil then
        key, value = line:match("^([A-Za-z_][A-Za-z0-9_.]*)%s*=%s*(.*)$")
      end

      if key ~= nil then
        value = value or ""
        local quote = value:sub(1, 1)
        if quote == '"' or quote == "'" then
          local close = nil
          local index = 2
          while index <= #value do
            local char = value:sub(index, index)
            if quote == '"' and char == "\\" then
              index = index + 2
            elseif char == quote then
              close = index
              break
            else
              index = index + 1
            end
          end
          local inner = close ~= nil and value:sub(2, close - 1) or value:sub(2)
          if quote == '"' then
            inner = inner:gsub("\\n", "\n"):gsub('\\"', '"'):gsub("\\\\", "\\")
          end
          value = inner
        else
          value = util.trim((value:gsub("%s+#.*$", "")))
        end
        env_map[key] = value
      end
    end
  end

  return env_map
end

local function yaml_is_port_map(item)
  if item:sub(1, 1) == "{" then
    return true
  end
  return item:match("^[A-Za-z_][A-Za-z0-9_]*%s*:") ~= nil
end

function M.parse_compose_yaml_static(yaml_text, env_text)
  local services_out = {}
  local service_seen = {}
  local service_images = {}
  local service_ports = {}
  local ports_out = {}
  local errors_out = {}
  local warnings_out = {}

  if type(yaml_text) ~= "string" or util.trim(yaml_text) == "" then
    errors_out[1] = {
      line = 1,
      message = "Compose 内容为空：请粘贴 compose.yaml 或导入文件。",
    }
    return {
      services = util.array(services_out),
      serviceImages = service_images,
      servicePorts = service_ports,
      ports = util.array(ports_out),
      envRefs = util.array({}),
      errors = util.array(errors_out),
      warnings = util.array(warnings_out),
    }
  end

  local lines = util.split_lines(yaml_text)

  local has_services = false
  local services_line = 0
  local in_services = false
  local service_indent = nil
  local current_service = nil
  local ports_indent = nil
  local in_port_list = false
  local tab_warned = 0

  local function record_port(raw_value)
    local item = yaml_clean_scalar(raw_value)
    if item == "" or yaml_is_port_map(item) then
      return
    end

    ports_out[#ports_out + 1] = item
    if current_service ~= nil then
      local list = service_ports[current_service]
      if list == nil then
        list = {}
        service_ports[current_service] = list
      end
      list[#list + 1] = item
    end
  end

  for index = 1, #lines do
    local raw = lines[index]
    local trimmed = util.trim(raw)
    if trimmed ~= "" and trimmed:sub(1, 1) ~= "#" then
      local lead = raw:match("^[ \t]*") or ""
      local indent = #lead
      if lead:find("\t", 1, true) ~= nil and tab_warned < 3 then
        tab_warned = tab_warned + 1
        warnings_out[#warnings_out + 1] = {
          line = index,
          message = "使用了 Tab 缩进：YAML 只允许空格缩进，解析可能失败。",
        }
      end
      local content = raw:sub(indent + 1)

      if indent == 0 then
        in_services = false
        service_indent = nil
        current_service = nil
        ports_indent = nil
        in_port_list = false

        local key = content:match("^([A-Za-z0-9_.-]+)%s*:%s*.*$")
        if key == "services" then
          has_services = true
          services_line = index
          in_services = true
        elseif key == "version" then
          warnings_out[#warnings_out + 1] = {
            line = index,
            message = "version 字段已废弃，新版 Compose 可直接省略。",
          }
        end
      elseif in_services then
        if service_indent == nil then
          service_indent = indent
        end

        if indent == service_indent then
          local service_name = content:match("^([A-Za-z0-9][A-Za-z0-9_.-]*)%s*:%s*.*$")
          if service_name ~= nil then
            current_service = service_name
            if not service_seen[service_name] then
              service_seen[service_name] = true
              services_out[#services_out + 1] = service_name
            end
            if service_ports[service_name] == nil then
              service_ports[service_name] = {}
            end
            ports_indent = nil
            in_port_list = false
          end
        elseif current_service ~= nil then
          if in_port_list and ports_indent ~= nil
            and indent > ports_indent and content:sub(1, 1) == "-" then
            record_port((content:gsub("^%-%s*", "")))
          else
            if in_port_list then
              in_port_list = false
              ports_indent = nil
            end

            local key, value = content:match("^([A-Za-z0-9][A-Za-z0-9_.-]*)%s*:%s*(.*)$")
            if key == "image" then
              local image = yaml_clean_scalar(value)
              if image ~= "" then
                service_images[current_service] = image
              end
            elseif key == "ports" then
              local inline = util.trim(value or "")
              if inline ~= "" and inline:sub(1, 1) == "[" then
                local inner = inline:sub(2)
                if inner:sub(-1) == "]" then
                  inner = inner:sub(1, -2)
                end
                for _, part in ipairs(util.split(inner, ",")) do
                  record_port(part)
                end
              elseif inline ~= "" then
                record_port(inline)
              else
                in_port_list = true
                ports_indent = indent
              end
            end
          end
        end
      end
    end
  end

  if not has_services then
    errors_out[#errors_out + 1] = {
      line = 1,
      message = "缺少顶层 \"services:\" 节点，Compose 文件必须以 services 开头。",
    }
  elseif #services_out == 0 then
    errors_out[#errors_out + 1] = {
      line = services_line > 0 and services_line or 1,
      message = "services 节点下未解析到任何服务名。",
    }
  end

  -- 环境变量引用：${VAR} / ${VAR:-default} / ${VAR:?err} / $VAR，忽略 $$ 转义。
  local env_map = parse_env_text(env_text)
  local ref_entries = {}
  local ref_by_name = {}

  local function register_ref(name, line_no, op)
    if name == nil or name == "" then
      return
    end
    local entry = ref_by_name[name]
    if entry == nil then
      entry = {
        name = name,
        line = line_no,
        hasDefault = false,
        required = false,
      }
      ref_by_name[name] = entry
      ref_entries[#ref_entries + 1] = entry
    end
    if op == ":-" or op == "-" or op == ":+" or op == "+" then
      entry.hasDefault = true
    end
    if op == ":?" or op == "?" then
      entry.required = true
    end
  end

  for index = 1, #lines do
    local trimmed = util.trim(lines[index])
    if trimmed ~= "" and trimmed:sub(1, 1) ~= "#" then
      local scan = lines[index]:gsub("%$%$", "\0")
      for name, op in scan:gmatch("%${([A-Za-z_][A-Za-z0-9_]*)([:%+%-%?]*)[^}]*}") do
        register_ref(name, index, op)
      end
      for name in scan:gmatch("%$([A-Za-z_][A-Za-z0-9_]*)") do
        register_ref(name, index, "")
      end
    end
  end

  local env_refs_out = {}
  for i = 1, #ref_entries do
    local entry = ref_entries[i]
    env_refs_out[#env_refs_out + 1] = entry.name
    if env_map[entry.name] == nil then
      if entry.required then
        errors_out[#errors_out + 1] = {
          line = entry.line,
          message = "变量 ${" .. entry.name
            .. "} 为必填（:? 语法），但 .env 中未定义，Compose 会直接失败。",
        }
      elseif not entry.hasDefault then
        warnings_out[#warnings_out + 1] = {
          line = entry.line,
          message = "变量 ${" .. entry.name
            .. "} 未在 .env 中定义且无默认值，运行时将展开为空。",
        }
      end
    end
  end

  local service_ports_out = {}
  for i = 1, #services_out do
    local name = services_out[i]
    service_ports_out[name] = util.array(service_ports[name] or {})
  end

  return {
    services = util.array(services_out),
    serviceImages = service_images,
    servicePorts = service_ports_out,
    ports = util.array(ports_out),
    envRefs = util.array(env_refs_out),
    errors = util.array(errors_out),
    warnings = util.array(warnings_out),
  }
end

local function ps_first_name(value)
  if type(value) == "table" then
    for i = 1, #value do
      local text = util.trim(tostring(value[i] or ""))
      if text ~= "" then
        return text
      end
    end
    return ""
  end
  if type(value) ~= "string" then
    return ""
  end
  return util.trim(util.split(value, ",")[1] or "")
end

local function ps_strip_slash(value)
  local text = tostring(value or "")
  if text:sub(1, 1) == "/" then
    return text:sub(2)
  end
  return text
end

local function ps_port_text(port)
  if type(port) ~= "table" or port.privatePort == nil then
    return ""
  end

  local proto = util.trim(tostring(port.type or "tcp")):lower()
  if proto == "" then
    proto = "tcp"
  end
  local target = tostring(port.privatePort)

  if port.publicPort == nil then
    return target .. "/" .. proto
  end

  local ip = util.trim(tostring(port.ip or ""))
  if ip == "" or ip == "0.0.0.0" or ip == "::" or ip == "[::]" then
    return tostring(port.publicPort) .. ":" .. target .. "/" .. proto
  end
  return ip .. ":" .. tostring(port.publicPort) .. ":" .. target .. "/" .. proto
end

local function ps_publisher_text(pub)
  if type(pub) ~= "table" then
    return ""
  end

  local target = pub.TargetPort
  if target == nil then target = pub.targetPort end
  if target == nil then target = pub.target end
  if target == nil then
    return ""
  end

  local published = pub.PublishedPort
  if published == nil then published = pub.publishedPort end
  if published == nil then published = pub.published end

  local protocol = pub.Protocol
  if protocol == nil then protocol = pub.protocol end

  local url = pub.URL
  if url == nil then url = pub.url end
  if url == nil then url = pub.host_ip end

  local proto = util.trim(tostring(protocol or "tcp")):lower()
  if proto == "" then
    proto = "tcp"
  end
  local target_text = tostring(target)

  local published_number = tonumber(published)
  if published ~= nil and tostring(published) ~= ""
    and (published_number == nil or published_number > 0) then
    local published_text = tostring(published)
    local host = type(url) == "string" and util.trim(url) or ""
    if host ~= "" and host ~= "0.0.0.0" and host ~= "::" and host ~= "[::]" then
      return host .. ":" .. published_text .. ":" .. target_text .. "/" .. proto
    end
    return published_text .. ":" .. target_text .. "/" .. proto
  end

  return target_text .. "/" .. proto
end

local function ps_port_entry_text(entry)
  if type(entry) == "string" then
    local port = M.parse_port_spec(entry)
    if port ~= nil then
      return ps_port_text(port)
    end
    return util.trim(entry)
  end
  if type(entry) == "table" then
    local port = M.parse_port_spec(entry)
    if port ~= nil then
      return ps_port_text(port)
    end
    return ps_publisher_text(entry)
  end
  return ""
end

local function ps_add_port(out, seen, text)
  if text ~= nil and text ~= "" and not seen[text] then
    seen[text] = true
    out[#out + 1] = text
  end
end

local function ps_append_ports(out, seen, value)
  if type(value) == "string" then
    local text = util.trim(value)
    if text ~= "" then
      for _, part in ipairs(util.split(text, ",")) do
        local item = util.trim(part)
        if item ~= "" then
          ps_add_port(out, seen, ps_port_entry_text(item))
        end
      end
    end
    return
  end
  if type(value) ~= "table" then
    return
  end

  if is_array(value) then
    for i = 1, #value do
      local entry = value[i]
      if type(entry) == "string" then
        ps_append_ports(out, seen, entry)
      else
        ps_add_port(out, seen, ps_port_entry_text(entry))
      end
    end
    return
  end

  ps_add_port(out, seen, ps_port_entry_text(value))
end

function M.parse_compose_ps_rows(rows)
  local out = {}
  if type(rows) ~= "table" then
    return util.array(out)
  end

  local list = rows
  if rows[1] == nil then
    if rows.ID ~= nil or rows.Id ~= nil
      or rows.Name ~= nil or rows.Names ~= nil then
      list = { rows }
    else
      return util.array(out)
    end
  end

  for i = 1, #list do
    local row = list[i]
    if type(row) == "table" then
      local container_id = row.ID
      if container_id == nil then container_id = row.Id end
      if container_id == nil then container_id = row.id end
      container_id = util.trim(tostring(container_id or ""))

      local raw_name = row.Name
      if raw_name == nil then raw_name = row.name end
      if raw_name == nil then raw_name = row.Names end
      if raw_name == nil then raw_name = row.names end
      local name = ps_strip_slash(ps_first_name(raw_name))

      local service = row.Service
      if service == nil then service = row.service end
      service = util.trim(tostring(service or ""))
      if service == "" then
        local labels = row.Labels
        if labels == nil then labels = row.labels end
        if type(labels) == "table" then
          local raw_service = labels["com.docker.compose.service"]
          if raw_service == nil then
            raw_service = labels["com.podman.compose.service"]
          end
          service = util.trim(tostring(raw_service or ""))
        end
      end

      local image = row.Image
      if image == nil then image = row.image end
      image = tostring(image or "")

      local state_raw = row.State
      if state_raw == nil then state_raw = row.state end
      local status_raw = row.Status
      if status_raw == nil then status_raw = row.status end
      status_raw = util.trim(tostring(status_raw or ""))

      if (state_raw == nil or tostring(state_raw) == "") and status_raw ~= "" then
        state_raw = status_raw:match("^([%a%-]+)")
      end
      local state = M.normalize_state(tostring(state_raw or ""))

      local ports_out = {}
      local ports_seen = {}
      local publishers = row.Publishers
      if publishers == nil then publishers = row.publishers end
      if type(publishers) == "table" then
        local entries = is_array(publishers) and publishers or { publishers }
        for j = 1, #entries do
          ps_add_port(ports_out, ports_seen, ps_publisher_text(entries[j]))
        end
      end
      if #ports_out == 0 then
        local raw_ports = row.Ports
        if raw_ports == nil then raw_ports = row.ports end
        ps_append_ports(ports_out, ports_seen, raw_ports)
      end

      if container_id ~= "" or name ~= "" or service ~= "" then
        out[#out + 1] = {
          service = service,
          name = name,
          containerId = container_id,
          image = image,
          state = state,
          status = status_raw,
          ports = util.array(ports_out),
        }
      end
    end
  end

  return util.array(out)
end

return M
