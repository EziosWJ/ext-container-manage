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

local EXIT_EXTRA_KEYS = { "ok", "result", "error", "message", "code", "details", "command" }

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

  -- Emit helper handed to custom chunk/exit hooks. It stamps every payload
  -- with this stream's identity so callers only supply their own fields.
  local function make_emit(default_stream)
    return function(payload)
      if type(payload) ~= "table" then payload = {} end
      payload.streamId = streamId
      payload.kind = stream_kind
      if payload.stream == nil then payload.stream = default_stream end
      host.app.emit("stream:chunk", payload)
    end
  end

  local function handle_chunk(stream, chunk)
    if type(opts.onChunk) == "function" then
      opts.onChunk(stream, chunk, make_emit(stream))
    else
      emit_chunk(stream, chunk)
    end
  end

  local handle, spawn_err = cli.spawn(engine_kind, args, {
    bin = opts.bin,
    socket = opts.socket,
    useSudo = opts.useSudo,
    cwd = opts.cwd,
    env = opts.env,
    stdin = opts.stdin,
    timeoutMs = opts.timeoutMs,
    onStdout = function(chunk) handle_chunk("stdout", chunk) end,
    onStderr = function(chunk) handle_chunk("stderr", chunk) end,
    onExit = function(res)
      finished = true
      active[streamId] = nil
      res = res or {}

      local end_payload = {
        streamId = streamId,
        kind = stream_kind,
        ok = (res.exitCode == 0 and not res.timedOut and not res.stopped and not res.error),
        exitCode = res.exitCode,
        stopped = res.stopped,
        timedOut = res.timedOut,
        error = res.error,
      }

      if type(opts.onExit) == "function" then
        local extra = opts.onExit(res, make_emit("stdout"))
        if type(extra) == "table" then
          for i = 1, #EXIT_EXTRA_KEYS do
            local key = EXIT_EXTRA_KEYS[i]
            if extra[key] ~= nil then
              end_payload[key] = extra[key]
            end
          end
        end
      end

      host.app.emit("stream:end", end_payload)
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

function M.has(streamId)
  return active[streamId] ~= nil
end

return M
