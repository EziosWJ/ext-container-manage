-- store.lua — SQLite persistence for settings, external Compose projects and registries.
local util = require("lib.util")
local errors = require("lib.errors")

local M = {}

local UPSERT_SETTING = "INSERT INTO cm_settings (key, value, updated_at) VALUES (?, ?, ?) "
  .. "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"

local STRING_FIELDS = {
  defaultEngine = true,
  activeEngineId = true,
  composeBinary = true,
  composeTemplate = true,
}

local BOOLEAN_FIELDS = {
  useSudo = true,
  confirmDestructive = true,
  showSystemImages = true,
  discoverExternal = true,
}

local function validation_error(message)
  return errors.new("VALIDATION_ERROR", message)
end

local function parse_int(value, min, max)
  local number = tonumber(value)
  if not number or number ~= number or number == math.huge or number == -math.huge then
    return nil
  end
  if number ~= math.floor(number) or number < min or number > max then
    return nil
  end
  return number
end

local function trim_dir(value)
  local dir = value:gsub("/+$", "")
  if dir == "" then return "/" end
  return dir
end

-- ---------------------------------------------------------------------------
-- Schema
-- ---------------------------------------------------------------------------

function M.init()
  host.storage.exec([[
CREATE TABLE IF NOT EXISTS cm_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
)]])
  host.storage.exec([[
CREATE TABLE IF NOT EXISTS cm_external_compose (
  name        TEXT PRIMARY KEY,
  working_dir TEXT NOT NULL,
  config_file TEXT NOT NULL,
  engine_id   TEXT NOT NULL,
  created_at  TEXT NOT NULL
)]])
  host.storage.exec([[
CREATE TABLE IF NOT EXISTS cm_registries (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  url        TEXT NOT NULL,
  username   TEXT NOT NULL DEFAULT '',
  insecure   INTEGER NOT NULL DEFAULT 0,
  is_default INTEGER NOT NULL DEFAULT 0,
  reachable  INTEGER NOT NULL DEFAULT 1,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
)]])
  return true
end

-- ---------------------------------------------------------------------------
-- Settings
-- ---------------------------------------------------------------------------

function M.default_settings()
  local home_dir = host.user and host.user.homeDir
  local base_dir
  if type(home_dir) == "string" and home_dir ~= "" then
    base_dir = home_dir .. "/compose"
  else
    base_dir = (host.dataDir or "/tmp") .. "/compose"
  end

  return {
    composeWorkingDir = base_dir,
    defaultEngine = "auto",
    activeEngineId = "",
    connectionMode = "local",
    socketPath = "",
    timeoutMs = 15000,
    useSudo = false,
    logTailDefault = 200,
    autoRefreshSeconds = 5,
    terminalShell = "sh",
    confirmDestructive = true,
    showSystemImages = false,
    composeBinary = "auto",
    discoverExternal = true,
    composeTemplate = "blank",
    updatedAt = util.iso_now(),
  }
end

function M.get_settings()
  local settings = M.default_settings()
  local rows = host.storage.query("SELECT key, value FROM cm_settings")
  for i = 1, #rows do
    local row = rows[i]
    if type(row.key) == "string" and row.key ~= "" then
      local ok, value = pcall(host.json.decode, row.value)
      if ok and value ~= nil then
        settings[row.key] = value
      end
    end
  end
  settings.registries = M.list_registries()
  return settings
end

function M.save_settings(patch)
  if patch == nil then patch = {} end
  if type(patch) ~= "table" then
    return nil, validation_error("设置参数必须是对象")
  end

  local values = {}

  if patch.composeWorkingDir ~= nil then
    local dir = patch.composeWorkingDir
    if type(dir) ~= "string" or dir:sub(1, 1) ~= "/" then
      return nil, validation_error("Compose 工作目录必须是绝对路径")
    end
    values.composeWorkingDir = trim_dir(dir)
  end

  if patch.logTailDefault ~= nil then
    local tail = parse_int(patch.logTailDefault, 20, 2000)
    if not tail then
      return nil, validation_error("默认日志行数需在 20–2000 之间")
    end
    values.logTailDefault = tail
  end

  if patch.timeoutMs ~= nil then
    local timeout = parse_int(patch.timeoutMs, 500, 120000)
    if not timeout then
      return nil, validation_error("CLI 超时需在 500–120000 ms 之间")
    end
    values.timeoutMs = timeout
  end

  if patch.autoRefreshSeconds ~= nil then
    local seconds = parse_int(patch.autoRefreshSeconds, 1, 60)
    if not seconds then
      return nil, validation_error("自动刷新间隔需在 1–60 秒之间")
    end
    values.autoRefreshSeconds = seconds
  end

  if patch.connectionMode ~= nil then
    local mode = patch.connectionMode
    if mode ~= "local" and mode ~= "rootless" then
      return nil, validation_error("连接模式只能是 local 或 rootless")
    end
    values.connectionMode = mode
  end

  if patch.terminalShell ~= nil then
    local shell = patch.terminalShell
    if shell ~= "sh" and shell ~= "bash" and shell ~= "ash" and shell ~= "zsh" then
      return nil, validation_error("终端 Shell 只能是 sh、bash、ash 或 zsh")
    end
    values.terminalShell = shell
  end

  if patch.socketPath ~= nil then
    local socket = patch.socketPath
    if type(socket) ~= "string" then
      return nil, validation_error("Socket 路径格式无效")
    end
    if socket ~= "" and socket:sub(1, 1) ~= "/"
      and not socket:match("^unix://") and not socket:match("^tcp://") then
      return nil, validation_error("Socket 路径必须为空或以 unix://、tcp:// 或 / 开头")
    end
    values.socketPath = socket
  end

  for field in pairs(STRING_FIELDS) do
    if patch[field] ~= nil then
      if type(patch[field]) ~= "string" then
        return nil, validation_error(field .. " 必须是字符串")
      end
      values[field] = patch[field]
    end
  end

  for field in pairs(BOOLEAN_FIELDS) do
    if patch[field] ~= nil then
      values[field] = util.parse_bool(patch[field])
    end
  end

  local now = util.iso_now()
  local keys = {}
  for key in pairs(values) do
    keys[#keys + 1] = key
  end
  table.sort(keys)

  for i = 1, #keys do
    local key = keys[i]
    host.storage.exec(UPSERT_SETTING, { key, host.json.encode(values[key]), now })
  end
  host.storage.exec(UPSERT_SETTING, { "updatedAt", host.json.encode(now), now })

  return M.get_settings(), nil
end

function M.get_active_engine_id()
  local rows = host.storage.query("SELECT value FROM cm_settings WHERE key = ?", { "activeEngineId" })
  if #rows == 0 then return "" end
  local ok, value = pcall(host.json.decode, rows[1].value)
  if ok and type(value) == "string" then return value end
  return ""
end

function M.set_active_engine_id(engineId)
  if type(engineId) ~= "string" then
    return nil, validation_error("引擎 ID 必须是字符串")
  end
  host.storage.exec(UPSERT_SETTING, { "activeEngineId", host.json.encode(engineId), util.iso_now() })
  return true
end

-- ---------------------------------------------------------------------------
-- External Compose projects
-- ---------------------------------------------------------------------------

local EXTERNAL_COMPOSE_COLUMNS = "SELECT name, working_dir, config_file, engine_id, created_at "
  .. "FROM cm_external_compose"

local function map_external_compose(row)
  return {
    name = row.name,
    workingDir = row.working_dir,
    configFile = row.config_file,
    engineId = row.engine_id or "",
    createdAt = row.created_at or "",
  }
end

function M.list_external_compose(engine_id)
  local rows
  if type(engine_id) == "string" and engine_id ~= "" then
    rows = host.storage.query(
      EXTERNAL_COMPOSE_COLUMNS .. " WHERE engine_id = ? OR engine_id = '' ORDER BY name ASC",
      { engine_id }
    )
  else
    rows = host.storage.query(EXTERNAL_COMPOSE_COLUMNS .. " ORDER BY name ASC")
  end

  local items = {}
  for i = 1, #rows do
    items[i] = map_external_compose(rows[i])
  end
  return util.array(items)
end

function M.get_external_compose(name)
  if type(name) ~= "string" or name == "" then return nil end
  local rows = host.storage.query(
    EXTERNAL_COMPOSE_COLUMNS .. " WHERE name = ?",
    { name }
  )
  if #rows == 0 then return nil end
  return map_external_compose(rows[1])
end

function M.upsert_external_compose(entry)
  if type(entry) ~= "table" then
    return nil, validation_error("外部 Compose 记录必须是对象")
  end

  local name = entry.name
  if type(name) ~= "string" or name == "" then
    return nil, validation_error("外部 Compose 项目名称不能为空")
  end

  local working_dir = entry.workingDir
  if type(working_dir) ~= "string" or working_dir:sub(1, 1) ~= "/" then
    return nil, validation_error("外部 Compose 工作目录必须是绝对路径")
  end
  working_dir = trim_dir(working_dir)

  local config_file = entry.configFile
  if type(config_file) ~= "string" or config_file == "" then
    config_file = "compose.yaml"
  end

  local engine_id = type(entry.engineId) == "string" and entry.engineId or ""
  local created_at
  if type(entry.createdAt) == "string" and entry.createdAt ~= "" then
    created_at = entry.createdAt
  else
    created_at = util.iso_now()
  end

  host.storage.exec(
    "INSERT INTO cm_external_compose (name, working_dir, config_file, engine_id, created_at) "
      .. "VALUES (?, ?, ?, ?, ?) "
      .. "ON CONFLICT(name) DO UPDATE SET working_dir = excluded.working_dir, "
      .. "config_file = excluded.config_file, engine_id = excluded.engine_id",
    { name, working_dir, config_file, engine_id, created_at }
  )

  return M.get_external_compose(name), nil
end

function M.delete_external_compose(name)
  if type(name) ~= "string" or name == "" then return false end
  local affected = host.storage.exec(
    "DELETE FROM cm_external_compose WHERE name = ?",
    { name }
  )
  return (tonumber(affected) or 0) > 0
end

-- ---------------------------------------------------------------------------
-- Registries
-- ---------------------------------------------------------------------------

function M.list_registries()
  local rows = host.storage.query(
    "SELECT id, name, url, username, insecure, is_default, reachable, latency_ms, created_at "
      .. "FROM cm_registries ORDER BY is_default DESC, created_at ASC"
  )
  local items = {}
  for i = 1, #rows do
    local row = rows[i]
    items[i] = {
      id = row.id,
      name = row.name,
      url = row.url,
      username = row.username or "",
      insecure = util.parse_bool(row.insecure),
      isDefault = util.parse_bool(row.is_default),
      reachable = util.parse_bool(row.reachable),
      latencyMs = math.floor(tonumber(row.latency_ms) or 0),
      createdAt = row.created_at,
    }
  end
  return util.array(items)
end

return M
