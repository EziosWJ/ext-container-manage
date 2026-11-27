-- streams.lua — registry of active host.process.spawn streams and their events.
local cli = require("lib.cli")
local errors = require("lib.errors")

local M = {}

local MAX_TOTAL = 16
local MAX_LOGS = 8

M.MAX_TOTAL = MAX_TOTAL
M.MAX_LOGS = MAX_LOGS

local active = {}
local seq = 0

local function count_by_kind(stream_kind)
  local count = 0
  for _, entry in pairs(active) do
    if entry.kind == stream_kind then count = count + 1 end
  end
  return count
end

function M.start(stream_kind, engine_kind, args, opts)
  opts = opts or {}

  if M.count() >= MAX_TOTAL then
    return nil, errors.new("VALIDATION_ERROR", "同时运行的流数量已达上限（最多 16 条）")
  end
  if stream_kind == "logs" and count_by_kind("logs") >= MAX_LOGS then
    return nil, errors.new("VALIDATION_ERROR", "同时跟随的日志流数量已达上限（最多 8 条）")
  end

  seq = seq + 1
  local streamId = string.format("%s-%d-%d", stream_kind, seq, os.time())
  local finished = false

  local function emit_chunk(stream, chunk)
    host.app.emit("stream:chunk", {
      streamId = streamId,
      kind = stream_kind,
      stream = stream,
      chunk = chunk,
    })
  end

  local handle, spawn_err = cli.spawn(engine_kind, args, {
    bin = opts.bin,
    socket = opts.socket,
    useSudo = opts.useSudo,
    cwd = opts.cwd,
    env = opts.env,
    stdin = opts.stdin,
    timeoutMs = opts.timeoutMs,
    onStdout = function(chunk) emit_chunk("stdout", chunk) end,
    onStderr = function(chunk) emit_chunk("stderr", chunk) end,
    onExit = function(res)
      finished = true
      active[streamId] = nil
      res = res or {}
      if type(opts.onExit) == "function" then opts.onExit(res) end
      host.app.emit("stream:end", {
        streamId = streamId,
        kind = stream_kind,
        ok = (res.exitCode == 0 and not res.timedOut and not res.stopped and not res.error),
        exitCode = res.exitCode,
        stopped = res.stopped,
        timedOut = res.timedOut,
        error = res.error,
      })
    end,
  })

  if not handle then
    return nil, spawn_err or errors.new("NETWORK_ERROR", "无法启动流进程")
  end

  if not finished then
    active[streamId] = {
      id = streamId,
      kind = stream_kind,
      handle = handle,
      meta = opts.meta,
    }
  end

  return streamId, nil
end

function M.stop(streamId, graceMs)
  local entry = active[streamId]
  if not entry or not entry.handle then return false end
  entry.handle:stop(graceMs or 2000)
  return true
end

local function active_ids()
  local ids = {}
  for id in pairs(active) do
    ids[#ids + 1] = id
  end
  return ids
end

function M.stop_by_kind(stream_kind, graceMs)
  local stopped = 0
  local ids = active_ids()
  for i = 1, #ids do
    local entry = active[ids[i]]
    if entry and entry.kind == stream_kind and M.stop(ids[i], graceMs) then
      stopped = stopped + 1
    end
  end
  return stopped
end

function M.stop_all(graceMs)
  local stopped = 0
  local ids = active_ids()
  for i = 1, #ids do
    if M.stop(ids[i], graceMs) then stopped = stopped + 1 end
  end
  return stopped
end

function M.count()
  local count = 0
  for _ in pairs(active) do count = count + 1 end
  return count
end

return M
