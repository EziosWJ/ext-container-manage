-- lua/services/compose.lua
-- Compose 项目服务：发现、详情、创建、导入、保存、校验与流式操作。
-- 目标运行时：Extension-Host v0.3.x（GopherLua，Lua 5.1 语法）。
--
-- 重要：本模块绝不对 driver.* / cli.exec / host.process.exec 使用 pcall /
-- xpcall，否则会破坏宿主协程的挂起能力；host.fs / store / streams 均直接调用。

local util = require("lib.util")
local errors = require("lib.errors")
local store = require("lib.store")
local streams = require("lib.streams")
local metrics = require("lib.metrics")
local cli = require("lib.cli")
local detect = require("engines.detect")
local common = require("engines.common")

local M = {}

-- ---------------------------------------------------------------------------
-- 常量
-- ---------------------------------------------------------------------------

local NAME_RE = "^[a-z0-9][a-z0-9_-]*$"
local MAX_NAME_LENGTH = 64
local MAX_CONFIG_BYTES = 1024 * 1024
local MAX_STDERR_LINES = 30
local MAX_STDERR_BYTES = 8 * 1024
local ACTION_TIMEOUT_MS = 600000

-- 目录内的 compose 文件发现顺序。
local COMPOSE_FILENAMES = {
  "compose.yaml",
  "compose.yml",
  "docker-compose.yaml",
  "docker-compose.yml",
}

local COMPOSE_ACTIONS = {
  up = true,
  down = true,
  restart = true,
  pull = true,
  recreate = true,
  remove = true,
}

local function join_lines(lines)
  return table.concat(lines, "\n")
end

-- 内置模板：均为可直接执行的完整 compose.yaml + .env。
local TEMPLATES = {
  blank = {
    env = "TZ=Asia/Shanghai\n",
    yaml = join_lines({
      "services:",
      "  app:",
      "    image: alpine:3.20",
      "    command: [\"sh\", \"-c\", \"while true; do sleep 30; done\"]",
      "    restart: unless-stopped",
      "",
    }),
  },
  nginx = {
    env = "TZ=Asia/Shanghai\n",
    yaml = join_lines({
      "services:",
      "  web:",
      "    image: nginx:1.27-alpine",
      "    ports:",
      "      - \"8080:80\"",
      "    environment:",
      "      TZ: ${TZ}",
      "    restart: unless-stopped",
      "",
    }),
  },
  postgres = {
    env = join_lines({
      "POSTGRES_DB=app",
      "POSTGRES_USER=app",
      "POSTGRES_PASSWORD=change-me",
      "",
    }),
    yaml = join_lines({
      "services:",
      "  db:",
      "    image: postgres:16-alpine",
      "    environment:",
      "      POSTGRES_DB: ${POSTGRES_DB}",
      "      POSTGRES_USER: ${POSTGRES_USER}",
      "      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}",
      "    volumes:",
      "      - pgdata:/var/lib/postgresql/data",
      "    ports:",
      "      - \"5432:5432\"",
      "    restart: unless-stopped",
      "  adminer:",
      "    image: adminer:4",
      "    depends_on:",
      "      - db",
      "    ports:",
      "      - \"8081:8080\"",
      "    restart: unless-stopped",
      "",
      "volumes:",
      "  pgdata:",
      "",
    }),
  },
  redis = {
    env = "REDIS_PASSWORD=change-me\n",
    yaml = join_lines({
      "services:",
      "  cache:",
      "    image: redis:7-alpine",
      "    command: [\"redis-server\", \"--appendonly\", \"yes\", \"--requirepass\", \"${REDIS_PASSWORD}\"]",
      "    ports:",
      "      - \"6379:6379\"",
      "    volumes:",
      "      - redis-data:/data",
      "    restart: unless-stopped",
      "",
      "volumes:",
      "  redis-data:",
      "",
    }),
  },
  ["edge-proxy"] = {
    env = "UPSTREAM=http://host.docker.internal:8080\n",
    yaml = join_lines({
      "services:",
      "  proxy:",
      "    image: caddy:2-alpine",
      "    command: [\"caddy\", \"reverse-proxy\", \"--from\", \":80\", \"--to\", \"${UPSTREAM}\"]",
      "    ports:",
      "      - \"80:80\"",
      "    extra_hosts:",
      "      - \"host.docker.internal:host-gateway\"",
      "    restart: unless-stopped",
      "",
    }),
  },
  ["dev-data"] = {
    env = join_lines({
      "POSTGRES_DB=app",
      "POSTGRES_USER=app",
      "POSTGRES_PASSWORD=change-me",
      "REDIS_PASSWORD=change-me",
      "",
    }),
    yaml = join_lines({
      "services:",
      "  postgres:",
      "    image: postgres:16-alpine",
      "    environment:",
      "      POSTGRES_DB: ${POSTGRES_DB}",
      "      POSTGRES_USER: ${POSTGRES_USER}",
      "      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}",
      "    ports:",
      "      - \"5432:5432\"",
      "    volumes:",
      "      - pgdata:/var/lib/postgresql/data",
      "    restart: unless-stopped",
      "  redis:",
      "    image: redis:7-alpine",
      "    command: [\"redis-server\", \"--appendonly\", \"yes\", \"--requirepass\", \"${REDIS_PASSWORD}\"]",
      "    ports:",
      "      - \"6379:6379\"",
      "    volumes:",
      "      - redis-data:/data",
      "    restart: unless-stopped",
      "",
      "volumes:",
      "  pgdata:",
      "  redis-data:",
      "",
    }),
  },
  ["home-lab"] = {
    env = "TZ=Asia/Shanghai\n",
    yaml = join_lines({
      "services:",
      "  whoami:",
      "    image: traefik/whoami:v1.10",
      "    ports:",
      "      - \"8080:80\"",
      "    environment:",
      "      TZ: ${TZ}",
      "    restart: unless-stopped",
      "  uptime-kuma:",
      "    image: louislam/uptime-kuma:1",
      "    ports:",
      "      - \"3001:3001\"",
      "    volumes:",
      "      - uptime-kuma:/app/data",
      "    restart: unless-stopped",
      "",
      "volumes:",
      "  uptime-kuma:",
      "",
    }),
  },
  ["podman-gitea"] = {
    env = "GITEA_ROOT_URL=http://localhost:3000\n",
    yaml = join_lines({
      "services:",
      "  gitea:",
      "    image: docker.io/gitea/gitea:1.22",
      "    environment:",
      "      GITEA__database__DB_TYPE: sqlite3",
      "      GITEA__server__ROOT_URL: ${GITEA_ROOT_URL}",
      "      GITEA__server__SSH_PORT: \"2222\"",
      "    ports:",
      "      - \"3000:3000\"",
      "      - \"2222:22\"",
      "    volumes:",
      "      - gitea-data:/data",
      "    restart: unless-stopped",
      "",
      "volumes:",
      "  gitea-data:",
      "",
    }),
  },
  ["podman-metrics"] = {
    env = "",
    yaml = join_lines({
      "services:",
      "  victoriametrics:",
      "    image: victoriametrics/victoria-metrics:v1.102.1",
      "    ports:",
      "      - \"8428:8428\"",
      "    volumes:",
      "      - vm-data:/victoria-metrics-data",
      "    restart: unless-stopped",
      "",
      "volumes:",
      "  vm-data:",
      "",
    }),
  },
}

-- ---------------------------------------------------------------------------
-- 通用校验 / 路径辅助
-- ---------------------------------------------------------------------------

local function validation_error(message)
  return errors.new("VALIDATION_ERROR", message)
end

-- 项目名称严格限制为 ^[a-z0-9][a-z0-9_-]*$ 且最长 64 字符。
-- 该规则天然排除 /、\、..、NUL、前导 . 与前导 -。
local function is_valid_project_name(name)
  if type(name) ~= "string" then
    return false
  end
  if name == "" or #name > MAX_NAME_LENGTH then
    return false
  end
  if name:find("/", 1, true) ~= nil then
    return false
  end
  if name:find("\\", 1, true) ~= nil then
    return false
  end
  if name:find("\0", 1, true) ~= nil then
    return false
  end
  if name:sub(1, 1) == "." or name:sub(1, 1) == "-" then
    return false
  end
  if name:find("..", 1, true) ~= nil then
    return false
  end
  return name:match(NAME_RE) ~= nil
end

local function validate_project_name(name)
  if type(name) ~= "string" or name == "" then
    return validation_error("缺少 Compose 项目名称")
  end
  if #name > MAX_NAME_LENGTH then
    return validation_error("Compose 项目名称过长（最多 64 个字符）")
  end
  if not is_valid_project_name(name) then
    return validation_error(
      "Compose 项目名称不合法：仅允许小写字母、数字、下划线与连字符，且不能以符号开头"
    )
  end
  return nil
end

-- 去掉末尾斜杠；空输入返回 ""（用于判断未配置工作目录）。
local function trim_dir(value)
  if type(value) ~= "string" then
    return ""
  end
  local dir = util.trim(value)
  if dir == "" then
    return ""
  end
  dir = dir:gsub("/+$", "")
  if dir == "" then
    return "/"
  end
  return dir
end

-- 项目内配置文件名必须是纯文件名：不含 /、\、NUL、..，且不能是隐藏文件。
local function is_safe_config_file(name)
  if type(name) ~= "string" or name == "" then
    return false
  end
  if name == "." or name == ".." then
    return false
  end
  if name:find("/", 1, true) ~= nil then
    return false
  end
  if name:find("\\", 1, true) ~= nil then
    return false
  end
  if name:find("..", 1, true) ~= nil then
    return false
  end
  if name:find("\0", 1, true) ~= nil then
    return false
  end
  if name:sub(1, 1) == "." then
    return false
  end
  return true
end

local function sanitize_config_file(name)
  if is_safe_config_file(name) then
    return name
  end
  return "compose.yaml"
end

local function is_file(path)
  if type(path) ~= "string" or path == "" then
    return false
  end
  local stat = host.fs.stat(path)
  return type(stat) == "table" and stat.isFile == true
end

local function read_text(path)
  if type(path) ~= "string" or path == "" then
    return nil
  end
  local text = host.fs.readFile(path, { maxBytes = MAX_CONFIG_BYTES })
  if type(text) ~= "string" then
    return nil
  end
  return text
end

local function read_project_env(working_dir)
  local env_path = working_dir .. "/.env"
  if not is_file(env_path) then
    return ""
  end
  local text = read_text(env_path)
  if text == nil then
    return ""
  end
  return text
end

-- 按固定优先级查找目录中的 compose 文件；preferred 为已登记的原始文件名。
local function find_compose_file(dir, preferred)
  if type(dir) ~= "string" or dir == "" then
    return nil
  end

  local base = dir
  if base:sub(-1) ~= "/" then
    base = base .. "/"
  end

  if is_safe_config_file(preferred) then
    if is_file(base .. preferred) then
      return preferred
    end
  end

  for i = 1, #COMPOSE_FILENAMES do
    local name = COMPOSE_FILENAMES[i]
    if name ~= preferred and is_file(base .. name) then
      return name
    end
  end

  return nil
end

-- ---------------------------------------------------------------------------
-- 在线引擎 / 设置
-- ---------------------------------------------------------------------------

local function online_with_settings()
  local engine, driver, cli_opts, err = detect.require_online()
  if err ~= nil or engine == nil or driver == nil then
    return nil, nil, nil, nil, err or errors.new("ENGINE_STOPPED", "容器引擎不可用")
  end

  local settings = store.get_settings() or {}
  cli_opts = type(cli_opts) == "table" and cli_opts or {}
  cli_opts.composeBinary = settings.composeBinary
  return engine, driver, cli_opts, settings, nil
end

-- ---------------------------------------------------------------------------
-- 容器分组 / 项目发现
-- ---------------------------------------------------------------------------

local function group_containers(containers)
  local exact = {}
  local lower = {}
  if type(containers) ~= "table" then
    return exact, lower
  end

  for i = 1, #containers do
    local container = containers[i]
    if type(container) == "table" then
      local project = container.composeProject
      if type(project) == "string" and project ~= "" then
        local list = exact[project]
        if list == nil then
          list = {}
          exact[project] = list
        end
        list[#list + 1] = container

        local lower_key = project:lower()
        local lower_list = lower[lower_key]
        if lower_list == nil then
          lower_list = {}
          lower[lower_key] = lower_list
        end
        lower_list[#lower_list + 1] = container
      end
    end
  end

  return exact, lower
end

local function containers_for_project(exact, lower, name)
  local list = exact[name]
  if type(list) ~= "table" then
    list = lower[name:lower()]
  end
  if type(list) ~= "table" then
    return {}
  end
  return list
end

local function config_mod_time(project)
  local path = project.workingDir .. "/" .. sanitize_config_file(project.configFile)
  local stat = host.fs.stat(path)
  if type(stat) == "table" and type(stat.modTime) == "string" and stat.modTime ~= "" then
    return stat.modTime
  end
  return nil
end

local function project_updated(project)
  local mod_time = config_mod_time(project)
  if mod_time ~= nil then
    return mod_time
  end
  if type(project.createdAt) == "string" and project.createdAt ~= "" then
    return project.createdAt
  end
  return util.iso_now()
end

-- 合并三个来源：受管目录 > 外部注册表 > 引擎 compose ls。
-- 返回按名称升序排列的项目记录，以及规范化后的受管根目录。
local function discover_projects(engine, driver, cli_opts, settings)
  settings = type(settings) == "table" and settings or {}
  local managed_root = trim_dir(settings.composeWorkingDir or "")
  local by_name = {}

  -- 1. 受管目录：<composeWorkingDir>/<name> 中存在 compose 文件。
  if managed_root ~= "" then
    local entries = host.fs.listDir(managed_root)
    if type(entries) == "table" then
      for i = 1, #entries do
        local entry = entries[i]
        if type(entry) == "table"
          and entry.isDir == true
          and type(entry.name) == "string"
          and entry.name:sub(1, 1) ~= "."
          and is_valid_project_name(entry.name) then
          local dir = managed_root .. "/" .. entry.name
          local config_file = find_compose_file(dir)
          if config_file ~= nil then
            by_name[entry.name] = {
              name = entry.name,
              workingDir = dir,
              configFile = config_file,
              envFile = ".env",
              managed = true,
              source = "managed",
            }
          end
        end
      end
    end
  end

  -- 2. 外部项目注册表：不允许覆盖已发现的受管项目。
  local engine_id = type(engine) == "table" and engine.id or ""
  local external = store.list_external_compose(engine_id)
  if type(external) == "table" then
    for i = 1, #external do
      local entry = external[i]
      if type(entry) == "table"
        and is_valid_project_name(entry.name)
        and by_name[entry.name] == nil
        and type(entry.workingDir) == "string" then
        local dir = trim_dir(entry.workingDir)
        if dir ~= "" then
          local config_file = find_compose_file(dir, entry.configFile)
            or sanitize_config_file(entry.configFile)
          by_name[entry.name] = {
            name = entry.name,
            workingDir = dir,
            configFile = config_file,
            envFile = ".env",
            managed = false,
            source = "external",
            createdAt = entry.createdAt,
          }
        end
      end
    end
  end

  -- 3. 引擎 compose ls：仅在允许发现外部项目时执行。
  if settings.discoverExternal ~= false and type(driver) == "table" then
    local rows = driver.list_compose_projects(cli_opts)
    if type(rows) == "table" then
      for i = 1, #rows do
        local row = rows[i]
        if type(row) == "table" then
          local name = util.trim(row.name or "")
          local dir = type(row.workingDir) == "string" and trim_dir(row.workingDir) or ""
          if name ~= "" and dir ~= "" then
            local existing = by_name[name]
            if existing ~= nil then
              existing.ls_info = row
            elseif is_valid_project_name(name) then
              local managed = false
              if managed_root ~= "" and managed_root ~= "/"
                and dir:sub(1, #managed_root + 1) == managed_root .. "/" then
                managed = true
              end
              local config_file = find_compose_file(dir, row.configFile)
                or sanitize_config_file(row.configFile)
              by_name[name] = {
                name = name,
                workingDir = dir,
                configFile = config_file,
                envFile = ".env",
                managed = managed,
                source = managed and "managed" or "external",
                ls_info = row,
              }
            end
          end
        end
      end
    end
  end

  local projects = {}
  for _, project in pairs(by_name) do
    projects[#projects + 1] = project
  end
  table.sort(projects, function(a, b)
    return a.name < b.name
  end)

  return projects, managed_root
end

-- 先查发现结果，再兜底查受管目录和外部注册表（例如 discoverExternal=false）。
local function locate_project(name, engine, driver, cli_opts, settings)
  local projects, managed_root = discover_projects(engine, driver, cli_opts, settings)
  for i = 1, #projects do
    if projects[i].name == name then
      return projects[i], managed_root
    end
  end

  if managed_root ~= "" then
    local dir = managed_root .. "/" .. name
    local config_file = find_compose_file(dir)
    if config_file ~= nil then
      return {
        name = name,
        workingDir = dir,
        configFile = config_file,
        envFile = ".env",
        managed = true,
        source = "managed",
      }, managed_root
    end
  end

  local entry = store.get_external_compose(name)
  if type(entry) == "table" and type(entry.workingDir) == "string" then
    local dir = trim_dir(entry.workingDir)
    if dir ~= "" then
      return {
        name = name,
        workingDir = dir,
        configFile = find_compose_file(dir, entry.configFile)
          or sanitize_config_file(entry.configFile),
        envFile = ".env",
        managed = false,
        source = "external",
        createdAt = entry.createdAt,
      }, managed_root
    end
  end

  return nil, managed_root
end

local function project_exists(name, managed_root)
  if managed_root ~= "" and find_compose_file(managed_root .. "/" .. name) ~= nil then
    return true
  end
  return store.get_external_compose(name) ~= nil
end

-- ---------------------------------------------------------------------------
-- 详情：静态声明 + 实时容器合并
-- ---------------------------------------------------------------------------

local function static_compose(project)
  local config_file = sanitize_config_file(project.configFile)
  local yaml = read_text(project.workingDir .. "/" .. config_file)
  if yaml == nil then
    yaml = ""
  end
  return common.parse_compose_yaml_static(yaml, read_project_env(project.workingDir))
end

local function derive_status(running_services, total_services)
  if total_services > 0 and running_services >= total_services then
    return "running"
  end
  if running_services > 0 then
    return "partial"
  end
  return "stopped"
end

-- 容器端口对象统一转成 compose 风格的 "8080:80/tcp" 文本。
local function format_live_port(port)
  if type(port) == "string" then
    return util.trim(port)
  end
  if type(port) ~= "table" then
    return ""
  end

  local private_value = port.privatePort
  if private_value == nil then private_value = port.containerPort end
  if private_value == nil then private_value = port.target end
  local private_port = tonumber(private_value)
  if private_port == nil then
    return util.port_to_text(port)
  end
  private_port = math.floor(private_port)

  local proto = util.trim(tostring(port.type or port.protocol or "tcp")):lower()
  if proto == "" then
    proto = "tcp"
  end

  local public_value = port.publicPort
  if public_value == nil then public_value = port.hostPort end
  if public_value == nil then public_value = port.published end
  local public_port = tonumber(public_value)
  if public_port == nil or public_port <= 0 then
    return tostring(private_port) .. "/" .. proto
  end
  public_port = math.floor(public_port)

  local ip = util.trim(tostring(port.ip or port.hostIp or ""))
  if ip ~= "" and ip ~= "0.0.0.0" and ip ~= "::" and ip ~= "[::]" then
    return ip .. ":" .. tostring(public_port) .. ":"
      .. tostring(private_port) .. "/" .. proto
  end
  return tostring(public_port) .. ":" .. tostring(private_port) .. "/" .. proto
end

local function live_ports(ports)
  local out = {}
  if type(ports) ~= "table" then
    return out
  end
  for i = 1, #ports do
    local text = format_live_port(ports[i])
    if text ~= "" then
      out[#out + 1] = text
    end
  end
  return out
end

local function container_key(container)
  if type(container.id) == "string" and container.id ~= "" then
    return "id:" .. container.id
  end
  if type(container.name) == "string" and container.name ~= "" then
    return "name:" .. container.name
  end
  return nil
end

local function pick_container(list)
  if type(list) ~= "table" then
    return nil
  end
  local fallback = nil
  for i = 1, #list do
    local container = list[i]
    if type(container) == "table" then
      if container.state == "running" then
        return container
      end
      if fallback == nil then
        fallback = container
      end
    end
  end
  return fallback
end

-- 容器名为 <project>-<service>-<n> 或 <project>_<service>_<n>。
local function name_matches_service(container_name, project_name, service_name)
  if container_name == service_name then
    return true
  end

  local prefixes = {
    project_name .. "-" .. service_name,
    project_name .. "_" .. service_name,
  }
  for i = 1, #prefixes do
    local prefix = prefixes[i]
    local length = #prefix
    if container_name:sub(1, length) == prefix then
      local tail = container_name:sub(length + 1)
      if tail == "" or tail:match("^[%-_]%d+$") ~= nil then
        return true
      end
    end
  end
  return false
end

local function overlay_container(service, container)
  local state = common.normalize_state(container.state)
  if state ~= "" then
    service.state = state
  end

  if type(container.status) == "string" and container.status ~= "" then
    service.status = container.status
  else
    service.status = util.status_label(service.state)
  end

  if type(container.id) == "string" and container.id ~= "" then
    service.containerId = container.id
  end

  if type(container.image) == "string" and container.image ~= "" then
    service.image = container.image
  end

  if type(container.ports) == "table" and #container.ports > 0 then
    service.ports = util.array(live_ports(container.ports))
  end
end

local function build_services(project, static_res, project_containers)
  local services = {}
  local used = {}

  local by_service = {}
  for i = 1, #project_containers do
    local container = project_containers[i]
    if type(container) == "table" then
      local service_name = type(container.composeService) == "string"
        and util.trim(container.composeService) or ""
      if service_name ~= "" then
        local list = by_service[service_name]
        if list == nil then
          list = {}
          by_service[service_name] = list
        end
        list[#list + 1] = container
      end
    end
  end

  local declared = type(static_res.services) == "table" and static_res.services or {}
  for i = 1, #declared do
    local name = declared[i]
    local declared_ports = {}
    if type(static_res.servicePorts) == "table"
      and type(static_res.servicePorts[name]) == "table" then
      declared_ports = static_res.servicePorts[name]
    end
    local declared_image = ""
    if type(static_res.serviceImages) == "table" then
      declared_image = static_res.serviceImages[name] or ""
    end

    local service = {
      name = name,
      image = declared_image,
      state = "stopped",
      status = "未创建",
      ports = util.array(declared_ports),
    }

    local container = pick_container(by_service[name])
    if container == nil then
      for j = 1, #project_containers do
        local candidate = project_containers[j]
        if type(candidate) == "table" then
          local candidate_service = type(candidate.composeService) == "string"
            and util.trim(candidate.composeService) or ""
          if candidate_service == "" then
            local candidate_name = type(candidate.name) == "string" and candidate.name or ""
            if candidate_name ~= ""
              and name_matches_service(candidate_name, project.name, name) then
              container = candidate
              break
            end
          end
        end
      end
    end

    if container ~= nil then
      overlay_container(service, container)
      local key = container_key(container)
      if key ~= nil then
        used[key] = true
      end
    end

    services[#services + 1] = service
  end

  -- 追加未在静态声明中出现的容器（包含 scale 出的额外副本）。
  for i = 1, #project_containers do
    local container = project_containers[i]
    if type(container) == "table" then
      local key = container_key(container)
      if key == nil or used[key] ~= true then
        local service_name = type(container.composeService) == "string"
          and util.trim(container.composeService) or ""
        if service_name == "" then
          service_name = type(container.name) == "string" and container.name or ""
        end
        if service_name == "" then
          service_name = "container-" .. tostring(i)
        end

        local state = common.normalize_state(container.state)
        if state == "" then
          state = "stopped"
        end

        local status = type(container.status) == "string" and container.status or ""
        if status == "" then
          status = util.status_label(state)
        end

        services[#services + 1] = {
          name = service_name,
          image = type(container.image) == "string" and container.image or "",
          state = state,
          status = status,
          containerId = type(container.id) == "string" and container.id ~= ""
            and container.id or nil,
          ports = util.array(live_ports(container.ports)),
        }
      end
    end
  end

  local running_services = 0
  for i = 1, #services do
    if services[i].state == "running" then
      running_services = running_services + 1
    end
  end

  return services, running_services
end

-- ---------------------------------------------------------------------------
-- 列表 / 概览计数
-- ---------------------------------------------------------------------------

function M.list()
  local engine, driver, cli_opts, settings, err = online_with_settings()
  if err ~= nil then
    return nil, err
  end

  local projects = discover_projects(engine, driver, cli_opts, settings)

  -- 只调用一次容器列表，避免为 N 个项目启动 N 个子进程。
  local containers, list_err = driver.list_containers(cli_opts)
  if list_err ~= nil then
    return nil, list_err
  end
  if type(containers) ~= "table" then
    containers = {}
  end

  local exact, lower = group_containers(containers)
  local items = {}

  for i = 1, #projects do
    local project = projects[i]
    local project_containers = containers_for_project(exact, lower, project.name)

    local running_services = 0
    for j = 1, #project_containers do
      if project_containers[j].state == "running" then
        running_services = running_services + 1
      end
    end

    -- 容器列表暂未覆盖时，退回 compose ls 的计数（例如刚启动或 ps 标签缺失）。
    local ls_info = project.ls_info
    if #project_containers == 0 and type(ls_info) == "table" then
      local ls_running = tonumber(ls_info.runningCount)
      if ls_running ~= nil and ls_running > running_services then
        running_services = math.floor(ls_running)
      end
    end

    local declared_count = 0
    local static_res = static_compose(project)
    if type(static_res.services) == "table" then
      declared_count = #static_res.services
    end

    local total_services = #project_containers
    if declared_count > total_services then
      total_services = declared_count
    end
    if type(ls_info) == "table" then
      local ls_total = tonumber(ls_info.totalCount)
      if ls_total ~= nil and ls_total > total_services then
        total_services = math.floor(ls_total)
      end
    end

    local status = derive_status(running_services, total_services)

    items[#items + 1] = {
      name = project.name,
      workingDir = project.workingDir,
      configFile = sanitize_config_file(project.configFile),
      envFile = ".env",
      source = project.source,
      managed = project.managed == true,
      status = status,
      statusLabel = util.status_label(status),
      runningServices = running_services,
      totalServices = total_services,
      updated = project_updated(project),
    }
  end

  return util.array(items), nil
end

-- 供 overview.lua 使用的快速计数：项目来自发现结果 + 容器标签，绝不读取 compose 文件。
function M.count_summary(engine, driver, cli_opts, settings, containers)
  local running_count = 0
  local total_count = 0

  local projects = {}
  if type(engine) == "table" and type(driver) == "table" and type(cli_opts) == "table" then
    projects = discover_projects(engine, driver, cli_opts, settings)
  end

  local container_groups = {}
  if type(containers) == "table" then
    for i = 1, #containers do
      local container = containers[i]
      if type(container) == "table" then
        local project = container.composeProject
        if type(project) == "string" and project ~= "" then
          local key = project:lower()
          local group = container_groups[key]
          if group == nil then
            group = { running = false }
            container_groups[key] = group
          end
          if container.state == "running" then
            group.running = true
          end
        end
      end
    end
  end

  local seen = {}
  for i = 1, #projects do
    local project = projects[i]
    local key = project.name:lower()
    seen[key] = true
    total_count = total_count + 1
    local group = container_groups[key]
    if group ~= nil and group.running then
      running_count = running_count + 1
    end
  end

  for key, group in pairs(container_groups) do
    if seen[key] ~= true then
      total_count = total_count + 1
      if group.running then
        running_count = running_count + 1
      end
    end
  end

  return running_count, total_count
end

-- ---------------------------------------------------------------------------
-- 详情
-- ---------------------------------------------------------------------------

function M.get(name)
  if not is_valid_project_name(name) then
    return nil, validation_error("Compose 项目名称不合法：" .. tostring(name))
  end

  local engine, driver, cli_opts, settings, err = online_with_settings()
  if err ~= nil then
    return nil, err
  end

  local project = locate_project(name, engine, driver, cli_opts, settings)
  if project == nil then
    return nil, errors.new("NOT_FOUND", "未找到 Compose 项目：" .. name)
  end

  local config_file = sanitize_config_file(project.configFile)
  local config_path = project.workingDir .. "/" .. config_file
  local yaml = read_text(config_path)
  local env = read_project_env(project.workingDir)

  local containers, list_err = driver.list_containers(cli_opts)
  if list_err ~= nil or type(containers) ~= "table" then
    containers = {}
  end

  local exact, lower = group_containers(containers)
  local project_containers = containers_for_project(exact, lower, project.name)

  if yaml == nil and #project_containers == 0 then
    return nil, errors.new("NOT_FOUND", "未找到 Compose 项目文件：" .. config_path)
  end
  if yaml == nil then
    yaml = ""
  end
  if env == nil then
    env = ""
  end

  local static_res = common.parse_compose_yaml_static(yaml, env)
  local services, running_services = build_services(project, static_res, project_containers)
  local total_services = #services
  local status = derive_status(running_services, total_services)

  return {
    name = project.name,
    workingDir = project.workingDir,
    configFile = config_file,
    envFile = ".env",
    source = project.source,
    managed = project.managed == true,
    status = status,
    statusLabel = util.status_label(status),
    runningServices = running_services,
    totalServices = total_services,
    updated = project_updated(project),
    yaml = yaml,
    env = env,
    services = util.array(services),
  }, nil
end

-- ---------------------------------------------------------------------------
-- 创建 / 导入 / 保存
-- ---------------------------------------------------------------------------

function M.create(payload)
  if type(payload) ~= "table" then
    payload = {}
  end

  local name = util.trim(payload.name or "")
  local name_err = validate_project_name(name)
  if name_err ~= nil then
    return nil, name_err
  end

  local engine, driver, cli_opts, settings, err = online_with_settings()
  if err ~= nil then
    return nil, err
  end

  local managed_root = trim_dir(settings.composeWorkingDir or "")
  if managed_root == "" or managed_root:sub(1, 1) ~= "/" then
    return nil, validation_error("未配置有效的 Compose 工作目录（必须是绝对路径）")
  end

  if project_exists(name, managed_root) then
    return nil, validation_error("Compose 项目已存在：" .. name)
  end

  local yaml = type(payload.yaml) == "string" and payload.yaml or ""
  local env = type(payload.env) == "string" and payload.env or ""

  if util.trim(yaml) == "" then
    local template_id = payload.template
    if type(template_id) ~= "string" or template_id == "" then
      template_id = settings.composeTemplate
    end
    if type(template_id) ~= "string" or template_id == "" then
      template_id = "blank"
    end

    local template = TEMPLATES[template_id] or TEMPLATES.blank
    yaml = template.yaml
    if env == "" then
      env = template.env or ""
    end
  end

  local dir = managed_root .. "/" .. name
  local mkdir_ok, mkdir_err = host.fs.mkdirAll(dir, "0755")
  if not mkdir_ok then
    return nil, errors.new("COMMAND_FAILED", "无法创建 Compose 项目目录", {
      details = tostring(mkdir_err),
    })
  end

  local written, write_err = host.fs.writeFile(dir .. "/compose.yaml", yaml, {
    mode = "0644",
    atomic = true,
  })
  if not written then
    return nil, errors.new("COMMAND_FAILED", "无法写入 compose.yaml", {
      details = tostring(write_err),
    })
  end

  if env ~= "" then
    local env_written, env_err = host.fs.writeFile(dir .. "/.env", env, {
      mode = "0600",
      atomic = true,
    })
    if not env_written then
      return nil, errors.new("COMMAND_FAILED", "无法写入 .env", {
        details = tostring(env_err),
      })
    end
  end

  host.app.emit("state:changed", {
    reason = "compose_created",
    engineId = engine.id,
    name = name,
  })

  return M.get(name)
end

function M.import_project(payload)
  if type(payload) ~= "table" then
    payload = {}
  end

  local name = util.trim(payload.name or "")
  local name_err = validate_project_name(name)
  if name_err ~= nil then
    return nil, name_err
  end

  local engine, driver, cli_opts, settings, err = online_with_settings()
  if err ~= nil then
    return nil, err
  end

  local mode = payload.mode
  if type(mode) ~= "string" or mode == "" then
    mode = "paste"
  end
  mode = mode:lower()

  local managed_root = trim_dir(settings.composeWorkingDir or "")

  if project_exists(name, managed_root) then
    return nil, validation_error("Compose 项目已存在：" .. name)
  end

  if mode == "path" then
    local path = util.trim(payload.path or "")
    if path == "" then
      return nil, validation_error("请填写宿主机目录绝对路径")
    end
    if path:sub(1, 1) ~= "/" then
      return nil, validation_error("宿主机目录必须是绝对路径")
    end
    if path:find("\0", 1, true) ~= nil then
      return nil, validation_error("宿主机目录包含非法字符")
    end
    for _, segment in ipairs(util.split(path, "/")) do
      if segment == ".." then
        return nil, validation_error("宿主机目录不允许包含 .. 上级目录")
      end
    end
    path = trim_dir(path)

    local stat = host.fs.stat(path)
    if type(stat) ~= "table" then
      return nil, errors.new("NOT_FOUND", "宿主机目录不存在：" .. path)
    end
    if stat.isDir ~= true then
      return nil, validation_error("指定路径不是目录：" .. path)
    end

    local config_file = find_compose_file(path)
    if config_file == nil then
      return nil, errors.new(
        "NOT_FOUND",
        "指定目录中未找到 compose.yaml / docker-compose.yml 文件"
      )
    end

    local entry, upsert_err = store.upsert_external_compose({
      name = name,
      workingDir = path,
      configFile = config_file,
      engineId = engine.id,
    })
    if upsert_err ~= nil then
      return nil, upsert_err
    end
    if entry == nil then
      return nil, errors.new("COMMAND_FAILED", "无法登记外部 Compose 项目")
    end

    host.app.emit("state:changed", {
      reason = "compose_imported",
      engineId = engine.id,
      name = name,
    })

    return M.get(name)
  end

  -- paste / file：写入受管目录。
  local yaml = type(payload.yaml) == "string" and payload.yaml or ""
  if util.trim(yaml) == "" then
    return nil, validation_error("请粘贴 compose.yaml 内容或选择 compose 文件")
  end
  local env = type(payload.env) == "string" and payload.env or ""

  if managed_root == "" or managed_root:sub(1, 1) ~= "/" then
    return nil, validation_error("未配置有效的 Compose 工作目录（必须是绝对路径）")
  end

  local dir = managed_root .. "/" .. name
  local mkdir_ok, mkdir_err = host.fs.mkdirAll(dir, "0755")
  if not mkdir_ok then
    return nil, errors.new("COMMAND_FAILED", "无法创建 Compose 项目目录", {
      details = tostring(mkdir_err),
    })
  end

  local written, write_err = host.fs.writeFile(dir .. "/compose.yaml", yaml, {
    mode = "0644",
    atomic = true,
  })
  if not written then
    return nil, errors.new("COMMAND_FAILED", "无法写入 compose.yaml", {
      details = tostring(write_err),
    })
  end

  if env ~= "" then
    local env_written, env_err = host.fs.writeFile(dir .. "/.env", env, {
      mode = "0600",
      atomic = true,
    })
    if not env_written then
      return nil, errors.new("COMMAND_FAILED", "无法写入 .env", {
        details = tostring(env_err),
      })
    end
  end

  host.app.emit("state:changed", {
    reason = "compose_imported",
    engineId = engine.id,
    name = name,
  })

  return M.get(name)
end

function M.save_files(name, payload)
  if not is_valid_project_name(name) then
    return nil, validation_error("Compose 项目名称不合法：" .. tostring(name))
  end
  if type(payload) ~= "table" then
    payload = {}
  end

  local engine, driver, cli_opts, settings, err = online_with_settings()
  if err ~= nil then
    return nil, err
  end

  local project = locate_project(name, engine, driver, cli_opts, settings)
  if project == nil then
    return nil, errors.new("NOT_FOUND", "未找到 Compose 项目：" .. name)
  end

  local yaml = payload.yaml
  if type(yaml) ~= "string" or util.trim(yaml) == "" then
    return nil, validation_error("compose.yaml 内容不能为空")
  end

  -- 保留既有文件名（例如 docker-compose.yml），但必须是安全的纯文件名。
  local config_file = sanitize_config_file(project.configFile)
  local config_path = project.workingDir .. "/" .. config_file

  local written, write_err = host.fs.writeFile(config_path, yaml, {
    mode = "0644",
    atomic = true,
  })
  if not written then
    return nil, errors.new("COMMAND_FAILED", "无法保存 " .. config_file, {
      details = tostring(write_err),
    })
  end

  if type(payload.env) == "string" then
    local env_path = project.workingDir .. "/.env"
    -- 非空内容直接写；空字符串仅在磁盘已有 .env 时覆盖，便于用户清空。
    if payload.env ~= "" or is_file(env_path) then
      local env_written, env_err = host.fs.writeFile(env_path, payload.env, {
        mode = "0600",
        atomic = true,
      })
      if not env_written then
        return nil, errors.new("COMMAND_FAILED", "无法保存 .env", {
          details = tostring(env_err),
        })
      end
    end
  end

  host.app.emit("state:changed", {
    reason = "compose_saved",
    engineId = engine.id,
    name = name,
  })

  return M.get(name)
end

-- ---------------------------------------------------------------------------
-- 校验
-- ---------------------------------------------------------------------------

local validate_seq = 0

local function next_validate_dir()
  validate_seq = validate_seq + 1
  local base = host.dataDir
  if type(base) ~= "string" or base == "" then
    base = "/tmp"
  end
  return base .. "/tmp/compose-validate-" .. tostring(validate_seq)
    .. "-" .. tostring(os.time())
end

local function validation_project_dir(name, engine, driver, cli_opts, settings)
  if not is_valid_project_name(name) then
    return nil
  end

  -- 与详情 / 操作使用同一套发现逻辑，覆盖受管、外部注册与 compose ls 项目。
  local project = locate_project(name, engine, driver, cli_opts, settings)
  if project ~= nil and type(project.workingDir) == "string" and project.workingDir ~= "" then
    local stat = host.fs.stat(project.workingDir)
    if type(stat) == "table" and stat.isDir == true then
      return project.workingDir
    end
  end

  return nil
end

local function extract_line_number(text)
  local value = text:match("yaml:%s*line%s*(%d+)")
  if value == nil then
    value = text:match("line%s*(%d+)%s*:")
  end
  if value == nil then
    value = text:match("line%s*(%d+)")
  end

  local number = tonumber(value)
  if number ~= nil and number > 0 then
    return math.floor(number)
  end
  return nil
end

local function clean_cli_error(text)
  local message = util.trim(text)
  -- 常见前缀："validating <path>: yaml: line 4: ..." / "yaml: line 4: ..."
  message = message:gsub("^validating%s+.-:%s*", "")
  message = message:gsub("^yaml:%s*line%s*%d+:%s*", "")
  message = message:gsub("^line%s*%d+:%s*", "")
  if message == "" then
    return util.trim(text)
  end
  return message
end

local function clean_warning_text(text)
  local message = text:match('msg="(.-)"%s*$')
  if message ~= nil and message ~= "" then
    return message
  end
  local plain = text:match("msg=(.+)$")
  if plain ~= nil and util.trim(plain) ~= "" then
    return util.trim(plain)
  end
  return text
end

local function warning_duplicates_static(message, static_warnings)
  local lower = message:lower()
  for i = 1, #static_warnings do
    local item = static_warnings[i]
    if type(item) == "table" and type(item.message) == "string"
      and item.message ~= "" then
      local static_lower = item.message:lower()
      if lower == static_lower or lower:find(static_lower, 1, true) ~= nil then
        return true
      end
    end
  end
  return false
end

local function collect_cli_warnings(stderr_text, static_warnings, warnings_list)
  if type(stderr_text) ~= "string" or stderr_text == "" then
    return
  end

  local seen = {}
  for i = 1, #warnings_list do
    local item = warnings_list[i]
    if type(item) == "table" and type(item.message) == "string" then
      seen[item.message] = true
    end
  end

  for _, raw_line in ipairs(util.split_lines(stderr_text)) do
    local text = util.trim(raw_line)
    if text ~= "" then
      local lower = text:lower()
      if lower:find("level=warning", 1, true) ~= nil
        or lower:find("warn[", 1, true) ~= nil then
        local message = clean_warning_text(text)
        -- 孤儿容器 / 未设置变量的提示没有可操作价值，且静态解析已覆盖变量告警。
        local harmless = lower:find("variable is not set", 1, true) ~= nil
          or lower:find("orphan", 1, true) ~= nil
        if not (harmless and #static_warnings > 0)
          and not warning_duplicates_static(message, static_warnings)
          and seen[message] ~= true then
          seen[message] = true
          warnings_list[#warnings_list + 1] = {
            line = extract_line_number(message),
            message = message,
          }
        end
      end
    end
  end
end

function M.validate(name, payload)
  if type(payload) ~= "table" then
    payload = {}
  end

  local project_name = type(name) == "string" and name or ""

  local engine, driver, cli_opts, settings, err = online_with_settings()
  if err ~= nil then
    return nil, err
  end

  local yaml = type(payload.yaml) == "string" and payload.yaml or ""
  local env = type(payload.env) == "string" and payload.env or ""

  local static_res = common.parse_compose_yaml_static(yaml, env)

  if util.trim(yaml) == "" then
    return {
      ok = false,
      checkedAt = util.iso_now(),
      errors = util.array({
        { line = 1, message = "compose.yaml 内容不能为空" },
      }),
      warnings = util.array(),
      services = util.array(),
      ports = util.array(),
      envRefs = util.array(),
    }, nil
  end

  -- 已存在的项目使用其工作目录，保证相对挂载路径可解析；否则用临时沙箱。
  local project_dir = validation_project_dir(
    project_name,
    engine,
    driver,
    cli_opts,
    settings
  )

  local tmp_dir = next_validate_dir()
  local mkdir_ok, mkdir_err = host.fs.mkdirAll(tmp_dir, "0700")
  if not mkdir_ok then
    return nil, errors.new("COMMAND_FAILED", "无法创建临时校验目录", {
      details = tostring(mkdir_err),
    })
  end

  local tmp_yaml = tmp_dir .. "/compose.yaml"
  local write_ok, write_err = host.fs.writeFile(tmp_yaml, yaml, {
    mode = "0600",
    atomic = true,
  })
  if not write_ok then
    host.fs.removeAll(tmp_dir)
    return nil, errors.new("COMMAND_FAILED", "无法写入临时 compose.yaml", {
      details = tostring(write_err),
    })
  end

  local tmp_env = nil
  if env ~= "" then
    tmp_env = tmp_dir .. "/.env"
    local env_ok, env_err = host.fs.writeFile(tmp_env, env, {
      mode = "0600",
      atomic = true,
    })
    if not env_ok then
      host.fs.removeAll(tmp_dir)
      return nil, errors.new("COMMAND_FAILED", "无法写入临时 .env", {
        details = tostring(env_err),
      })
    end
  end

  local cli_res, cli_err = driver.compose_validate(
    tmp_yaml,
    tmp_env,
    project_dir or tmp_dir,
    cli_opts
  )

  -- 无论校验结果如何，立即清理包含 .env 的临时目录。
  host.fs.removeAll(tmp_dir)

  local errors_list = {}
  local warnings_list = {}
  local seen_errors = {}

  local static_warnings = type(static_res.warnings) == "table" and static_res.warnings or {}
  local static_errors = type(static_res.errors) == "table" and static_res.errors or {}

  for i = 1, #static_warnings do
    local item = static_warnings[i]
    if type(item) == "table" then
      warnings_list[#warnings_list + 1] = {
        line = item.line,
        message = item.message or "",
      }
    end
  end

  -- 只复制静态分析中确定会失败的必填变量错误（:? 语法）；
  -- 结构性问题交给 compose config 的 stderr 判定，避免静态解析误报。
  for i = 1, #static_errors do
    local item = static_errors[i]
    if type(item) == "table" and type(item.message) == "string"
      and (item.message:find("为必填", 1, true) ~= nil
        or item.message:find(":? 语法", 1, true) ~= nil) then
      local message = item.message
      if seen_errors[message] ~= true then
        seen_errors[message] = true
        errors_list[#errors_list + 1] = {
          line = item.line,
          message = message,
        }
      end
    end
  end

  if cli_err ~= nil then
    local message = type(cli_err) == "table" and cli_err.message or tostring(cli_err)
    if type(message) ~= "string" or message == "" then
      message = "Compose 校验命令启动失败"
    end
    if seen_errors[message] ~= true then
      seen_errors[message] = true
      errors_list[#errors_list + 1] = { line = nil, message = message }
    end
  elseif cli_res ~= nil and cli_res.ok ~= true then
    local stderr_text = type(cli_res.stderr) == "string" and cli_res.stderr or ""
    local added = false

    for _, raw_line in ipairs(util.split_lines(stderr_text)) do
      local line_text = util.trim(raw_line)
      if line_text ~= "" then
        local message = clean_cli_error(line_text)
        if message ~= "" and seen_errors[message] ~= true then
          seen_errors[message] = true
          errors_list[#errors_list + 1] = {
            line = extract_line_number(line_text),
            message = message,
          }
          added = true
        end
      end
    end

    if not added and #errors_list == 0 then
      local code = tonumber(cli_res.exitCode) or 1
      errors_list[#errors_list + 1] = {
        line = nil,
        message = "compose config 校验失败（退出码 " .. tostring(code) .. "）",
      }
    end
  elseif cli_res ~= nil then
    collect_cli_warnings(cli_res.stderr, static_warnings, warnings_list)
  end

  local services = static_res.services
  local ports = static_res.ports
  if cli_res ~= nil and type(cli_res.parsed) == "table" then
    if type(cli_res.parsed.services) == "table" then
      services = cli_res.parsed.services
    end
    if type(cli_res.parsed.ports) == "table" then
      ports = cli_res.parsed.ports
    end
  end

  return {
    ok = (#errors_list == 0),
    checkedAt = util.iso_now(),
    errors = util.array(errors_list),
    warnings = util.array(warnings_list),
    services = util.array(services or {}),
    ports = util.array(ports or {}),
    envRefs = util.array(static_res.envRefs or {}),
  }, nil
end

-- ---------------------------------------------------------------------------
-- 流式操作
-- ---------------------------------------------------------------------------

-- 保留最后 30 行 stderr，返回 record(chunk) 与 summary()。
local function new_stderr_recorder()
  local lines = {}
  local buffer = ""

  local function push(line)
    lines[#lines + 1] = line
    while #lines > MAX_STDERR_LINES do
      table.remove(lines, 1)
    end
  end

  local function record(chunk)
    if type(chunk) ~= "string" or chunk == "" then
      return
    end
    buffer = buffer .. chunk
    if #buffer > MAX_STDERR_BYTES then
      buffer = buffer:sub(-MAX_STDERR_BYTES)
    end

    local parts = util.split_lines(buffer)
    local complete = #parts
    if complete > 0 and buffer:sub(-1) ~= "\n" then
      buffer = parts[complete]
      complete = complete - 1
    else
      buffer = ""
    end

    for i = 1, complete do
      local line = util.trim(parts[i])
      if line ~= "" then
        push(line)
      end
    end
  end

  local function summary()
    local tail = util.trim(buffer)
    if tail ~= "" then
      push(tail)
    end
    buffer = ""
    return table.concat(lines, "\n")
  end

  return record, summary
end

function M.start_action_stream(payload)
  if type(payload) ~= "table" then
    payload = {}
  end

  local name = util.trim(payload.name or "")
  local action = util.trim(payload.action or ""):lower()
  local remove_volumes = util.parse_bool(payload.removeVolumes)

  local name_err = validate_project_name(name)
  if name_err ~= nil then
    return nil, name_err
  end
  if not COMPOSE_ACTIONS[action] then
    return nil, validation_error("不支持的 Compose 操作：" .. tostring(payload.action))
  end

  local engine, driver, cli_opts, settings, err = online_with_settings()
  if err ~= nil then
    return nil, err
  end

  local project, managed_root = locate_project(name, engine, driver, cli_opts, settings)
  if project == nil then
    return nil, errors.new("NOT_FOUND", "未找到 Compose 项目：" .. name)
  end
  project.configFile = sanitize_config_file(project.configFile)

  local config_path = project.workingDir .. "/" .. project.configFile
  local env_path = nil
  if is_file(project.workingDir .. "/.env") then
    env_path = project.workingDir .. "/.env"
  end

  local spec, arg_err = driver.compose_action_args(
    action,
    project.name,
    config_path,
    env_path,
    project.workingDir,
    { removeVolumes = remove_volumes },
    cli_opts
  )
  if arg_err ~= nil or spec == nil then
    return nil, arg_err or errors.new("COMMAND_FAILED", "无法构建 Compose 操作命令")
  end

  local record_stderr, stderr_summary = new_stderr_recorder()

  -- 失败分类需要完整命令（含 socket / sudo 包装）。
  local program, final_args = cli.resolve_command(engine.kind, spec.args, {
    bin = spec.bin,
    socket = cli_opts.socket,
    useSudo = cli_opts.useSudo,
  })
  local cmd_str = cli.format_cmd(program, final_args)

  local function on_chunk(stream, chunk, emit)
    if stream == "stderr" then
      record_stderr(chunk)
    end
    emit({
      stream = stream,
      chunk = chunk,
    })
  end

  local function on_exit(res, emit)
    res = type(res) == "table" and res or {}

    if res.stopped == true then
      return {
        ok = false,
        error = errors.new("CANCELLED", "已取消 Compose 操作 " .. action),
      }
    end

    local timed_out = res.timedOut == true or res.timed_out == true
    local exit_code = res.exitCode
    if exit_code == nil then
      exit_code = res.exit_code
    end
    local numeric_exit = tonumber(exit_code)

    -- 退出码缺失同样视为失败：只有明确的 0 才允许执行删除 / 解绑等收尾动作。
    local failed = timed_out
      or res.error ~= nil
      or exit_code == nil
      or numeric_exit ~= 0

    if failed then
      local synthetic = {
        stdout = type(res.stdout) == "string" and res.stdout or "",
        stderr = stderr_summary(),
        exitCode = exit_code,
        timedOut = timed_out,
      }

      local classified = errors.classify_cli("compose", synthetic, res.error, cmd_str)
      if type(classified) ~= "table" then
        classified = errors.new("COMMAND_FAILED", "Compose 操作失败", {
          command = cmd_str,
        })
      end

      return {
        ok = false,
        error = classified,
        message = classified.message,
        code = classified.code,
        details = classified.details,
        command = classified.command,
      }
    end

    stderr_summary()

    if action == "remove" then
      -- 受管项目：仅当目录严格等于 <managedRoot>/<name> 时才允许删除。
      local managed_delete = project.managed == true
        and managed_root ~= ""
        and managed_root ~= "/"
        and project.workingDir == managed_root .. "/" .. project.name

      if managed_delete then
        local rm_ok, rm_err = host.fs.removeAll(project.workingDir)
        if rm_ok then
          emit({
            stream = "stdout",
            level = "info",
            chunk = "已删除受管项目目录：" .. project.workingDir .. "\n",
          })
        else
          emit({
            stream = "stderr",
            level = "warning",
            chunk = "容器已移除，但删除受管目录失败：" .. tostring(rm_err) .. "\n",
          })
        end
        store.delete_external_compose(project.name)
      else
        -- 外部项目：绝不删除宿主机目录，只解除注册。
        store.delete_external_compose(project.name)
        emit({
          stream = "stdout",
          level = "info",
          chunk = "已解除外部项目绑定（宿主机目录及文件保持不变）："
            .. project.workingDir .. "\n",
        })
      end
    end

    metrics.invalidate_df(engine.id)

    host.app.emit("state:changed", {
      reason = "compose_" .. action,
      engineId = engine.id,
      name = project.name,
    })

    return {
      ok = true,
      result = {
        ok = true,
        name = project.name,
        action = action,
        managed = project.managed == true,
        removeVolumes = remove_volumes,
      },
    }
  end

  local streamId, stream_err = streams.start("compose", engine.kind, spec.args, {
    bin = spec.bin,
    socket = cli_opts.socket,
    useSudo = cli_opts.useSudo,
    cwd = spec.cwd,
    timeoutMs = ACTION_TIMEOUT_MS,
    meta = {
      name = project.name,
      action = action,
    },
    onChunk = on_chunk,
    onExit = on_exit,
  })
  if not streamId then
    return nil, stream_err or errors.new("NETWORK_ERROR", "无法启动 Compose 操作流")
  end

  return {
    streamId = streamId,
    name = project.name,
    action = action,
  }, nil
end

return M
