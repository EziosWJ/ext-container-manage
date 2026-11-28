-- metrics.lua — in-memory ring buffers for engine/container samples and df cache.
local util = require("lib.util")

local M = {}

local ENGINE_LIMIT = 60
local CONTAINER_LIMIT = 20

local engine_buffers = {}
local container_buffers = {}
local df_cache = {}
local stats_cache = {}

local function key_of(id)
  if id == nil then return "" end
  return tostring(id)
end

local function append_point(buffer, limit, cpu_percent, mem_percent)
  buffer[#buffer + 1] = {
    ts = util.now_ms(),
    cpu = util.round1(cpu_percent),
    mem = util.round1(mem_percent),
  }
  while #buffer > limit do
    table.remove(buffer, 1)
  end
end

local function snapshot(buffer)
  local items = {}
  for i = 1, #buffer do
    local point = buffer[i]
    items[i] = { ts = point.ts, cpu = point.cpu, mem = point.mem }
  end
  return util.array(items)
end

function M.record(engineId, cpuPercent, memPercent)
  local key = key_of(engineId)
  local buffer = engine_buffers[key]
  if not buffer then
    buffer = {}
    engine_buffers[key] = buffer
  end
  append_point(buffer, ENGINE_LIMIT, cpuPercent, memPercent)
  return snapshot(buffer)
end

function M.history(engineId)
  return snapshot(engine_buffers[key_of(engineId)] or {})
end

function M.record_container(engineId, containerId, cpuPercent, memPercent)
  local engine_key = key_of(engineId)
  local engines = container_buffers[engine_key]
  if not engines then
    engines = {}
    container_buffers[engine_key] = engines
  end

  local container_key = key_of(containerId)
  local buffer = engines[container_key]
  if not buffer then
    buffer = {}
    engines[container_key] = buffer
  end
  append_point(buffer, CONTAINER_LIMIT, cpuPercent, memPercent)
  return snapshot(buffer)
end

function M.get_df(engineId, ttlSeconds)
  local cached = df_cache[key_of(engineId)]
  if not cached then return nil end
  if os.time() - cached.at < (ttlSeconds or 60) then
    return cached.data
  end
  return nil
end

function M.set_df(engineId, data)
  df_cache[key_of(engineId)] = {
    at = os.time(),
    data = data,
  }
end

function M.invalidate_df(engineId)
  if engineId == nil then
    df_cache = {}
  else
    df_cache[key_of(engineId)] = nil
  end
end

function M.get_last_stats(engineId)
  local cached = stats_cache[key_of(engineId)]
  if not cached then return nil end
  return cached.data
end

function M.set_last_stats(engineId, data)
  stats_cache[key_of(engineId)] = {
    at = os.time(),
    data = data,
  }
end

function M.invalidate_stats(engineId)
  if engineId == nil then
    stats_cache = {}
  else
    stats_cache[key_of(engineId)] = nil
  end
end

return M
