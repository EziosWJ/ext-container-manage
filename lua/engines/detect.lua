-- lua/engines/detect.lua
-- Docker / Podman 引擎发现、活动引擎选择、连接与 sudo 测试。
-- 目标运行时：Extension-Host v0.3.x（GopherLua，Lua 5.1 语法）。

local util = require("lib.util")
local errors = require("lib.errors")
local cli = require("lib.cli")
local store = require("lib.store")
local common = require("engines.common")

local M = {}

local ENGINE_DEFS = {
  {
    id = "docker",
    kind = "docker",
    name = "Docker Engine",
    vendor = "Docker Inc.",
    binary = "docker",
  },
  {
    id = "podman-rootless",
    kind = "podman",
    name = "Podman",
    vendor = "Red Hat",
    binary = "podman",
  },
}

local cached = nil
local active_id = nil

-- ---------------------------------------------------------------------------
-- 基础辅助
-- ---------------------------------------------------------------------------

local function user_info()
  local user = host.user
  if type(user) ~= "table" then
    user = {}
  end
  return user
end

-- 兼容只提供 id 的调用方（例如测试或上层服务缓存的精简引擎对象）。
local function engine_kind(engine)
  if type(engine) == "string" then
    if engine:find("podman", 1, true) then
      return "podman"
    end
    return "docker"
  end
  if type(engine) ~= "table" then
    return "docker"
  end
  if type(engine.kind) == "string" and engine.kind ~= "" then
    return engine.kind
  end
  local marker = tostring(engine.id or engine.engine or "")
  if marker:find("podman", 1, true) then
    return "podman"
  end
  return "docker"
end

local function uid_string(user)
  local uid = user and user.uid
  if uid == nil then
    return ""
  end
  if type(uid) == "number" then
    return string.format("%d", math.floor(uid))
  end
  return util.trim(tostring(uid))
end

local function to_text(value, fallback)
  if value == nil then
    return fallback == nil and "" or tostring(fallback)
  end
  return tostring(value)
end

local function first_non_empty(values, fallback)
  for i = 1, #values do
    local value = values[i]
    if value ~= nil and tostring(value) ~= "" then
      return tostring(value)
    end
  end
  return fallback == nil and "" or tostring(fallback)
end

local function platform_of(os_name, arch)
  local os_text = to_text(os_name)
  local arch_text = to_text(arch)
  if os_text == "" then
    return arch_text
  end
  if arch_text == "" then
    return os_text
  end
  return os_text .. "/" .. arch_text
end

local function first_line(text)
  if type(text) ~= "string" then
    return ""
  end
  local lines = util.split_lines(text)
  if #lines == 0 then
    return ""
  end
  return util.trim(lines[1])
end

local function decode_json(text)
  if type(text) ~= "string" or util.trim(text) == "" then
    return nil
  end
  local ok, decoded = pcall(host.json.decode, text)
  if ok and type(decoded) == "table" then
    return decoded
  end
  return nil
end

local function host_name()
  local names = { "HOSTNAME", "HOST", "COMPUTERNAME" }
  for i = 1, #names do
    local value = os.getenv(names[i])
    if type(value) == "string" and util.trim(value) ~= "" then
      return util.trim(value)
    end
  end

  if host.fs and type(host.fs.readFile) == "function" then
    local ok, contents = pcall(host.fs.readFile, "/etc/hostname", { maxBytes = 256 })
    if ok and type(contents) == "string" and util.trim(contents) ~= "" then
      return util.trim(contents)
    end
  end

  return "localhost"
end

local function elapsed_ms(started)
  local value = (os.clock() - started) * 1000
  if value < 0 then
    value = 0
  end
  return math.floor(value + 0.5)
end

-- ---------------------------------------------------------------------------
-- Socket 选择
-- ---------------------------------------------------------------------------

local function default_socket(kind, settings, uid)
  if kind == "docker" then
    if settings.connectionMode == "rootless" and uid ~= "" and uid ~= "0" then
      return "unix:///run/user/" .. uid .. "/docker.sock"
    end
    return "unix:///var/run/docker.sock"
  end

  if uid ~= "" and uid ~= "0" then
    return "unix:///run/user/" .. uid .. "/podman/podman.sock"
  end
  return "unix:///run/podman/podman.sock"
end

local function kind_from_id(engine_id)
  if type(engine_id) ~= "string" then
    return nil
  end
  if engine_id == "docker" then
    return "docker"
  end
  if engine_id:find("podman", 1, true) then
    return "podman"
  end
  if engine_id:find("docker", 1, true) then
    return "docker"
  end
  return nil
end

-- 自定义 Socket 只作用于当前活动 / 默认引擎，避免把 Docker Socket 传给 Podman。
local function custom_socket_owner(settings, persisted_id)
  local kind = kind_from_id(persisted_id)
  if kind then
    return kind
  end

  if type(settings.defaultEngine) == "string" and settings.defaultEngine ~= "auto" then
    kind = kind_from_id(settings.defaultEngine)
    if kind then
      return kind
    end
  end

  local socket = settings.socketPath
  if type(socket) ~= "string" or socket == "" then
    return nil
  end

  local lower = socket:lower()
  if lower:find("podman", 1, true) then
    return "podman"
  end
  if lower:find("docker", 1, true) then
    return "docker"
  end
  return "docker"
end

local function select_socket(kind, settings, uid, owner)
  local configured = settings.socketPath
  if type(configured) == "string" and configured ~= "" and owner == kind then
    return configured, configured
  end
  return default_socket(kind, settings, uid), nil
end

-- 只有显式配置的 Socket 或 rootless Docker 才覆盖 CLI 的默认连接方式，
-- 防止 Docker Desktop / 自定义 context 被 /var/run/docker.sock 打断。
local function probe_cli_socket(kind, settings, uid, custom_socket, reported_socket)
  if custom_socket ~= nil then
    return custom_socket
  end
  if kind == "docker" and settings.connectionMode == "rootless"
    and uid ~= "" and uid ~= "0" then
    return reported_socket
  end
  return nil
end

-- ---------------------------------------------------------------------------
-- 探测辅助
-- ---------------------------------------------------------------------------

local function probe_timeout(settings)
  local timeout = tonumber(settings.timeoutMs) or 15000
  if timeout < 1 then
    timeout = 1
  end
  if timeout > 8000 then
    timeout = 8000
  end
  return math.floor(timeout)
end

local function new_engine(def, cli_path, user)
  local os_name = to_text(user.os)
  local arch = to_text(user.arch)
  return {
    id = def.id,
    kind = def.kind,
    name = def.name,
    vendor = def.vendor,
    cliPath = cli_path,
    cli = cli_path or "",
    installed = cli_path ~= nil,
    status = "not_installed",
    online = false,
    reachable = false,
    version = "",
    apiVersion = "",
    cliVersion = "",
    composeVersion = "",
    socket = nil,
    endpoint = nil,
    rootless = false,
    mode = "rootful",
    os = os_name,
    arch = arch,
    platform = platform_of(os_name, arch),
    kernel = "",
    runtime = "",
    cgroup = "",
    storageDriver = "",
    cpuCores = 1,
    memTotalBytes = 0,
    containerCount = 0,
    containerRunning = 0,
    imageCount = 0,
    capabilities = common.copy_table(
      def.kind == "podman" and common.CAP_PODMAN or common.CAP_DOCKER
    ),
    message = "未检测到可执行文件",
  }
end

local function probe_version(kind, opts)
  -- 尽力而为：daemon 不可达时 docker version 仍可能以非零码退出，
  -- 但 stdout 里包含完整的 Client 版本信息，需要继续解析。
  local result = cli.exec(kind, { "version", "--format", "json" }, opts)
  if type(result) ~= "table" then
    return nil
  end
  return decode_json(result.stdout)
end

local function security_has_rootless(options)
  if type(options) ~= "table" then
    return false
  end
  for i = 1, #options do
    local option = options[i]
    if type(option) == "string" and option:lower():find("rootless", 1, true) then
      return true
    end
  end
  return false
end

local function compose_version_docker(client_info, opts)
  if type(client_info) == "table" and type(client_info.Plugins) == "table" then
    for i = 1, #client_info.Plugins do
      local plugin = client_info.Plugins[i]
      if type(plugin) == "table" and plugin.Name == "compose"
        and plugin.Version ~= nil and tostring(plugin.Version) ~= "" then
        return tostring(plugin.Version)
      end
    end
  end

  local result = cli.exec("docker", { "compose", "version", "--short" }, opts)
  if type(result) == "table" and (result.exitCode == nil or tonumber(result.exitCode) == 0) then
    local line = first_line(result.stdout)
    if line ~= "" then
      return line
    end
  end
  return ""
end

local function compose_version_podman(opts)
  local result = cli.exec("podman", { "compose", "version" }, opts)
  if type(result) ~= "table" or (result.exitCode ~= nil and tonumber(result.exitCode) ~= 0) then
    return ""
  end

  local output = to_text(result.stdout) .. "\n" .. to_text(result.stderr)
  local version = output:match("(%d+%.%d+%.?%d*)")
  if version then
    return version
  end

  local line = first_line(result.stdout)
  if line ~= "" then
    return line
  end
  return ""
end

local function populate_docker(engine, info, ver, opts)
  local server = type(ver) == "table" and type(ver.Server) == "table" and ver.Server or nil
  local client = type(ver) == "table" and type(ver.Client) == "table" and ver.Client or nil
  local client_info = type(info.ClientInfo) == "table" and info.ClientInfo or nil

  engine.version = first_non_empty(
    { info.ServerVersion, server and server.Version },
    ""
  )
  engine.apiVersion = first_non_empty(
    { server and server.ApiVersion, client_info and client_info.ApiVersion },
    ""
  )
  engine.cliVersion = first_non_empty(
    { client_info and client_info.Version, client and client.Version, engine.cliVersion },
    ""
  )
  engine.composeVersion = compose_version_docker(client_info, opts)

  local socket = engine.socket
  local rootless = security_has_rootless(info.SecurityOptions)
    or (type(socket) == "string" and socket:find("/run/user/", 1, true) ~= nil)
  engine.rootless = rootless
  engine.mode = rootless and "rootless" or "rootful"

  engine.os = to_text(info.OSType, engine.os)
  engine.arch = to_text(info.Architecture, engine.arch)
  engine.platform = platform_of(engine.os, engine.arch)
  engine.kernel = to_text(info.KernelVersion, "")
  engine.runtime = first_non_empty({ info.DefaultRuntime }, "runc")
  engine.cgroup = to_text(info.CgroupDriver, "")
  engine.storageDriver = to_text(info.Driver, "")
  engine.cpuCores = tonumber(info.NCPU) or 1
  engine.memTotalBytes = tonumber(info.MemTotal) or 0
  engine.containerCount = tonumber(info.Containers) or 0
  engine.containerRunning = tonumber(info.ContainersRunning) or 0
  engine.imageCount = tonumber(info.Images) or 0
end

local function populate_podman(engine, info, ver, opts)
  local host_info = type(info.host) == "table" and info.host or {}
  local store_info = type(info.store) == "table" and info.store or {}
  local version_info = type(info.version) == "table" and info.version or {}
  local server = type(ver) == "table" and type(ver.Server) == "table" and ver.Server or nil
  local client = type(ver) == "table" and type(ver.Client) == "table" and ver.Client or nil
  local security = type(host_info.security) == "table" and host_info.security or {}
  local oci_runtime = type(host_info.ociRuntime) == "table" and host_info.ociRuntime or {}
  local container_store = type(store_info.containerStore) == "table" and store_info.containerStore or {}
  local image_store = type(store_info.imageStore) == "table" and store_info.imageStore or {}

  engine.version = first_non_empty(
    { version_info.Version, server and server.Version },
    ""
  )
  engine.apiVersion = first_non_empty(
    { version_info.APIVersion, server and server.ApiVersion },
    ""
  )
  engine.cliVersion = first_non_empty(
    { client and client.Version, engine.cliVersion, version_info.Version },
    ""
  )
  engine.composeVersion = compose_version_podman(opts)

  local rootless = security.rootless == true
  engine.rootless = rootless
  engine.mode = rootless and "rootless" or "rootful"

  engine.os = to_text(host_info.os, engine.os)
  engine.arch = to_text(host_info.arch, engine.arch)
  engine.platform = platform_of(engine.os, engine.arch)
  engine.kernel = to_text(host_info.kernel, "")
  engine.runtime = to_text(oci_runtime.name, "")
  engine.cgroup = to_text(host_info.cgroupManager, "")
  engine.storageDriver = to_text(store_info.graphDriverName, "")
  engine.cpuCores = tonumber(host_info.cpus) or 1
  engine.memTotalBytes = tonumber(host_info.memTotal) or 0
  engine.containerCount = tonumber(container_store.number) or 0
  engine.containerRunning = tonumber(container_store.running) or 0
  engine.imageCount = tonumber(image_store.number) or 0
end

local STATUS_BY_ERROR = {
  PERMISSION_DENIED = "permission_denied",
  ENGINE_STOPPED = "stopped",
  ENGINE_NOT_INSTALLED = "not_installed",
}

local function status_from_error(err)
  if type(err) ~= "table" then
    return "error"
  end
  return STATUS_BY_ERROR[tostring(err.code or "")] or "error"
end

local function is_non_empty(value)
  return value ~= nil and util.trim(tostring(value)) ~= ""
end

local function info_has_version(kind, info)
  if type(info) ~= "table" then
    return false
  end
  if kind == "podman" then
    return type(info.version) == "table" and is_non_empty(info.version.Version)
  end
  return is_non_empty(info.ServerVersion)
    and type(info.ClientInfo) == "table"
    and is_non_empty(info.ClientInfo.Version)
end

local function fetch_version_info(engine, kind, opts)
  -- version 探测是尽力而为：即使 info 失败或缺少版本字段，也能拿到客户端版本。
  local version_info = probe_version(kind, opts)
  if version_info then
    local client = type(version_info.Client) == "table" and version_info.Client or nil
    engine.cliVersion = first_non_empty(
      { client and client.Version, version_info.Version, engine.cliVersion },
      ""
    )
  end
  return version_info
end

local function probe_engine(def, cli_path, settings, user, uid, owner, sudo_available)
  local engine = new_engine(def, cli_path, user)
  if cli_path == nil then
    return engine
  end

  local reported_socket, custom_socket = select_socket(def.kind, settings, uid, owner)
  engine.socket = reported_socket
  engine.endpoint = reported_socket
  engine.rootless = type(reported_socket) == "string"
    and reported_socket:find("/run/user/", 1, true) ~= nil
  engine.mode = engine.rootless and "rootless" or "rootful"

  local timeout = probe_timeout(settings)
  local opts = {
    bin = cli_path,
    timeoutMs = timeout,
  }

  local cli_socket = probe_cli_socket(def.kind, settings, uid, custom_socket, reported_socket)
  if cli_socket ~= nil then
    opts.socket = cli_socket
  end
  if def.kind == "docker" and settings.useSudo == true and sudo_available then
    opts.useSudo = true
  end

  local info_result, info_err, info_command = cli.exec(
    def.kind,
    { "info", "--format", "json" },
    opts
  )

  if not info_result or info_err then
    fetch_version_info(engine, def.kind, opts)
    local err = info_err or errors.new("NETWORK_ERROR", "命令未返回结果", {
      command = info_command,
    })
    engine.status = status_from_error(err)
    engine.online = false
    engine.reachable = false
    engine.message = err.message or "引擎连接失败"
    engine.details = err.details
    engine.command = err.command or info_command
    return engine
  end

  local info = decode_json(info_result.stdout)
  if info == nil then
    fetch_version_info(engine, def.kind, opts)
    engine.status = "error"
    engine.online = false
    engine.reachable = false
    engine.message = "无法解析引擎信息"
    engine.details = first_line(info_result.stdout)
    if engine.details == "" then
      engine.details = first_line(info_result.stderr)
    end
    engine.command = info_command
    return engine
  end

  local version_info = nil
  if not info_has_version(def.kind, info) then
    version_info = fetch_version_info(engine, def.kind, opts)
  end

  engine.status = "online"
  engine.online = true
  engine.reachable = true
  engine.message = ""

  if def.kind == "podman" then
    populate_podman(engine, info, version_info, opts)
  else
    populate_docker(engine, info, version_info, opts)
  end

  return engine
end

-- ---------------------------------------------------------------------------
-- 活动引擎
-- ---------------------------------------------------------------------------

local function resolve_active_id(engines, settings, persisted_id)
  local by_id = {}
  local any_online = false
  for i = 1, #engines do
    local engine = engines[i]
    by_id[engine.id] = engine
    if engine.status == "online" then
      any_online = true
    end
  end

  if type(persisted_id) == "string" and persisted_id ~= "" and by_id[persisted_id] then
    if by_id[persisted_id].status == "online" or not any_online then
      return persisted_id
    end
  end

  local default_engine = settings.defaultEngine
  if type(default_engine) == "string" and default_engine ~= "" and default_engine ~= "auto"
    and by_id[default_engine] then
    return default_engine
  end

  for i = 1, #engines do
    if engines[i].status == "online" then
      return engines[i].id
    end
  end

  for i = 1, #engines do
    if engines[i].installed then
      return engines[i].id
    end
  end

  return engines[1] and engines[1].id or "docker"
end

local function build_result(engine)
  local message = engine.message or ""
  if engine.status == "online" and message == "" then
    local name = util.trim(engine.name .. " " .. engine.version)
    message = name .. " 已就绪"
  end

  return {
    engineId = engine.id,
    name = engine.name,
    kind = engine.kind,
    installed = engine.installed,
    reachable = engine.reachable,
    status = engine.status,
    version = engine.version,
    socket = engine.socket,
    cli = engine.cliPath or "",
    message = message,
    details = engine.details,
    command = engine.command,
  }
end

local function apply_active(engines)
  for i = 1, #engines do
    engines[i].active = engines[i].id == active_id
  end
end

function M.detect(force)
  if cached and not force then
    return cached
  end

  local settings = store.get_settings() or {}
  local persisted_id = store.get_active_engine_id()
  local user = user_info()
  local uid = uid_string(user)
  local owner = custom_socket_owner(settings, persisted_id)
  local sudo_path = host.process.lookPath("sudo")
  local sudo_available = sudo_path ~= nil

  local engines = {}
  local results = {}
  for i = 1, #ENGINE_DEFS do
    local def = ENGINE_DEFS[i]
    local cli_path = host.process.lookPath(def.binary)
    local engine = probe_engine(def, cli_path, settings, user, uid, owner, sudo_available)
    engines[#engines + 1] = engine
    results[#results + 1] = build_result(engine)
  end

  active_id = resolve_active_id(engines, settings, persisted_id)
  apply_active(engines)

  local recommended = nil
  for i = 1, #engines do
    if engines[i].status == "online" then
      recommended = engines[i].id
      break
    end
  end

  local platform = platform_of(user.os, user.arch)

  cached = {
    checkedAt = util.iso_now(),
    platform = platform,
    host = host_name(),
    results = util.array(results),
    engines = util.array(engines),
    recommended = recommended,
  }
  return cached
end

function M.list_engines(force)
  local detection = M.detect(force)
  local engines = detection.engines
  apply_active(engines)
  return engines
end

function M.get_active_engine(force)
  local engines = M.list_engines(force)
  for i = 1, #engines do
    if engines[i].id == active_id then
      return engines[i]
    end
  end
  return nil
end

function M.get_engine(engineId)
  local engines = M.list_engines(false)
  for i = 1, #engines do
    if engines[i].id == engineId then
      return engines[i]
    end
  end
  return nil
end

local function available_ids(engines)
  local ids = {}
  for i = 1, #engines do
    ids[#ids + 1] = tostring(engines[i].id)
  end
  return table.concat(ids, " / ")
end

function M.switch_engine(engineId)
  local engines = M.list_engines(false)
  local target = nil
  for i = 1, #engines do
    if engines[i].id == engineId then
      target = engines[i]
      break
    end
  end

  if target == nil then
    return nil, errors.new("NOT_FOUND", "未找到容器引擎：" .. tostring(engineId), {
      details = "可用引擎：" .. available_ids(engines),
    })
  end

  if target.status ~= "online" then
    return nil, errors.engine_failure(target)
  end

  local ok, err = store.set_active_engine_id(engineId)
  if not ok then
    return nil, err
  end

  active_id = engineId
  apply_active(engines)

  if host.app and type(host.app.emit) == "function" then
    host.app.emit("state:changed", {
      reason = "engine_switched",
      engineId = engineId,
    })
  end

  return target, nil
end

function M.get_driver(engine)
  if engine == nil then
    engine = M.get_active_engine()
  end

  if engine_kind(engine) == "podman" then
    return require("engines.podman")
  end
  return require("engines.docker")
end

function M.cli_opts(engine, extra)
  local settings = store.get_settings() or {}
  local user = user_info()
  local uid = uid_string(user)
  local kind = engine_kind(engine)

  local timeout = tonumber(settings.timeoutMs) or 15000
  if timeout < 1 then
    timeout = 1
  end

  local opts = {
    bin = type(engine) == "table" and engine.cliPath or nil,
    useSudo = type(engine) == "table"
      and kind == "docker"
      and settings.useSudo == true
      or false,
    timeoutMs = math.floor(timeout),
  }

  local socket = nil
  if type(settings.socketPath) == "string" and settings.socketPath ~= "" then
    socket = settings.socketPath
  elseif type(engine) == "table" and kind == "docker"
    and settings.connectionMode == "rootless"
    and uid ~= "" and uid ~= "0" then
    socket = "unix:///run/user/" .. uid .. "/docker.sock"
  end
  if socket ~= nil then
    opts.socket = socket
  end

  if type(extra) == "table" then
    for key, value in pairs(extra) do
      if value ~= nil then
        opts[key] = value
      end
    end
  end

  return opts
end

function M.require_online()
  local engine = M.get_active_engine()
  if engine == nil then
    return nil, nil, nil, errors.new("ENGINE_NOT_INSTALLED", "未检测到可用的容器引擎")
  end
  if engine.status ~= "online" then
    return nil, nil, nil, errors.engine_failure(engine)
  end

  local driver = M.get_driver(engine)
  local opts = M.cli_opts(engine)
  return engine, driver, opts, nil
end

-- ---------------------------------------------------------------------------
-- 连接 / sudo 测试
-- ---------------------------------------------------------------------------

local function failure_result(code, message, details, command, latency_ms)
  return {
    ok = false,
    latencyMs = latency_ms or 0,
    version = "",
    message = message,
    code = code,
    details = details,
    command = command,
  }
end

local function parse_version_text(result)
  if type(result) ~= "table" then
    return ""
  end

  local decoded = decode_json(result.stdout)
  if decoded then
    local server = type(decoded.Server) == "table" and decoded.Server or nil
    local client = type(decoded.Client) == "table" and decoded.Client or nil
    local version = first_non_empty({
      server and server.Version,
      client and client.Version,
      decoded.Version,
      decoded.version,
    }, "")
    if version ~= "" then
      return version
    end
  end

  local line = first_line(result.stdout)
  if line:sub(1, 1) == "{" then
    return ""
  end
  return line
end

function M.test_connection(config)
  if type(config) ~= "table" then
    config = {}
  end

  local target_id = config.engineId
  if target_id == nil then
    target_id = config.engine
  end

  local engine = nil
  if target_id ~= nil and target_id ~= "" then
    engine = M.get_engine(target_id)
    if engine == nil then
      return failure_result("NOT_FOUND", "未找到容器引擎：" .. tostring(target_id))
    end
  else
    engine = M.get_active_engine()
    if engine == nil then
      return failure_result("ENGINE_NOT_INSTALLED", "未检测到可用的容器引擎")
    end
  end

  local kind = engine_kind(engine)
  if engine.installed == false and engine.cliPath == nil then
    local err = errors.engine_not_installed(kind)
    return failure_result(err.code, err.message, err.details, err.command)
  end

  local extra = {}
  local has_config_socket = false
  if type(config.socket) == "string" then
    has_config_socket = true
    if config.socket ~= "" then
      extra.socket = config.socket
    end
  end
  if config.useSudo ~= nil then
    extra.useSudo = util.parse_bool(config.useSudo)
  end
  local timeout = tonumber(config.timeoutMs)
  if timeout ~= nil and timeout > 0 then
    extra.timeoutMs = math.floor(timeout)
  end

  local opts = M.cli_opts(engine, extra)
  -- 显式留空（或测试草稿的 mode）时，不沿用已保存的自定义 Socket。
  if has_config_socket and config.socket == "" then
    opts.socket = nil
  end
  if type(config.mode) == "string"
    and ((not has_config_socket) or config.socket == "")
    and config.mode:lower() == "rootless"
    and kind == "docker" then
    local uid = uid_string(user_info())
    if uid ~= "" and uid ~= "0" then
      opts.socket = "unix:///run/user/" .. uid .. "/docker.sock"
    end
  end

  local started = os.clock()
  local result, err, command = cli.exec(
    kind,
    { "version", "--format", "json" },
    opts
  )
  local latency = elapsed_ms(started)

  if not result or err then
    err = err or errors.new("NETWORK_ERROR", "命令未返回结果", { command = command })
    return failure_result(
      err.code,
      err.message,
      err.details,
      err.command or command,
      latency
    )
  end

  local version = parse_version_text(result)
  local socket = opts.socket or engine.socket or ""
  local message = (engine.name or "容器引擎") .. " 连接正常"
  if socket ~= "" then
    message = message .. "：" .. socket
  end

  return {
    ok = true,
    latencyMs = latency,
    version = version,
    message = message,
  }
end

function M.test_sudo()
  local sudo_path = host.process.lookPath("sudo")
  if sudo_path == nil then
    return failure_result("NOT_FOUND", "未检测到 sudo 命令")
  end

  local docker_path = host.process.lookPath("docker")
  if docker_path == nil then
    local err = errors.engine_not_installed("docker")
    return failure_result(err.code, err.message, err.details, err.command)
  end

  local started = os.clock()
  local result, err, command = cli.exec("docker", { "version", "--format", "json" }, {
    bin = docker_path,
    useSudo = true,
    timeoutMs = 5000,
  })
  local latency = elapsed_ms(started)

  if not result or err then
    err = err or errors.new("NETWORK_ERROR", "命令未返回结果", { command = command })
    return failure_result(
      err.code,
      err.message,
      err.details,
      err.command or command,
      latency
    )
  end

  local version = parse_version_text(result)
  local message = "sudo 免密执行正常"
  if version ~= "" then
    message = message .. " · Docker " .. version
  end

  return {
    ok = true,
    latencyMs = latency,
    version = version,
    message = message,
  }
end

return M
