-- lua/services/settings.lua
-- 设置持久化、引擎上下文与连接测试服务。

local util = require("lib.util")
local errors = require("lib.errors")
local store = require("lib.store")
local metrics = require("lib.metrics")
local common = require("engines.common")
local detect = require("engines.detect")

local M = {}

local last_detect_sig = nil

local function detection_signature(report)
  if type(report) ~= "table" or type(report.engines) ~= "table" then
    return ""
  end
  local parts = { tostring(report.recommended or "") }
  for i = 1, #report.engines do
    local e = report.engines[i]
    if type(e) == "table" then
      parts[#parts + 1] = table.concat({
        tostring(e.id or ""),
        tostring(e.status or ""),
        tostring(e.version or ""),
        tostring(e.cliVersion or ""),
        tostring(e.composeVersion or ""),
        tostring(e.socket or ""),
        tostring(e.active == true),
      }, "|")
    end
  end
  return table.concat(parts, ";")
end

-- 这些设置直接影响引擎探测结果，保存后需要立即重新探测。
local CONNECTION_FIELDS = {
  connectionMode = true,
  socketPath = true,
  timeoutMs = true,
  useSudo = true,
  defaultEngine = true,
}

local function touched_connection_settings(patch)
  for field in pairs(CONNECTION_FIELDS) do
    if patch[field] ~= nil then
      return true
    end
  end
  return false
end

local function engine_failure(active)
  -- 在线引擎的 engine_failure 返回 nil，显式分支避免 and/or 误落入兜底错误。
  if active then
    return errors.engine_failure(active)
  end
  return errors.new("ENGINE_NOT_INSTALLED", "未检测到任何容器引擎")
end

local function engine_is_online(engine)
  return engine ~= nil and engine.status == "online"
end

local function count_keys(set)
  local count = 0
  for _ in pairs(set) do
    count = count + 1
  end
  return count
end

-- 引擎上下文只需要轻量计数：容器实时查询，镜像取探测缓存。
local function count_containers(engine)
  local counts = common.zero_counts()
  counts.imagesTotal = tonumber(engine.imageCount) or 0

  local driver = detect.get_driver(engine)
  if not driver then
    return counts
  end

  local containers = driver.list_containers(detect.cli_opts(engine))
  if type(containers) ~= "table" then
    return counts
  end

  local projects = {}
  local running_projects = {}
  for i = 1, #containers do
    local container = containers[i]
    local state = container.state

    if state == "running" then
      counts.containersRunning = counts.containersRunning + 1
      if container.health == "unhealthy" then
        counts.containersUnhealthy = counts.containersUnhealthy + 1
      end
    elseif state == "exited" or state == "created" or state == "dead" then
      counts.containersStopped = counts.containersStopped + 1
    end

    local project = container.composeProject
    if type(project) == "string" and project ~= "" then
      projects[project] = true
      if state == "running" then
        running_projects[project] = true
      end
    end
  end

  counts.containersTotal = #containers
  counts.composeTotal = count_keys(projects)
  counts.composeRunning = count_keys(running_projects)
  return counts
end

local function build_notes(engine)
  local notes = util.array()
  if not engine_is_online(engine) then
    return notes
  end

  local name = tostring(engine.name or engine.kind or engine.id or "引擎")
  local version = tostring(engine.version or "")
  local mode = engine.rootless and "rootless" or "rootful"
  local socket = tostring(engine.socket or "")
  notes[#notes + 1] = name .. " " .. version .. " · " .. mode .. " · " .. socket
  return notes
end

function M.get_settings()
  local settings = store.get_settings()

  local engines = util.array()
  local list = detect.list_engines(false)
  if type(list) == "table" then
    for i = 1, #list do
      local engine = list[i]
      if type(engine) == "table" then
        engines[#engines + 1] = {
          id = engine.id,
          name = engine.name,
          version = engine.version,
          rootless = engine.rootless,
          status = engine.status,
          installed = engine.installed,
          socket = engine.socket,
        }
      end
    end
  end
  settings.engines = engines

  return settings
end

function M.save_settings(patch)
  local _, err = store.save_settings(patch)
  if err then
    return nil, err
  end

  metrics.invalidate_df()

  if type(patch) ~= "table" then
    patch = {}
  end
  if touched_connection_settings(patch) then
    local report = detect.detect(true)
    last_detect_sig = detection_signature(report)
  end

  local active = detect.get_active_engine(false)
  host.app.emit("state:changed", {
    reason = "settings_saved",
    engineId = active and active.id or nil,
  })

  return M.get_settings(), nil
end

function M.get_engine_context()
  local report = detect.detect(false)
  if last_detect_sig == nil and report then
    last_detect_sig = detection_signature(report)
  end

  local engines = detect.list_engines(false)
  if type(engines) ~= "table" then
    engines = util.array()
  end

  local active = detect.get_active_engine(false)
  local failure = engine_failure(active)

  local counts = common.zero_counts()
  if engine_is_online(active) then
    counts = count_containers(active)
  end

  local settings = store.get_settings() or {}

  return {
    engineId = active and active.id or nil,
    engine = active,
    engines = engines,
    capabilities = (active and active.capabilities) or {},
    ready = (failure == nil),
    mode = (active and active.installed) and (active.rootless and "Rootless" or "Rootful") or "—",
    socket = active and active.socket or nil,
    counts = counts,
    error = failure and {
      code = failure.code,
      message = failure.message,
      command = failure.command,
      details = failure.details,
    } or nil,
    notes = build_notes(active),
    settings = { composeWorkingDir = settings.composeWorkingDir },
    checkedAt = (report and report.checkedAt) or util.iso_now(),
  }
end

function M.list_engines()
  return detect.list_engines(false)
end

function M.detect_engines()
  local report = detect.detect(true)
  local next_sig = detection_signature(report)
  local changed = last_detect_sig == nil or next_sig ~= last_detect_sig
  last_detect_sig = next_sig
  if changed then
    host.app.emit("state:changed", {
      reason = "engines_detected",
      engineId = report and report.recommended or nil,
    })
  end
  return report
end

function M.switch_engine(engineId)
  local _, err = detect.switch_engine(engineId)
  if err then
    return nil, err
  end
  return M.get_engine_context(), nil
end

function M.test_connection(config)
  return detect.test_connection(config)
end

function M.test_sudo()
  return detect.test_sudo()
end

return M
