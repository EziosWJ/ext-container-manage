-- lua/engines/podman.lua
-- Podman 引擎驱动：容器 / 镜像 / 网络 / 存储卷的统一 Driver 实现。
-- 目标运行时：Extension-Host v0.3.x（GopherLua，Lua 5.1 语法）。

local util = require("lib.util")
local errors = require("lib.errors")
local cli = require("lib.cli")
local common = require("engines.common")

local M = {}

local KIND = "podman"
local DEFAULT_BIN = "podman"
local MAX_INSPECT_BYTES = 4 * 1024 * 1024

-- ---------------------------------------------------------------------------
-- 基础辅助
-- ---------------------------------------------------------------------------

local function to_text(value)
  if value == nil then
    return ""
  end
  if type(value) == "string" then
    return value
  end
  if type(value) == "number" or type(value) == "boolean" then
    return tostring(value)
  end
  return ""
end

local function to_number(value, fallback)
  local number = tonumber(value)
  if number == nil then
    return fallback
  end
  return number
end

local function merge_opts(opts, extra)
  local merged = {}
  if type(opts) == "table" then
    for key, value in pairs(opts) do
      merged[key] = value
    end
  end
  if type(extra) == "table" then
    for key, value in pairs(extra) do
      merged[key] = value
    end
  end
  return merged
end

local function bin_of(opts)
  if type(opts) == "table" and type(opts.bin) == "string" and opts.bin ~= "" then
    return opts.bin
  end
  return DEFAULT_BIN
end

local function is_light_opts(opts)
  return type(opts) == "table" and opts.light == true
end

local function decode_json(text)
  if type(text) ~= "string" or util.trim(text) == "" then
    return nil
  end
  -- 只对 JSON 解析做 pcall，绝不包裹 cli.exec / host.process.exec。
  local ok, decoded = pcall(host.json.decode, text)
  if not ok then
    return nil
  end
  return decoded
end

local function parse_output_error(cmd_str, what)
  return errors.new("COMMAND_FAILED", "无法解析 " .. DEFAULT_BIN .. " " .. what .. " 输出", {
    command = cmd_str,
  })
end

local function exec_json(args, opts, extra, what)
  local res, err, cmd_str = cli.exec(KIND, args, merge_opts(opts, extra))
  if err then
    return nil, nil, err, cmd_str
  end
  local decoded = decode_json(res and res.stdout or "")
  if type(decoded) ~= "table" then
    return nil, res, parse_output_error(cmd_str, what), cmd_str
  end
  return decoded, res, nil, cmd_str
end

local function object_list(value)
  if type(value) ~= "table" then
    return {}
  end
  if type(value[1]) == "table" then
    return value
  end
  if value.Id ~= nil or value.ID ~= nil or value.id ~= nil
    or value.Name ~= nil or value.name ~= nil then
    return { value }
  end
  return {}
end

local function strip_leading_slash(value)
  local text = to_text(value)
  if text:sub(1, 1) == "/" then
    return text:sub(2)
  end
  return text
end

local function parse_labels(value)
  if type(value) == "table" then
    local labels = {}
    for key, item in pairs(value) do
      if type(key) == "string" then
        labels[key] = to_text(item)
      end
    end
    return labels
  end
  if type(value) == "string" then
    return util.parse_kv_csv(value)
  end
  return {}
end

-- 支持 map、{"k=v"} 数组与 "k=v,k2=v2" 字符串三种输入。
local function append_label_args(args, labels)
  if type(labels) == "string" then
    labels = util.parse_kv_csv(labels)
  end
  if type(labels) ~= "table" then
    return
  end

  local keys = {}
  local items = {}
  for key, value in pairs(labels) do
    if type(key) == "number" then
      items[#items + 1] = value
    elseif type(key) == "string" and key ~= "" then
      keys[#keys + 1] = key
    end
  end
  table.sort(keys)
  for i = 1, #keys do
    args[#args + 1] = "--label"
    args[#args + 1] = keys[i] .. "=" .. to_text(labels[keys[i]])
  end

  table.sort(items, function(a, b)
    return to_text(a) < to_text(b)
  end)
  for i = 1, #items do
    local item = items[i]
    if type(item) == "table" then
      local key = item.key or item.Key or item.name
      local value = item.value
      if value == nil then
        value = item.Value
      end
      if type(key) == "string" and key ~= "" then
        args[#args + 1] = "--label"
        args[#args + 1] = key .. "=" .. to_text(value)
      end
    elseif to_text(item) ~= "" then
      args[#args + 1] = "--label"
      args[#args + 1] = to_text(item)
    end
  end
end

local function primary_name(value)
  if type(value) == "table" then
    for i = 1, #value do
      local name = util.trim(to_text(value[i]))
      if name ~= "" then
        return name
      end
    end
    return ""
  end
  if type(value) ~= "string" then
    return ""
  end
  local first = util.split(value, ",")[1] or ""
  return util.trim(first)
end

local function join_tokens(value)
  if type(value) == "string" then
    return value
  end
  if type(value) ~= "table" then
    return ""
  end
  local parts = {}
  for i = 1, #value do
    parts[#parts + 1] = to_text(value[i])
  end
  return table.concat(parts, " ")
end

local function normalize_state(value)
  local state = common.normalize_state(value)
  if type(state) == "string" and state ~= "" then
    return state
  end
  return to_text(value):lower()
end

local function health_from_status(status)
  if type(status) ~= "string" then
    return nil
  end
  local lower = status:lower()
  if lower:find("(unhealthy)", 1, true) then
    return "unhealthy"
  end
  if lower:find("(healthy)", 1, true) then
    return "healthy"
  end
  if lower:find("health: starting", 1, true) then
    return "starting"
  end
  return nil
end

local function resolve_health(raw_health, status)
  local health = common.normalize_health(raw_health)
  if type(health) == "string" and health ~= "" then
    return health
  end
  return health_from_status(status)
end

local function exit_code_from_status(status)
  if type(status) ~= "string" then
    return nil
  end
  local code = status:match("Exited%s*%((%-?%d+)%)")
  if code then
    return tonumber(code)
  end
  return nil
end

local function plural(number, unit)
  if number == 1 then
    return tostring(number) .. " " .. unit
  end
  return tostring(number) .. " " .. unit .. "s"
end

local function format_uptime_en(seconds)
  local total = math.floor(tonumber(seconds) or 0)
  if total < 60 then
    return plural(total, "second")
  end
  local minutes = math.floor(total / 60)
  if minutes < 60 then
    return plural(minutes, "minute")
  end
  local hours = math.floor(minutes / 60)
  if hours < 24 then
    return plural(hours, "hour")
  end
  return plural(math.floor(hours / 24), "day")
end

local function build_status(state, health, exit_code, uptime)
  if state == "running" then
    local suffix = ""
    if health == "healthy" then
      suffix = " (healthy)"
    elseif health == "unhealthy" then
      suffix = " (unhealthy)"
    elseif health == "starting" then
      suffix = " (health: starting)"
    end
    return "Up " .. format_uptime_en(uptime) .. suffix
  end
  if state == "paused" then
    return "Up " .. format_uptime_en(uptime) .. " (Paused)"
  end
  if state == "restarting" then
    return "Restarting"
  end
  if state == "exited" then
    return "Exited (" .. tostring(exit_code or 0) .. ")"
  end
  if state == "dead" then
    return "Dead"
  end
  if state == "created" then
    return "Created"
  end
  return state
end

-- ---------------------------------------------------------------------------
-- 端口
-- ---------------------------------------------------------------------------

local function canonical_ip(value)
  local text = to_text(value):lower()
  if text:sub(1, 1) == "[" and text:sub(-1) == "]" then
    text = text:sub(2, -2)
  end
  return text
end

local function parse_port_objects(raw_ports)
  local ports = {}
  if type(raw_ports) ~= "table" then
    return ports
  end

  local seen = {}
  for i = 1, #raw_ports do
    local entry = raw_ports[i]
    if type(entry) == "table" then
      local port = common.parse_port_spec({
        ip = entry.host_ip or entry.HostIp or entry.ip,
        publicPort = entry.host_port or entry.HostPort or entry.publicPort,
        privatePort = entry.container_port or entry.ContainerPort or entry.privatePort,
        type = entry.protocol or entry.Protocol or entry.type,
      })
      if port then
        local key = canonical_ip(port.ip) .. "|" .. tostring(port.publicPort) .. "|"
          .. tostring(port.privatePort) .. "|" .. tostring(port.type)
        if not seen[key] then
          seen[key] = true
          ports[#ports + 1] = port
        end
      end
    end
  end

  -- Podman 同时报告 0.0.0.0 与 [::] 时，只保留 IPv4 通配规则。
  local wildcard = {}
  for i = 1, #ports do
    local port = ports[i]
    if canonical_ip(port.ip) == "0.0.0.0" then
      wildcard[tostring(port.publicPort) .. "|" .. tostring(port.privatePort) .. "|"
        .. tostring(port.type)] = true
    end
  end
  local filtered = {}
  for i = 1, #ports do
    local port = ports[i]
    local binding = tostring(port.publicPort) .. "|" .. tostring(port.privatePort) .. "|"
      .. tostring(port.type)
    if canonical_ip(port.ip) ~= "::" or not wildcard[binding] then
      filtered[#filtered + 1] = port
    end
  end
  return filtered
end

local function parse_ports_value(value)
  if type(value) == "string" then
    return common.parse_ports_string(value)
  end
  if type(value) == "table" then
    return parse_port_objects(value)
  end
  return {}
end

-- ---------------------------------------------------------------------------
-- 容器摘要 / 详情
-- ---------------------------------------------------------------------------

local function zero_stats()
  return {
    cpuPercent = 0,
    memUsedBytes = 0,
    memLimitBytes = 0,
    memPercent = 0,
    netRxBytes = 0,
    netTxBytes = 0,
    blockReadBytes = 0,
    blockWriteBytes = 0,
    pids = 0,
    ts = util.iso_now(),
  }
end

local function zero_stat(id, name)
  local stat = zero_stats()
  stat.id = id or ""
  stat.name = name or ""
  return stat
end

local function make_summary(fields)
  local state = fields.state or ""
  local health = fields.health
  local display = (state == "running" and health == "unhealthy") and "unhealthy" or state
  local ports = fields.ports or {}

  return {
    id = fields.id or "",
    shortId = util.short_id(fields.id or ""),
    name = fields.name or "",
    image = fields.image or "",
    state = state,
    health = health,
    displayState = display,
    status = fields.status or "",
    statusLabel = util.status_label(display),
    ports = util.array(ports),
    portText = fields.portText or common.ports_text(ports),
    networks = util.array(fields.networks or {}),
    composeProject = fields.composeProject,
    composeService = fields.composeService,
    pod = fields.pod,
    quadlet = fields.quadlet,
    cpuPercent = to_number(fields.cpuPercent, 0),
    memUsedBytes = to_number(fields.memUsedBytes, 0),
    memLimitBytes = to_number(fields.memLimitBytes, 0),
    memPercent = to_number(fields.memPercent, 0),
    uptimeSeconds = to_number(fields.uptimeSeconds, 0),
    created = fields.created or "",
    restartPolicy = fields.restartPolicy,
    labels = fields.labels or {},
    exitCode = fields.exitCode,
  }
end

local function compose_fields(labels)
  local compose_project = labels["com.docker.compose.project"]
    or labels["com.podman.compose.project"]
  local compose_service = labels["com.docker.compose.service"]
    or labels["com.podman.compose.service"]
  local quadlet = labels["podman.quadlet"] or labels["PODMAN_SYSTEMD_UNIT"]
  return compose_project, compose_service, quadlet
end

local function build_start_command(fields, binary)
  local parts = { binary or DEFAULT_BIN, "run", "-d", "--name", fields.name or "" }

  local policy = fields.restartPolicy
  if type(policy) == "string" and policy ~= "" and policy ~= "no" then
    parts[#parts + 1] = "--restart"
    parts[#parts + 1] = policy
  end

  local ports = fields.ports or {}
  for i = 1, #ports do
    local port = ports[i]
    if port.publicPort then
      parts[#parts + 1] = "-p"
      parts[#parts + 1] = tostring(port.publicPort) .. ":" .. tostring(port.privatePort)
        .. "/" .. tostring(port.type or "tcp")
    else
      parts[#parts + 1] = "-p"
      parts[#parts + 1] = tostring(port.privatePort) .. "/" .. tostring(port.type or "tcp")
    end
  end

  local env = fields.env or {}
  for i = 1, #env do
    parts[#parts + 1] = "-e"
    parts[#parts + 1] = tostring(env[i].key or "") .. "=***"
  end

  local mounts = fields.mounts or {}
  for i = 1, #mounts do
    local mount = mounts[i]
    local source = mount.name
    if source == nil or source == "" then
      source = mount.source
    end
    local spec = tostring(source or "") .. ":" .. tostring(mount.destination or "")
    if mount.mode == "ro" then
      spec = spec .. ":ro"
    end
    parts[#parts + 1] = "-v"
    parts[#parts + 1] = spec
  end

  if fields.composeProject == nil then
    local networks = fields.networks or {}
    if networks[1] then
      parts[#parts + 1] = "--network"
      parts[#parts + 1] = networks[1]
    end
  end

  parts[#parts + 1] = fields.image or ""
  return table.concat(parts, " ")
end

local function network_attachments(network_settings)
  local names = {}
  local networks = network_settings and network_settings.Networks
  if type(networks) == "table" then
    for name in pairs(networks) do
      if type(name) == "string" then
        names[#names + 1] = name
      end
    end
    table.sort(names)
  end

  local attachments = {}
  for i = 1, #names do
    local name = names[i]
    local item = networks[name] or {}
    attachments[#attachments + 1] = {
      name = name,
      ip = to_text(item.IPAddress),
      gateway = to_text(item.Gateway),
      mac = to_text(item.MacAddress),
    }
  end
  return names, attachments
end

local function restart_policy_of(row)
  local policy = row.RestartPolicy
  if type(policy) == "table" then
    policy = policy.Name or policy.name
  end
  if type(policy) == "string" and util.trim(policy) ~= "" then
    return util.trim(policy)
  end
  return nil
end

local function summary_from_ps(row)
  local labels = parse_labels(row.Labels)
  local state = normalize_state(row.State or row.Status)
  local status = to_text(row.Status)
  local health = resolve_health(row.HealthStatus or row.Health, status)
  local created = util.normalize_timestamp(row.CreatedAt or row.Created)
  local started_at = row.StartedAt or row.CreatedAt or row.Created
  local uptime = common.compute_uptime_seconds(state, started_at)
  local ports = parse_ports_value(row.Ports)
  local name = strip_leading_slash(primary_name(row.Names))
  if name == "" then
    name = strip_leading_slash(primary_name(row.Name))
  end
  local networks = {}
  local raw_networks = row.Networks
  if type(raw_networks) == "table" then
    for i = 1, #raw_networks do
      local item = raw_networks[i]
      local name = type(item) == "table" and (item.name or item.Name) or item
      if type(name) == "string" and name ~= "" then
        networks[#networks + 1] = name
      end
    end
  elseif type(raw_networks) == "string" then
    for _, name in ipairs(util.split(raw_networks, ",")) do
      local trimmed = util.trim(name)
      if trimmed ~= "" then
        networks[#networks + 1] = trimmed
      end
    end
  end

  local compose_project, compose_service, quadlet = compose_fields(labels)
  local pod_name = to_text(row.PodName)
  if pod_name == "" and type(row.Pod) == "string" and row.Pod ~= "" then
    pod_name = row.Pod
  end

  return make_summary({
    id = to_text(row.Id or row.ID),
    name = name,
    image = to_text(row.Image or row.ImageID),
    state = state,
    health = health,
    status = status ~= "" and status or build_status(state, health, row.ExitCode, uptime),
    ports = ports,
    networks = networks,
    composeProject = compose_project,
    composeService = compose_service,
    pod = pod_name ~= "" and pod_name or nil,
    quadlet = quadlet,
    uptimeSeconds = uptime,
    created = created,
    restartPolicy = restart_policy_of(row),
    labels = labels,
    exitCode = to_number(row.ExitCode, exit_code_from_status(status)),
  })
end

local function summary_from_inspect(item, opts, fallback_id)
  local config = type(item.Config) == "table" and item.Config or {}
  local state_obj = type(item.State) == "table" and item.State or {}
  local host_config = type(item.HostConfig) == "table" and item.HostConfig or {}
  local network_settings = type(item.NetworkSettings) == "table" and item.NetworkSettings or {}
  local labels = parse_labels(config.Labels)
  local state = normalize_state(state_obj.Status or state_obj.State)
  local health = common.normalize_health(state_obj.Health and state_obj.Health.Status)
  local exit_code = to_number(state_obj.ExitCode, nil)
  local started_at = state_obj.StartedAt or item.Created
  local uptime = common.compute_uptime_seconds(state, started_at)
  local ports = common.parse_inspect_ports(network_settings.Ports or {})
  local networks, attachments = network_attachments(network_settings)
  local compose_project, compose_service, quadlet = compose_fields(labels)
  local working_dir = to_text(config.WorkingDir)
  local user = to_text(config.User)
  local restart_policy = host_config.RestartPolicy and host_config.RestartPolicy.Name
  if restart_policy == nil or restart_policy == "" then
    restart_policy = "no"
  end

  local pod_name = to_text(item.PodName)
  if pod_name == "" and type(item.Pod) == "string" and item.Pod ~= "" then
    pod_name = item.Pod
  end
  local pod_id = to_text(item.Pod or item.PodID)

  local container_id = to_text(item.Id or item.ID)
  if container_id == "" then
    container_id = to_text(fallback_id)
  end
  local name = strip_leading_slash(item.Name)
  if name == "" then
    name = to_text(config.Hostname)
  end
  if name == "" then
    name = container_id
  end

  local summary_fields = {
    id = container_id,
    name = name,
    image = to_text(config.Image or item.ImageName or item.Image),
    state = state,
    health = health,
    status = build_status(state, health, exit_code, uptime),
    ports = ports,
    networks = networks,
    composeProject = compose_project,
    composeService = compose_service,
    pod = pod_name ~= "" and pod_name or nil,
    quadlet = quadlet,
    memLimitBytes = to_number(host_config.Memory, 0),
    uptimeSeconds = uptime,
    created = util.normalize_timestamp(item.Created),
    restartPolicy = restart_policy,
    labels = labels,
    exitCode = exit_code,
  }

  local detail = make_summary(summary_fields)
  detail.command = join_tokens(config.Cmd)
  detail.entrypoint = join_tokens(config.Entrypoint)
  detail.imageId = to_text(item.Image or item.ImageID)
  detail.env = common.parse_env_list(config.Env or {})
  detail.mounts = common.parse_mounts(item.Mounts or {})
  detail.networkAttachments = util.array(attachments)
  detail.stats = zero_stats()
  detail.logsPreview = util.array()
  detail.terminal = {
    cwd = working_dir ~= "" and working_dir or "/",
    user = user ~= "" and user or "root",
    shell = "bash",
  }
  detail.startCommand = build_start_command({
    name = detail.name,
    restartPolicy = detail.restartPolicy,
    ports = detail.ports,
    env = detail.env,
    mounts = detail.mounts,
    networks = detail.networks,
    composeProject = detail.composeProject,
    image = detail.image,
  }, bin_of(opts))
  detail.compose = compose_project and {
    project = compose_project,
    service = compose_service,
    workingDir = labels["com.docker.compose.project.working_dir"]
      or labels["com.podman.compose.project.working_dir"] or "",
  } or nil
  detail.pod = pod_name ~= "" and {
    id = pod_id,
    name = pod_name,
    role = item.IsInfra == true and "infra" or "member",
  } or nil
  detail.quadlet = quadlet

  return detail
end

-- ---------------------------------------------------------------------------
-- 容器操作
-- ---------------------------------------------------------------------------

function M.list_containers(opts)
  local res, err = cli.exec(KIND, { "ps", "-a", "--no-trunc", "--format", "json" }, opts)
  if err then
    return nil, err
  end

  local rows = util.parse_ndjson(res and res.stdout or "")
  local out = {}
  for i = 1, #rows do
    local row = rows[i]
    if type(row) == "table" then
      local summary = summary_from_ps(row)
      if summary.id ~= "" or summary.name ~= "" then
        out[#out + 1] = summary
      end
    end
  end
  return util.array(out), nil
end

function M.inspect_container(id, opts)
  local decoded, _, err = exec_json({ "inspect", tostring(id) }, opts, nil, "inspect")
  if err then
    return nil, err
  end

  local items = object_list(decoded)
  if type(items[1]) ~= "table" then
    return nil, errors.new("NOT_FOUND", "未找到容器 " .. tostring(id))
  end
  return summary_from_inspect(items[1], opts, id), nil
end

function M.create_container(payload, opts)
  local args, build_err = common.build_run_args(payload or {}, KIND)
  if build_err then
    return nil, build_err
  end

  local res, err, cmd_str = cli.exec(KIND, args, opts)
  if err then
    return nil, err
  end

  local created = util.trim(res and res.stdout or "")
  if created == "" then
    return nil, errors.new("COMMAND_FAILED", "容器已创建，但未返回容器 ID", {
      command = cmd_str,
    })
  end
  return created, nil
end

local CONTAINER_ACTIONS = {
  start = true,
  stop = true,
  restart = true,
  pause = true,
  unpause = true,
}

function M.container_action(id, action, opts)
  local name = to_text(action):lower()
  if not CONTAINER_ACTIONS[name] then
    return nil, errors.new("VALIDATION_ERROR", "不支持的容器操作：" .. to_text(action))
  end
  local _, err = cli.exec(KIND, { name, tostring(id) }, opts)
  if err then
    return nil, err
  end
  return true, nil
end

function M.remove_container(id, options, opts)
  options = options or {}
  local args = { "rm" }
  if util.parse_bool(options.force) then
    args[#args + 1] = "-f"
  end
  if util.parse_bool(options.removeVolumes) then
    args[#args + 1] = "-v"
  end
  args[#args + 1] = tostring(id)

  local _, err = cli.exec(KIND, args, opts)
  if err then
    return nil, err
  end
  return true, nil
end

-- 解析 prune 输出中的条目与回收空间。
local function parse_prune_output(stdout)
  local names = {}
  local deleted = {}
  local seen = {}
  local in_deleted = false
  local reclaimed = 0

  for _, raw_line in ipairs(util.split_lines(to_text(stdout))) do
    local line = util.trim(raw_line)
    if line ~= "" then
      local total = line:match("^Total reclaimed space:%s*(.+)$")
      if total then
        reclaimed = util.parse_bytes(total)
        in_deleted = false
      elseif line:match("^Deleted [%w%s]+:?$") then
        in_deleted = true
      elseif in_deleted then
        if line:match("^[A-Z][%w%s]+:$") then
          in_deleted = false
        else
          local untagged = line:match("^untagged:%s*(.+)$")
          local removed = line:match("^deleted:%s*(.+)$")
          local value = untagged or removed or line
          if untagged then
            if not seen["name:" .. value] then
              seen["name:" .. value] = true
              names[#names + 1] = value
            end
          elseif removed then
            if not seen["id:" .. value] then
              seen["id:" .. value] = true
              deleted[#deleted + 1] = value
            end
          else
            if not seen["name:" .. value] then
              seen["name:" .. value] = true
              names[#names + 1] = value
            end
          end
        end
      end
    end
  end

  if #names == 0 then
    names = deleted
  end
  return names, reclaimed
end

function M.prune_containers(opts)
  local res, err = cli.exec(KIND, { "container", "prune", "-f" }, opts)
  if err then
    return nil, err
  end

  local names, reclaimed = parse_prune_output(res and res.stdout or "")
  return {
    removedCount = #names,
    reclaimedBytes = reclaimed,
    removedNames = util.array(names),
    message = "已删除 " .. tostring(#names) .. " 个已停止容器。",
  }, nil
end

-- ---------------------------------------------------------------------------
-- 统计
-- ---------------------------------------------------------------------------

local function parse_stat_row(row)
  if type(row) ~= "table" then
    return nil
  end

  local id = to_text(row.id or row.ID or row.Id)
  local name = to_text(row.name or row.Name or row.container or row.Container)
  local mem_used, mem_limit = util.parse_io_pair(row.mem_usage or row.MemUsage)
  local net_rx, net_tx = util.parse_io_pair(row.net_io or row.NetIO)
  local block_read, block_write = util.parse_io_pair(row.block_io or row.BlockIO)
  local mem_percent_value = row.mem_percent or row.MemPerc or row.MemPercent
  local mem_percent = util.parse_percent(mem_percent_value)
  if mem_percent_value == nil and mem_limit > 0 then
    mem_percent = util.round1((mem_used / mem_limit) * 100)
  end

  return {
    id = id,
    name = name,
    cpuPercent = util.parse_percent(row.cpu_percent or row.CPUPerc or row.CpuPercent),
    memUsedBytes = mem_used,
    memLimitBytes = mem_limit,
    memPercent = mem_percent,
    netRxBytes = net_rx,
    netTxBytes = net_tx,
    blockReadBytes = block_read,
    blockWriteBytes = block_write,
    pids = to_number(row.pids or row.PIDs, 0),
    ts = util.iso_now(),
  }
end

function M.list_stats(opts)
  local res, err = cli.exec(
    KIND,
    { "stats", "--no-stream", "--no-trunc", "--format", "json" },
    opts
  )
  if err then
    return nil, nil, err
  end

  local rows = util.parse_ndjson(res and res.stdout or "")
  local by_id = {}
  local list = {}
  for i = 1, #rows do
    local stat = parse_stat_row(rows[i])
    if stat then
      list[#list + 1] = stat
      if stat.id ~= "" then
        by_id[stat.id] = stat
        local short = util.short_id(stat.id)
        if short ~= "" then
          by_id[short] = stat
        end
      end
      if stat.name ~= "" then
        by_id[stat.name] = stat
      end
    end
  end
  return by_id, util.array(list), nil
end

function M.container_stats(id, opts)
  local res, err = cli.exec(
    KIND,
    { "stats", "--no-stream", "--no-trunc", "--format", "json", tostring(id) },
    opts
  )
  if err then
    return nil, err
  end

  local rows = util.parse_ndjson(res and res.stdout or "")
  local stat = parse_stat_row(rows[1])
  if not stat then
    return zero_stat(tostring(id), tostring(id)), nil
  end
  if stat.id == "" then
    stat.id = tostring(id)
  end
  if stat.name == "" then
    stat.name = tostring(id)
  end
  return stat, nil
end

-- ---------------------------------------------------------------------------
-- 日志 / 终端
-- ---------------------------------------------------------------------------

function M.container_logs(id, options, opts)
  options = options or {}
  local tail_value = tonumber(options.tail) or 200
  local tail = math.min(2000, math.max(1, math.floor(tail_value)))

  local res, err = cli.exec(
    KIND,
    { "logs", "--timestamps", "--tail", tostring(tail), tostring(id) },
    merge_opts(opts, {
      maxOutputBytes = 2 * 1024 * 1024,
      allowNonZero = false,
    })
  )
  if err then
    return nil, err
  end

  local lines = common.parse_log_lines(
    res and res.stdout or "",
    res and res.stderr or "",
    { tail = tail, search = options.search }
  )

  return {
    lines = lines,
    container = tostring(id),
    tail = tail,
    timestamps = util.parse_bool(options.timestamps),
    search = options.search or "",
  }, nil
end

function M.log_stream_args(id, options)
  return {
    "logs",
    "-f",
    "--timestamps",
    "--tail",
    tostring(tonumber(options and options.tail) or 0),
    tostring(id),
  }
end

local SHELL_BINS = {
  bash = "/bin/bash",
  ["/bin/bash"] = "/bin/bash",
  ash = "/bin/ash",
  ["/bin/ash"] = "/bin/ash",
  zsh = "/bin/zsh",
  ["/bin/zsh"] = "/bin/zsh",
  sh = "/bin/sh",
  ["/bin/sh"] = "/bin/sh",
}

local function shell_bin(shell)
  if type(shell) ~= "string" then
    return "/bin/sh"
  end
  return SHELL_BINS[shell:lower()] or "/bin/sh"
end

-- 从终端包装输出中剥离 sentinel 行，并取回命令结束时的 cwd。
local function extract_exec_output(stdout, sentinel, fallback_cwd)
  local text = to_text(stdout)
  if sentinel == "" then
    return text, fallback_cwd
  end

  local lines = util.split_lines(text)
  local kept = {}
  local new_cwd = nil
  local index = 1

  while index <= #lines do
    local line = lines[index]
    local position = line:find(sentinel, 1, true)
    if not position then
      kept[#kept + 1] = line
    else
      local rest = util.trim(line:sub(position + #sentinel))
      rest = rest:gsub("^[%s:=|,;]+", "")
      rest = rest:gsub("[%s|;]+$", "")
      if rest ~= "" then
        if rest:sub(1, 1) == "/" then
          new_cwd = rest
        else
          local slash = rest:find("/", 1, true)
          if slash then
            new_cwd = util.trim(rest:sub(slash))
          end
        end
      end

      if new_cwd == nil and index < #lines then
        local next_line = util.trim(lines[index + 1])
        if next_line:sub(1, 1) == "/" then
          new_cwd = next_line
          index = index + 1
        end
      end
    end
    index = index + 1
  end

  return table.concat(kept, "\n"), new_cwd or fallback_cwd
end

local CONTAINER_STATE_ERRORS = {
  "is not running",
  "not running",
  "no such container",
  "not found",
  "unable to find",
  "cannot connect",
  "daemon",
}

local function looks_like_state_error(stderr)
  local lower = to_text(stderr):lower()
  for i = 1, #CONTAINER_STATE_ERRORS do
    if lower:find(CONTAINER_STATE_ERRORS[i], 1, true) then
      return true
    end
  end
  return false
end

function M.exec_command(id, shell, cmd, cwd, opts)
  local binary_shell = shell_bin(shell)
  local wrapped, sentinel = common.exec_shell_wrap(cmd)

  local args = { "exec" }
  if type(cwd) == "string" and cwd ~= "" and cwd:sub(1, 1) == "/" then
    args[#args + 1] = "-w"
    args[#args + 1] = cwd
  end
  args[#args + 1] = tostring(id)
  args[#args + 1] = binary_shell
  args[#args + 1] = "-c"
  args[#args + 1] = wrapped

  local exec_opts = merge_opts(opts, {
    allowNonZero = true,
    maxOutputBytes = 262144,
    timeoutMs = math.min(tonumber(opts and opts.timeoutMs) or 15000, 30000),
  })
  local res, err, cmd_str = cli.exec(KIND, args, exec_opts)

  if res == nil or res.timedOut then
    if err == nil then
      err = errors.classify_cli(KIND, res, nil, cmd_str)
    end
    return nil, err
  end

  local exit_code = to_number(res.exitCode, 0)
  if (exit_code == 125 or exit_code == 126) and looks_like_state_error(res.stderr) then
    return nil, errors.classify_cli(KIND, res, nil, cmd_str)
  end

  local stdout_output, new_cwd = extract_exec_output(res.stdout, sentinel, cwd or "/")
  local stderr_text = to_text(res.stderr):gsub("[\r\n]+$", "")
  local output = stdout_output
  if stderr_text ~= "" then
    if output ~= "" then
      output = output .. "\n" .. stderr_text
    else
      output = stderr_text
    end
  end
  output = output:gsub("[\r\n]+$", "")

  return {
    output = output,
    cwd = new_cwd or cwd or "/",
    exitCode = exit_code,
    truncated = (res.stdoutTruncated or res.stderrTruncated) == true,
  }, nil
end

-- ---------------------------------------------------------------------------
-- 镜像
-- ---------------------------------------------------------------------------

local function add_unique(list, seen, value)
  if type(value) ~= "string" or value == "" or value:find("<none>", 1, true) then
    return
  end
  if not seen[value] then
    seen[value] = true
    list[#list + 1] = value
  end
end

local function image_usage(opts)
  local containers = M.list_containers(opts)
  if type(containers) ~= "table" then
    return nil
  end
  return containers
end

local function apply_image_usage(entries, containers)
  if type(containers) ~= "table" then
    return
  end

  local tag_map = {}
  local id_map = {}
  for i = 1, #entries do
    local entry = entries[i]
    for j = 1, #entry.repoTags do
      tag_map[entry.repoTags[j]] = entry
    end
    for j = 1, #entry.repoDigests do
      tag_map[entry.repoDigests[j]] = entry
    end
    id_map[entry.id] = entry
    local plain = entry.id:gsub("^sha256:", "")
    id_map[plain] = entry
    id_map[plain:sub(1, 12)] = entry
    id_map["sha256:" .. plain:sub(1, 12)] = entry
  end

  for i = 1, #containers do
    local container = containers[i]
    local reference = to_text(container.image)
    if reference ~= "" then
      local entry = tag_map[reference] or id_map[reference]
      if not entry then
        local plain = reference:gsub("^sha256:", "")
        entry = id_map[plain] or id_map[plain:sub(1, 12)]
      end
      if not entry then
        entry = tag_map[reference .. ":latest"]
      end
      if entry and container.name ~= "" and not entry.containerSet[container.name] then
        entry.containerSet[container.name] = true
        entry.containers[#entry.containers + 1] = container.name
      end
    end
  end
end

local function sort_images(a, b)
  local a_name = a.repoTags[1] or "<none>"
  local b_name = b.repoTags[1] or "<none>"
  if a_name == b_name then
    return a.id < b.id
  end
  return a_name:lower() < b_name:lower()
end

local function image_row_value(row, lower_key, upper_key)
  local value = row[lower_key]
  if value == nil then
    value = row[upper_key]
  end
  return value
end

function M.list_images(opts)
  local res, err = cli.exec(
    KIND,
    { "images", "--no-trunc", "--digests", "--format", "json" },
    opts
  )
  if err then
    return nil, err
  end

  local rows = util.parse_ndjson(res and res.stdout or "")
  local entries = {}
  local by_id = {}

  for i = 1, #rows do
    local row = rows[i]
    if type(row) == "table" then
      local id = to_text(image_row_value(row, "Id", "ID"))
      if id == "" then
        id = to_text(row.id)
      end
      if id ~= "" then
        local entry = by_id[id]
        if not entry then
          entry = {
            id = id,
            repoTags = {},
            repoDigests = {},
            tagSet = {},
            digestSet = {},
            sizeBytes = 0,
            virtualSizeBytes = 0,
            created = "",
            architecture = "",
            os = "",
            containers = {},
            containerSet = {},
          }
          by_id[id] = entry
          entries[#entries + 1] = entry
        end

        local tag_sources = { row.RepoTags, row.repoTags, row.Names, row.names }
        for j = 1, #tag_sources do
          local source = tag_sources[j]
          if type(source) == "table" then
            for k = 1, #source do
              local value = to_text(source[k])
              if value:find("@", 1, true) then
                add_unique(entry.repoDigests, entry.digestSet, value)
              else
                add_unique(entry.repoTags, entry.tagSet, value)
              end
            end
          end
        end
        local digest_sources = { row.RepoDigests, row.repoDigests }
        for j = 1, #digest_sources do
          local source = digest_sources[j]
          if type(source) == "table" then
            for k = 1, #source do
              add_unique(entry.repoDigests, entry.digestSet, to_text(source[k]))
            end
          end
        end

        local size = to_number(row.Size or row.size, nil)
        if size == nil then
          size = util.parse_bytes(row.Size or row.size)
        end
        if size > entry.sizeBytes then
          entry.sizeBytes = size
        end
        local virtual_size = to_number(row.VirtualSize or row.virtualSize, nil)
        if virtual_size == nil then
          virtual_size = util.parse_bytes(row.VirtualSize or row.virtualSize)
        end
        if virtual_size > entry.virtualSizeBytes then
          entry.virtualSizeBytes = virtual_size
        end

        if entry.created == "" then
          entry.created = util.normalize_timestamp(
            row.CreatedAt or row.createdAt or row.Created or row.created
          )
        end
        if entry.architecture == "" then
          entry.architecture = to_text(row.Arch or row.Architecture or row.arch)
        end
        if entry.os == "" then
          entry.os = to_text(row.Os or row.OS or row.os)
        end
      end
    end
  end

  if #entries > 0 and not is_light_opts(opts) then
    apply_image_usage(entries, image_usage(opts))
  end

  local out = {}
  for i = 1, #entries do
    local entry = entries[i]
    local epoch = util.parse_timestamp_epoch(entry.created)
    out[#out + 1] = {
      id = entry.id,
      shortId = util.short_id(entry.id),
      repoTags = util.array(entry.repoTags),
      repoDigests = util.array(entry.repoDigests),
      sizeBytes = entry.sizeBytes,
      virtualSizeBytes = entry.virtualSizeBytes,
      created = entry.created,
      createdMs = epoch and math.floor(epoch * 1000) or 0,
      architecture = entry.architecture,
      os = entry.os,
      layers = 0,
      dangling = #entry.repoTags == 0,
      unused = #entry.containers == 0,
      containers = util.array(entry.containers),
      inUse = #entry.containers > 0,
    }
  end

  table.sort(out, sort_images)
  return util.array(out), nil
end

function M.tag_image(id, new_repo_tag, opts)
  local _, err = cli.exec(KIND, { "tag", tostring(id), tostring(new_repo_tag) }, opts)
  if err then
    return nil, err
  end
  return true, nil
end

function M.untag_image(repo_tag, opts)
  local _, err = cli.exec(KIND, { "rmi", tostring(repo_tag) }, opts)
  if err then
    return nil, err
  end
  return true, nil
end

function M.remove_image(id, options, opts)
  options = options or {}
  local args = { "rmi" }
  if util.parse_bool(options.force) then
    args[#args + 1] = "-f"
  end
  args[#args + 1] = tostring(id)

  local _, err = cli.exec(KIND, args, opts)
  if err then
    return nil, err
  end
  return true, nil
end

function M.prune_images(options, opts)
  options = options or {}
  local args = { "image", "prune", "-f" }
  if util.parse_bool(options.allUnused) then
    args[#args + 1] = "-a"
  end

  local res, err = cli.exec(KIND, args, opts)
  if err then
    return nil, err
  end

  local names, reclaimed = parse_prune_output(res and res.stdout or "")
  return {
    removedCount = #names,
    reclaimedBytes = reclaimed,
    removedNames = util.array(names),
    message = "已清理 " .. tostring(#names) .. " 个镜像，回收 " .. tostring(reclaimed) .. " 字节。",
  }, nil
end

-- ---------------------------------------------------------------------------
-- 网络
-- ---------------------------------------------------------------------------

local function container_state_map(containers)
  local map = {}
  if type(containers) ~= "table" then
    return map
  end
  for i = 1, #containers do
    local container = containers[i]
    if container.id ~= "" then
      map[container.id] = container.state
    end
    if container.shortId ~= "" then
      map[container.shortId] = container.state
    end
    if container.name ~= "" then
      map[container.name] = container.state
    end
  end
  return map
end

local function strip_cidr(value)
  local text = util.trim(to_text(value))
  local address = text:match("^([^/]+)")
  if address then
    return util.trim(address)
  end
  return text
end

local function network_container_entry(id, name, ipv4, mac, state_map)
  local cid = to_text(id)
  local state = state_map[cid]
  if state == nil and cid ~= "" then
    state = state_map[util.short_id(cid)]
  end
  if state == nil and to_text(name) ~= "" then
    state = state_map[to_text(name)]
  end
  return {
    id = cid,
    name = to_text(name),
    ipv4 = strip_cidr(ipv4),
    mac = to_text(mac),
    state = state or "",
  }
end

local function parse_network_containers(raw, state_map)
  local out = {}
  if type(raw) ~= "table" then
    return out
  end

  for key, value in pairs(raw) do
    if type(value) == "table" then
      local cid = value.Id or value.ID or value.id
      if cid == nil and type(key) == "string" then
        cid = key
      end
      local name = value.Name or value.name or ""
      local ipv4 = value.IPv4Address or value.ipv4_address or value.ip or ""
      local mac = value.MacAddress or value.mac_address or value.mac or ""
      out[#out + 1] = network_container_entry(cid, name, ipv4, mac, state_map)
    end
  end
  return out
end

local function fallback_network_containers(network_name, containers)
  local out = {}
  if type(containers) ~= "table" or network_name == "" then
    return out
  end

  for i = 1, #containers do
    local container = containers[i]
    local networks = container.networks or {}
    for j = 1, #networks do
      if networks[j] == network_name then
        out[#out + 1] = {
          id = container.id,
          name = container.name,
          ipv4 = "",
          mac = "",
          state = container.state or "",
        }
        break
      end
    end
  end
  return out
end

local function sort_network_containers(containers)
  table.sort(containers, function(a, b)
    local a_name = to_text(a.name):lower()
    local b_name = to_text(b.name):lower()
    if a_name == b_name then
      return to_text(a.id) < to_text(b.id)
    end
    return a_name < b_name
  end)
end

local function network_primary_subnet(raw)
  local subnets = raw.subnets or raw.Subnets
  if type(subnets) == "table" and type(subnets[1]) == "table" then
    return to_text(subnets[1].subnet or subnets[1].Subnet),
      to_text(subnets[1].gateway or subnets[1].Gateway),
      to_text(subnets[1].ip_range or subnets[1].IPRange)
  end

  local ipam = raw.ipam or raw.IPAM
  local configs = type(ipam) == "table" and (ipam.config or ipam.Config) or nil
  if type(configs) == "table" and type(configs[1]) == "table" then
    local config = configs[1]
    return to_text(config.subnet or config.Subnet),
      to_text(config.gateway or config.Gateway),
      to_text(config.ip_range or config.IPRange)
  end

  return "", "", ""
end

local function network_row_values(row)
  local id = to_text(row.id or row.Id or row.ID)
  local name = to_text(row.name or row.Name)
  local subnet, gateway = "", ""
  local subnets = row.subnets or row.Subnets
  if type(subnets) == "table" and type(subnets[1]) == "table" then
    subnet = to_text(subnets[1].subnet or subnets[1].Subnet)
    gateway = to_text(subnets[1].gateway or subnets[1].Gateway)
  end
  return id, name, subnet, gateway
end

local function enrich_network(entry, raw, state_map, containers)
  local subnet, gateway, ip_range = network_primary_subnet(raw)
  if subnet ~= "" then
    entry.subnet = subnet
  end
  if gateway ~= "" then
    entry.gateway = gateway
  end
  if ip_range ~= "" then
    entry.ipRange = ip_range
  end

  local driver = to_text(raw.driver or raw.Driver)
  if driver ~= "" then
    entry.driver = driver
  end

  local labels = raw.labels or raw.Labels
  if type(labels) == "table" then
    entry.labels = parse_labels(labels)
  elseif type(labels) == "string" then
    entry.labels = util.parse_kv_csv(labels)
  end

  if raw.internal ~= nil then
    entry.internal = util.parse_bool(raw.internal)
  elseif raw.Internal ~= nil then
    entry.internal = util.parse_bool(raw.Internal)
  end
  local scope = to_text(raw.scope or raw.Scope)
  if scope ~= "" then
    entry.scope = scope
  end
  local created = raw.created or raw.Created or raw.CreatedAt or raw.createdAt
  if created ~= nil then
    entry.created = util.normalize_timestamp(created)
  end

  entry.containers = parse_network_containers(raw.containers or raw.Containers, state_map)
  if #entry.containers == 0 then
    entry.containers = fallback_network_containers(entry.name, containers)
  end
  sort_network_containers(entry.containers)
  entry.containerCount = #entry.containers
  entry.unused = entry.containerCount == 0
end

function M.list_networks(opts)
  local res, err = cli.exec(KIND, { "network", "ls", "--format", "json" }, opts)
  if err then
    return nil, err
  end

  local rows = util.parse_ndjson(res and res.stdout or "")
  local entries = {}
  local by_id = {}
  local by_name = {}
  local ids = {}

  for i = 1, #rows do
    local row = rows[i]
    if type(row) == "table" then
      local id, name, subnet, gateway = network_row_values(row)
      if id ~= "" or name ~= "" then
        local entry = {
          id = id,
          shortId = util.short_id(id),
          name = name,
          driver = to_text(row.driver or row.Driver) ~= ""
            and to_text(row.driver or row.Driver) or "bridge",
          scope = to_text(row.scope or row.Scope) ~= ""
            and to_text(row.scope or row.Scope) or "local",
          builtin = common.BUILTIN_NETWORKS[name] == true,
          internal = util.parse_bool(row.internal ~= nil and row.internal or row.Internal),
          subnet = subnet,
          gateway = gateway,
          ipRange = "",
          created = util.normalize_timestamp(
            row.created or row.Created or row.CreatedAt or row.createdAt
          ),
          labels = parse_labels(row.labels or row.Labels),
          containers = {},
          containerCount = 0,
          unused = true,
        }
        entries[#entries + 1] = entry
        if id ~= "" then
          by_id[id] = entry
          ids[#ids + 1] = id
        end
        if name ~= "" then
          by_name[name] = entry
        end
      end
    end
  end

  if not is_light_opts(opts) then
    local containers = {}
    if #entries > 0 then
      local fetched = M.list_containers(opts)
      if type(fetched) == "table" then
        containers = fetched
      end
    end
    local state_map = container_state_map(containers)

    if #ids > 0 then
      local inspect_args = { "network", "inspect" }
      for i = 1, #ids do
        inspect_args[#inspect_args + 1] = ids[i]
      end

      local inspect_res, inspect_err = cli.exec(KIND, inspect_args, merge_opts(opts, {
        allowNonZero = true,
        maxOutputBytes = MAX_INSPECT_BYTES,
      }))
      local decoded = nil
      if inspect_res ~= nil and inspect_err == nil then
        decoded = decode_json(inspect_res.stdout or "")
      end

      for _, raw in ipairs(object_list(decoded)) do
        local raw_id = to_text(raw.id or raw.Id or raw.ID)
        local raw_name = to_text(raw.name or raw.Name)
        local entry = by_id[raw_id] or by_name[raw_name]
        if entry then
          enrich_network(entry, raw, state_map, containers)
        end
      end
    end

    for i = 1, #entries do
      local entry = entries[i]
      if #entry.containers == 0 then
        entry.containers = fallback_network_containers(entry.name, containers)
        sort_network_containers(entry.containers)
        entry.containerCount = #entry.containers
        entry.unused = entry.containerCount == 0
      end
    end
  end

  table.sort(entries, function(a, b)
    local a_name = to_text(a.name):lower()
    local b_name = to_text(b.name):lower()
    if a_name == b_name then
      return to_text(a.id) < to_text(b.id)
    end
    return a_name < b_name
  end)

  local out = {}
  for i = 1, #entries do
    local entry = entries[i]
    out[#out + 1] = {
      id = entry.id,
      shortId = entry.shortId,
      name = entry.name,
      driver = entry.driver,
      scope = entry.scope,
      builtin = entry.builtin,
      internal = entry.internal,
      subnet = entry.subnet,
      gateway = entry.gateway,
      ipRange = entry.ipRange,
      created = entry.created,
      labels = entry.labels,
      containers = util.array(entry.containers),
      containerCount = entry.containerCount,
      unused = entry.unused,
    }
  end
  return util.array(out), nil
end

function M.inspect_network(id, opts)
  local decoded, _, err = exec_json(
    { "network", "inspect", tostring(id) },
    opts,
    { maxOutputBytes = MAX_INSPECT_BYTES },
    "network inspect"
  )
  if err then
    return nil, err
  end

  local items = object_list(decoded)
  local raw = items[1]
  if type(raw) ~= "table" then
    return nil, errors.new("NOT_FOUND", "未找到网络 " .. tostring(id))
  end

  local containers = M.list_containers(opts)
  if type(containers) ~= "table" then
    containers = {}
  end
  local state_map = container_state_map(containers)

  local requested = to_text(id)
  local network_id = to_text(raw.id or raw.Id or raw.ID)
  if network_id == "" then
    network_id = requested
  end
  local name = to_text(raw.name or raw.Name)
  if name == "" then
    name = network_id
  end
  local subnet, gateway, ip_range = network_primary_subnet(raw)
  local labels = raw.labels or raw.Labels
  local entry = {
    id = network_id,
    shortId = util.short_id(network_id),
    name = name,
    driver = to_text(raw.driver or raw.Driver) ~= ""
      and to_text(raw.driver or raw.Driver) or "bridge",
    scope = to_text(raw.scope or raw.Scope) ~= ""
      and to_text(raw.scope or raw.Scope) or "local",
    builtin = common.BUILTIN_NETWORKS[name] == true,
    internal = util.parse_bool(raw.internal ~= nil and raw.internal or raw.Internal),
    subnet = subnet,
    gateway = gateway,
    ipRange = ip_range,
    created = util.normalize_timestamp(
      raw.created or raw.Created or raw.CreatedAt or raw.createdAt
    ),
    labels = type(labels) == "table" and parse_labels(labels)
      or (type(labels) == "string" and util.parse_kv_csv(labels) or {}),
    containers = {},
    containerCount = 0,
    unused = true,
  }
  entry.containers = parse_network_containers(raw.containers or raw.Containers, state_map)
  if #entry.containers == 0 then
    entry.containers = fallback_network_containers(name, containers)
  end
  sort_network_containers(entry.containers)
  entry.containerCount = #entry.containers
  entry.unused = entry.containerCount == 0

  local options_map = {}
  local raw_options = raw.options or raw.Options
  if type(raw_options) == "table" then
    options_map = parse_labels(raw_options)
  end

  local ipam_driver = "default"
  local ipam_options = raw.ipam_options or raw.IPAMOptions
  if type(ipam_options) == "table" then
    local driver = ipam_options.driver or ipam_options.Driver
    if type(driver) == "string" and driver ~= "" then
      ipam_driver = driver
    end
  end

  local remove_command = cli.format_cmd(bin_of(opts), { "network", "rm", name })

  return {
    id = entry.id,
    shortId = entry.shortId,
    name = entry.name,
    driver = entry.driver,
    scope = entry.scope,
    builtin = entry.builtin,
    internal = entry.internal,
    subnet = entry.subnet,
    gateway = entry.gateway,
    ipRange = entry.ipRange,
    created = entry.created,
    labels = entry.labels,
    containers = util.array(entry.containers),
    containerCount = entry.containerCount,
    unused = entry.unused,
    ipam = {
      driver = ipam_driver,
      subnet = entry.subnet,
      gateway = entry.gateway,
      ipRange = entry.ipRange,
    },
    options = options_map,
    containersDetail = util.array(entry.containers),
    removeCommand = remove_command,
  }, nil
end

function M.create_network(payload, opts)
  payload = payload or {}
  local name = util.trim(payload.name or "")
  if not util.is_valid_name(name) then
    return nil, errors.new("VALIDATION_ERROR", "网络名称不合法", {
      details = "仅允许字母、数字、下划线、点和连字符，且不能以符号开头",
    })
  end

  local args = { "network", "create" }
  local driver = util.trim(payload.driver or "")
  if driver ~= "" then
    args[#args + 1] = "--driver"
    args[#args + 1] = driver
  end
  local subnet = util.trim(payload.subnet or "")
  if subnet ~= "" then
    args[#args + 1] = "--subnet"
    args[#args + 1] = subnet
  end
  local gateway = util.trim(payload.gateway or "")
  if gateway ~= "" then
    args[#args + 1] = "--gateway"
    args[#args + 1] = gateway
  end
  if util.parse_bool(payload.internal) then
    args[#args + 1] = "--internal"
  end

  append_label_args(args, payload.labels)

  args[#args + 1] = name

  local res, err = cli.exec(KIND, args, opts)
  if err then
    return nil, err
  end
  local created = util.trim(res and res.stdout or "")
  if created == "" then
    created = name
  end
  return created, nil
end

function M.remove_network(id, opts)
  local _, err = cli.exec(KIND, { "network", "rm", tostring(id) }, opts)
  if err then
    return nil, err
  end
  return true, nil
end

function M.disconnect_network(network_id, container_id, opts)
  local _, err = cli.exec(
    KIND,
    { "network", "disconnect", tostring(network_id), tostring(container_id) },
    opts
  )
  if err then
    return nil, err
  end
  return true, nil
end

-- ---------------------------------------------------------------------------
-- 存储卷
-- ---------------------------------------------------------------------------

local function volume_usage(opts)
  local usage = {}
  local containers = M.list_containers(opts)
  if type(containers) ~= "table" or #containers == 0 then
    return usage
  end

  local ids = {}
  local name_by_id = {}
  for i = 1, #containers do
    local container = containers[i]
    if type(container.id) == "string" and container.id ~= "" then
      ids[#ids + 1] = container.id
      name_by_id[container.id] = container.name
      if container.shortId ~= "" then
        name_by_id[container.shortId] = container.name
      end
    end
  end
  if #ids == 0 then
    return usage
  end

  local batch_size = 50
  local index = 1
  while index <= #ids do
    local args = { "inspect" }
    local last = math.min(index + batch_size - 1, #ids)
    for i = index, last do
      args[#args + 1] = ids[i]
    end

    local res, err = cli.exec(KIND, args, merge_opts(opts, {
      allowNonZero = true,
      maxOutputBytes = MAX_INSPECT_BYTES,
    }))
    if err == nil and res ~= nil then
      local decoded = decode_json(res.stdout or "")
      for _, item in ipairs(object_list(decoded)) do
        local cid = to_text(item.Id or item.ID or item.id)
        local cname = strip_leading_slash(item.Name or item.name)
        if cname == "" then
          cname = name_by_id[cid] or ""
        end

        local mounts = common.parse_mounts(item.Mounts or item.mounts or {})
        for j = 1, #mounts do
          local mount = mounts[j]
          if mount.type == "volume" and mount.name ~= "" then
            local list = usage[mount.name]
            if not list then
              list = {}
              usage[mount.name] = list
            end
            list[#list + 1] = {
              id = cid,
              name = cname,
              destination = mount.destination,
              mode = mount.mode,
            }
          end
        end
      end
    end

    index = last + 1
  end

  return usage
end

local function volume_containers(usage, name)
  local list = usage[name]
  if type(list) ~= "table" then
    return {}
  end
  return list
end

function M.list_volumes(opts)
  local res, err = cli.exec(KIND, { "volume", "ls", "--format", "json" }, opts)
  if err then
    return nil, err
  end

  local rows = util.parse_ndjson(res and res.stdout or "")
  local usage = {}
  if #rows > 0 and not is_light_opts(opts) then
    usage = volume_usage(opts)
  end
  local out = {}

  for i = 1, #rows do
    local row = rows[i]
    if type(row) == "table" then
      local name = to_text(row.Name or row.name)
      if name ~= "" then
        local containers = volume_containers(usage, name)
        local driver = to_text(row.Driver or row.driver)
        local scope = to_text(row.Scope or row.scope)
        out[#out + 1] = {
          name = name,
          driver = driver ~= "" and driver or "local",
          mountpoint = to_text(row.Mountpoint or row.mountpoint),
          scope = scope ~= "" and scope or "local",
          created = util.normalize_timestamp(
            row.CreatedAt or row.createdAt or row.Created or row.created
          ),
          labels = parse_labels(row.Labels or row.labels),
          sizeBytes = util.parse_bytes(row.Size or row.size),
          containers = util.array(containers),
          unused = #containers == 0,
        }
      end
    end
  end

  table.sort(out, function(a, b)
    return to_text(a.name):lower() < to_text(b.name):lower()
  end)
  return util.array(out), nil
end

function M.inspect_volume(name, opts)
  local decoded, _, err = exec_json(
    { "volume", "inspect", tostring(name) },
    opts,
    nil,
    "volume inspect"
  )
  if err then
    return nil, err
  end

  local items = object_list(decoded)
  local raw = items[1]
  if type(raw) ~= "table" then
    return nil, errors.new("NOT_FOUND", "未找到存储卷 " .. tostring(name))
  end

  local volume_name = to_text(raw.Name or raw.name)
  if volume_name == "" then
    volume_name = to_text(name)
  end
  local usage = volume_usage(opts)
  local containers = volume_containers(usage, volume_name)

  local labels = raw.Labels or raw.labels
  local mountpoint = to_text(raw.Mountpoint or raw.mountpoint)
  local binary = bin_of(opts)
  local mount_command = cli.format_cmd(binary, {
    "run",
    "--rm",
    "-it",
    "-v",
    volume_name .. ":/mnt/" .. volume_name,
    "alpine",
    "sh",
  })

  return {
    name = volume_name,
    driver = to_text(raw.Driver or raw.driver) ~= ""
      and to_text(raw.Driver or raw.driver) or "local",
    mountpoint = mountpoint,
    scope = to_text(raw.Scope or raw.scope) ~= ""
      and to_text(raw.Scope or raw.scope) or "local",
    created = util.normalize_timestamp(
      raw.CreatedAt or raw.createdAt or raw.Created or raw.created
    ),
    labels = type(labels) == "table" and parse_labels(labels)
      or (type(labels) == "string" and util.parse_kv_csv(labels) or {}),
    sizeBytes = util.parse_bytes(raw.Size or raw.size),
    containers = util.array(containers),
    unused = #containers == 0,
    mountCommand = mount_command,
    inspect = raw,
  }, nil
end

function M.create_volume(payload, opts)
  payload = payload or {}
  local name = util.trim(payload.name or "")
  if not util.is_valid_name(name) then
    return nil, errors.new("VALIDATION_ERROR", "存储卷名称不合法", {
      details = "仅允许字母、数字、下划线、点和连字符，且不能以符号开头",
    })
  end

  local args = { "volume", "create" }
  local driver = util.trim(payload.driver or "")
  if driver ~= "" then
    args[#args + 1] = "--driver"
    args[#args + 1] = driver
  end

  append_label_args(args, payload.labels)

  args[#args + 1] = name

  local res, err = cli.exec(KIND, args, opts)
  if err then
    return nil, err
  end
  local created = util.trim(res and res.stdout or "")
  if created == "" then
    created = name
  end
  return created, nil
end

function M.remove_volume(name, options, opts)
  options = options or {}
  local args = { "volume", "rm" }
  if util.parse_bool(options.force) then
    args[#args + 1] = "-f"
  end
  args[#args + 1] = tostring(name)

  local _, err = cli.exec(KIND, args, opts)
  if err then
    return nil, err
  end
  return true, nil
end

function M.prune_volumes(opts)
  local res, err = cli.exec(KIND, { "volume", "prune", "-f" }, opts)
  if err then
    return nil, err
  end

  local names, reclaimed = parse_prune_output(res and res.stdout or "")
  return {
    removedCount = #names,
    reclaimedBytes = reclaimed,
    removedNames = util.array(names),
    message = "已清理 " .. tostring(#names) .. " 个未使用卷。",
  }, nil
end

-- ---------------------------------------------------------------------------
-- 磁盘占用
-- ---------------------------------------------------------------------------

-- Podman 的 df 既可能是类型行数组，也可能是汇总对象，统一成 Type 行。
local function normalize_df_rows(rows)
  local out = {}
  for i = 1, #rows do
    local row = rows[i]
    if type(row) == "table" then
      local raw_type = row.Type or row.type
      if raw_type ~= nil then
        out[#out + 1] = {
          Type = raw_type,
          TotalCount = row.TotalCount or row.Total or row.totalCount or row.total,
          Active = row.Active or row.active,
          Size = row.Size or row.size,
          Reclaimable = row.Reclaimable or row.reclaimable,
        }
      else
        local specs = {
          { keys = { "Images", "images" }, type_name = "Images" },
          { keys = { "Containers", "containers" }, type_name = "Containers" },
          { keys = { "Local Volumes", "local_volumes", "Volumes", "volumes" }, type_name = "Local Volumes" },
          { keys = { "Build Cache", "build_cache", "BuildCache", "buildCache" }, type_name = "Build Cache" },
        }
        for j = 1, #specs do
          local spec = specs[j]
          local nested = nil
          local prefix = nil
          for k = 1, #spec.keys do
            local key = spec.keys[k]
            if type(row[key]) == "table" then
              nested = row[key]
              prefix = key
              break
            end
            if prefix == nil and (row[key .. "Size"] ~= nil or row[key:lower() .. "_size"] ~= nil) then
              prefix = key
            end
          end

          if type(nested) == "table" then
            out[#out + 1] = {
              Type = spec.type_name,
              TotalCount = nested.TotalCount or nested.Total or nested.totalCount or nested.total,
              Active = nested.Active or nested.active,
              Size = nested.Size or nested.size,
              Reclaimable = nested.Reclaimable or nested.reclaimable,
            }
          elseif prefix ~= nil then
            local lower = prefix:lower()
            local count = row[prefix .. "Count"] or row[prefix .. "Total"]
              or row[lower .. "_count"]
            if count == nil and type(row[prefix]) == "number" then
              count = row[prefix]
            end
            out[#out + 1] = {
              Type = spec.type_name,
              TotalCount = count,
              Size = row[prefix .. "Size"] or row[lower .. "_size"],
              Reclaimable = row[prefix .. "Reclaimable"] or row[lower .. "_reclaimable"],
            }
          end
        end
      end
    end
  end
  return out
end

function M.system_df(opts)
  local res, err = cli.exec(KIND, { "system", "df", "--format", "json" }, opts)
  if err then
    return nil, err
  end

  local parsed = util.parse_ndjson(res and res.stdout or "")
  local rows = normalize_df_rows(parsed)
  local data = common.parse_df_rows(rows, KIND)

  return {
    totalBytes = to_number(data and data.totalBytes, 0),
    reclaimableBytes = to_number(data and data.reclaimableBytes, 0),
    breakdown = util.array(data and data.breakdown or {}),
  }, nil
end

-- ---------------------------------------------------------------------------
-- 镜像拉取
-- ---------------------------------------------------------------------------

function M.pull_image_args(full_ref)
  return { "pull", to_text(full_ref) }
end

-- ---------------------------------------------------------------------------
-- Compose 驱动
-- ---------------------------------------------------------------------------

local function compose_spec(opts)
  local spec = {
    bin = bin_of(opts),
    prefix = { "compose" },
    engine_kind = KIND,
    available = true,
    err = nil,
  }

  local requested = type(opts) == "table" and opts.composeBinary or nil

  if requested == "podman-compose" then
    local path = host.process.lookPath("podman-compose")
    if type(path) == "string" and path ~= "" then
      spec.bin = path
      spec.prefix = {}
      return spec
    end
  end

  if requested == "docker-compose" then
    local path = host.process.lookPath("docker-compose")
    if type(path) == "string" and path ~= "" then
      spec.bin = path
      spec.prefix = {}
      return spec
    end
  end

  return spec
end

function M.compose_spec(opts)
  return compose_spec(opts)
end

local function compose_full_args(spec, args)
  local out = {}
  for i = 1, #spec.prefix do
    out[#out + 1] = spec.prefix[i]
  end
  for i = 1, #args do
    out[#out + 1] = args[i]
  end
  return out
end

local function compose_exec_opts(opts, spec, extra)
  local merged = merge_opts(opts, { bin = spec.bin })
  if type(extra) == "table" then
    for key, value in pairs(extra) do
      merged[key] = value
    end
  end
  return merged
end

local function compose_combined_output(res)
  return (to_text(res and res.stderr) .. "\n" .. to_text(res and res.stdout)):lower()
end

local function compose_looks_missing(combined)
  local markers = {
    "'compose' is not a docker command",
    "compose is not a docker command",
    "is not a docker command",
    "compose is not a podman command",
    "unknown command \"compose\"",
    "unknown command: compose",
    "command not found",
    "no such file or directory",
    "executable file not found",
    "unknown flag",
    "unknown shorthand",
  }
  for i = 1, #markers do
    if combined:find(markers[i], 1, true) ~= nil then
      return true
    end
  end
  return false
end

-- JSON 数组优先（util.parse_ndjson 内部已实现），否则按 NDJSON 逐行解析。
local function compose_parse_rows(text)
  local trimmed = util.trim(text)
  if trimmed == "" or trimmed == "[]" then
    return {}, true
  end
  return util.parse_ndjson(text), false
end

function M.list_compose_projects(opts)
  local spec = compose_spec(opts)
  local exec_opts = compose_exec_opts(opts, spec, { allowNonZero = true })

  local args = compose_full_args(spec, { "ls", "-a", "--format", "json" })
  local res, err, cmd_str = cli.exec(KIND, args, exec_opts)
  if res == nil then
    return nil, err
  end

  local combined = compose_combined_output(res)
  local exit_code = to_number(res.exitCode, 0)

  if exit_code ~= 0 and (combined:find("unknown flag", 1, true) ~= nil
      or combined:find("unknown shorthand", 1, true) ~= nil) then
    args = compose_full_args(spec, { "ls", "--format", "json" })
    res, err, cmd_str = cli.exec(KIND, args, exec_opts)
    if res == nil then
      return nil, err
    end
    combined = compose_combined_output(res)
    exit_code = to_number(res.exitCode, 0)
  end

  local rows, empty = compose_parse_rows(res.stdout or "")
  if empty then
    return util.array(), nil
  end

  if exit_code ~= 0 then
    if compose_looks_missing(combined) then
      return util.array(), nil
    end
    if #rows == 0 then
      return nil, errors.classify_cli(KIND, res, nil, cmd_str)
    end
  end

  return common.parse_compose_ls_rows(rows), nil
end

function M.compose_ps(project_name, config_file, working_dir, opts)
  local spec = compose_spec(opts)
  local project = to_text(project_name)
  local config = to_text(config_file)
  local workdir = to_text(working_dir)

  local args = {}
  if workdir ~= "" then
    args[#args + 1] = "--project-directory"
    args[#args + 1] = workdir
  end
  if project ~= "" then
    args[#args + 1] = "-p"
    args[#args + 1] = project
  end
  if config ~= "" then
    args[#args + 1] = "-f"
    args[#args + 1] = config
  end
  args[#args + 1] = "ps"
  args[#args + 1] = "-a"
  args[#args + 1] = "--format"
  args[#args + 1] = "json"

  local exec_opts = compose_exec_opts(opts, spec, {
    allowNonZero = true,
    cwd = workdir ~= "" and workdir or nil,
  })
  local res, err, cmd_str = cli.exec(KIND, compose_full_args(spec, args), exec_opts)
  if res == nil then
    return nil, err
  end

  local rows, empty = compose_parse_rows(res.stdout or "")
  if empty or #rows == 0 then
    return util.array(), nil
  end

  local exit_code = to_number(res.exitCode, 0)
  if exit_code ~= 0 then
    local combined = compose_combined_output(res)
    if combined:find("no such", 1, true) ~= nil
      or combined:find("not found", 1, true) ~= nil
      or combined:find("no configuration file", 1, true) ~= nil
      or combined:find("no container", 1, true) ~= nil
      or compose_looks_missing(combined) then
      return util.array(), nil
    end
    -- 仍有可解析行时以实际数据为准，避免把警告误判为致命错误。
  end

  return common.parse_compose_ps_rows(rows), nil
end

function M.compose_validate(config_file, env_file, project_dir, opts)
  local spec = compose_spec(opts)
  local config = to_text(config_file)
  local envfile = to_text(env_file)
  local project = to_text(project_dir)

  local base = {}
  if project ~= "" then
    base[#base + 1] = "--project-directory"
    base[#base + 1] = project
  end
  if config ~= "" then
    base[#base + 1] = "-f"
    base[#base + 1] = config
  end
  if envfile ~= "" then
    base[#base + 1] = "--env-file"
    base[#base + 1] = envfile
  end

  local exec_opts = compose_exec_opts(opts, spec, {
    allowNonZero = true,
    cwd = project ~= "" and project or nil,
  })

  local function with_config(extra_args)
    local args = {}
    for i = 1, #base do
      args[#args + 1] = base[i]
    end
    for i = 1, #extra_args do
      args[#args + 1] = extra_args[i]
    end
    return compose_full_args(spec, args)
  end

  local used_json = true
  local res, err, cmd_str = cli.exec(
    KIND,
    with_config({ "config", "--format", "json" }),
    exec_opts
  )
  if res == nil then
    return nil, err
  end

  local exit_code = to_number(res.exitCode, 0)
  local stderr_lower = to_text(res.stderr):lower()

  if exit_code ~= 0
    and (stderr_lower:find("unknown flag", 1, true) ~= nil
      or stderr_lower:find("unknown shorthand", 1, true) ~= nil)
    and stderr_lower:find("format", 1, true) ~= nil then
    used_json = false
    res, err, cmd_str = cli.exec(KIND, with_config({ "config", "-q" }), exec_opts)
    if res == nil then
      return nil, err
    end
    exit_code = to_number(res.exitCode, 0)
  end

  local parsed = nil
  if used_json and exit_code == 0 then
    local decoded = decode_json(res.stdout or "")
    if type(decoded) == "table" then
      parsed = common.parse_compose_config_json(decoded)
    end
  end

  return {
    ok = exit_code == 0 and res.timedOut ~= true,
    exitCode = exit_code,
    stdout = to_text(res.stdout),
    stderr = to_text(res.stderr),
    parsed = parsed,
    command = cmd_str or "",
  }, nil
end

local COMPOSE_ACTIONS = {
  up = true,
  down = true,
  restart = true,
  pull = true,
  recreate = true,
  remove = true,
}

function M.compose_action_args(action, project_name, config_file, env_file, project_dir, options, opts)
  local name = to_text(action):lower()
  if not COMPOSE_ACTIONS[name] then
    return nil, errors.new("VALIDATION_ERROR", "不支持的 Compose 操作：" .. to_text(action))
  end
  if type(options) ~= "table" then
    options = {}
  end

  local spec = compose_spec(opts)
  local project = to_text(project_name)
  local config = to_text(config_file)
  local envfile = to_text(env_file)
  local workdir = to_text(project_dir)

  local args = {}
  if workdir ~= "" then
    args[#args + 1] = "--project-directory"
    args[#args + 1] = workdir
  end
  if project ~= "" then
    args[#args + 1] = "-p"
    args[#args + 1] = project
  end
  if config ~= "" then
    args[#args + 1] = "-f"
    args[#args + 1] = config
  end
  if envfile ~= "" then
    args[#args + 1] = "--env-file"
    args[#args + 1] = envfile
  end

  local remove_volumes = util.parse_bool(options.removeVolumes)

  if name == "up" then
    args[#args + 1] = "up"
    args[#args + 1] = "-d"
    args[#args + 1] = "--remove-orphans"
  elseif name == "down" then
    args[#args + 1] = "down"
    args[#args + 1] = "--remove-orphans"
    if remove_volumes then
      args[#args + 1] = "--volumes"
    end
  elseif name == "restart" then
    args[#args + 1] = "restart"
  elseif name == "pull" then
    args[#args + 1] = "pull"
  elseif name == "recreate" then
    args[#args + 1] = "up"
    args[#args + 1] = "-d"
    args[#args + 1] = "--force-recreate"
    args[#args + 1] = "--remove-orphans"
  elseif name == "remove" then
    args[#args + 1] = "down"
    args[#args + 1] = "--remove-orphans"
    if remove_volumes then
      args[#args + 1] = "--volumes"
    end
  end

  return {
    bin = spec.bin,
    args = compose_full_args(spec, args),
    cwd = workdir ~= "" and workdir or nil,
  }, nil
end

return M
