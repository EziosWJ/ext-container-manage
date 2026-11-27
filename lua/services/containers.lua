-- lua/services/containers.lua
-- 容器服务：列表、详情、创建、生命周期操作、批量操作、删除、清理、
-- 实时统计、日志、终端命令以及日志流管理。
-- 目标运行时：Extension-Host v0.3.x（GopherLua，Lua 5.1 语法）。

local util = require("lib.util")
local errors = require("lib.errors")
local metrics = require("lib.metrics")
local streams = require("lib.streams")
local detect = require("engines.detect")

local M = {}

-- 单容器允许的操作。
local ACTIONS = {
  start = true,
  stop = true,
  restart = true,
  pause = true,
  unpause = true,
}

-- 批量操作允许的动作。
local BATCH_ACTIONS = {
  start = true,
  stop = true,
  restart = true,
  remove = true,
}

-- inspect 失败时用于推断操作后的状态。
local INFERRED_STATE = {
  start = "running",
  restart = "running",
  unpause = "running",
  stop = "exited",
  pause = "paused",
}

-- ---------------------------------------------------------------------------
-- 内部辅助
-- ---------------------------------------------------------------------------

local function validation_error(message)
  return errors.new("VALIDATION_ERROR", message)
end

local function valid_id(id)
  return type(id) == "string" and util.trim(id) ~= ""
end

-- 统一做在线校验，返回 engine / driver / cli_opts；失败时返回错误。
local function online()
  local engine, driver, cli_opts, err = detect.require_online()
  if not engine or not driver then
    return nil, nil, nil, err or errors.new("ENGINE_STOPPED", "容器引擎不可用")
  end
  return engine, driver, cli_opts or {}, nil
end

local function same_value(a, b)
  return a ~= nil and b ~= nil and a == b
end

-- 依次按完整 ID、短 ID、名称在统计结果中查找，兼容不同引擎的键。
local function stats_for(stats_map, list, container)
  if type(stats_map) == "table" then
    local id = container.id
    if type(id) == "string" and id ~= "" and stats_map[id] ~= nil then
      return stats_map[id]
    end

    local short_id = container.shortId
    if type(short_id) == "string" and short_id ~= "" and stats_map[short_id] ~= nil then
      return stats_map[short_id]
    end

    local name = container.name
    if type(name) == "string" and name ~= "" and stats_map[name] ~= nil then
      return stats_map[name]
    end
  end

  if type(list) == "table" then
    for i = 1, #list do
      local stat = list[i]
      if type(stat) == "table"
        and (same_value(container.id, stat.id)
          or same_value(container.shortId, stat.shortId)
          or same_value(container.name, stat.name)) then
        return stat
      end
    end
  end

  return nil
end

local function merge_stats(container, stat)
  if type(stat) ~= "table" then
    return
  end
  container.cpuPercent = tonumber(stat.cpuPercent) or 0
  container.memUsedBytes = tonumber(stat.memUsedBytes) or 0
  container.memLimitBytes = tonumber(stat.memLimitBytes) or 0
  container.memPercent = tonumber(stat.memPercent) or 0
end

local function zero_stat(detail)
  return {
    id = detail.id,
    name = detail.name,
    state = detail.state,
    cpuPercent = 0,
    memUsedBytes = 0,
    memLimitBytes = detail.memLimitBytes or 0,
    memPercent = 0,
    netRxBytes = 0,
    netTxBytes = 0,
    blockReadBytes = 0,
    blockWriteBytes = 0,
    pids = 0,
    ts = util.iso_now(),
  }
end

-- ---------------------------------------------------------------------------
-- 列表 / 详情
-- ---------------------------------------------------------------------------

function M.list()
  local engine, driver, cli_opts, err = online()
  if not engine then
    return nil, err
  end

  local containers, list_err = driver.list_containers(cli_opts)
  if list_err or not containers then
    return nil, list_err
  end
  if type(containers) ~= "table" then
    containers = {}
  end

  local any_running = false
  for i = 1, #containers do
    local container = containers[i]
    if type(container) == "table" and container.state == "running" then
      any_running = true
      break
    end
  end

  if any_running then
    -- 统计属于锦上添花，失败时保持原有字段，不影响列表返回。
    local stats_map, stat_list = driver.list_stats(cli_opts)
    for i = 1, #containers do
      local container = containers[i]
      if type(container) == "table" then
        merge_stats(container, stats_for(stats_map, stat_list, container))
      end
    end
  end

  table.sort(containers, function(a, b)
    local an = string.lower(tostring(a.name or ""))
    local bn = string.lower(tostring(b.name or ""))
    if an == bn then
      return tostring(a.id or "") < tostring(b.id or "")
    end
    return an < bn
  end)

  return util.array(containers), nil
end

function M.get(id)
  if not valid_id(id) then
    return nil, validation_error("缺少容器 ID")
  end

  local engine, driver, cli_opts, err = online()
  if not engine then
    return nil, err
  end

  local detail, inspect_err = driver.inspect_container(id, cli_opts)
  if inspect_err or not detail then
    return nil, inspect_err
  end

  if detail.state == "running" then
    local stat = driver.container_stats(detail.id, cli_opts)
    if type(stat) == "table" then
      detail.stats = stat
      detail.cpuPercent = tonumber(stat.cpuPercent) or 0
      detail.memUsedBytes = tonumber(stat.memUsedBytes) or 0
      detail.memLimitBytes = tonumber(stat.memLimitBytes) or 0
      detail.memPercent = tonumber(stat.memPercent) or 0
    end
  end

  return detail, nil
end

-- ---------------------------------------------------------------------------
-- 创建 / 生命周期
-- ---------------------------------------------------------------------------

function M.create(payload)
  if type(payload) ~= "table" then
    payload = {}
  end

  local engine, driver, cli_opts, err = online()
  if not engine then
    return nil, err
  end

  local created_id, create_err = driver.create_container(payload, cli_opts)
  if create_err or not created_id then
    return nil, create_err
  end

  metrics.invalidate_df(engine.id)
  host.app.emit("state:changed", {
    reason = "container_created",
    engineId = engine.id,
  })

  local detail = M.get(created_id)
  if detail then
    return detail, nil
  end

  return { id = created_id, name = payload.name }, nil
end

function M.action(id, action_name)
  if not valid_id(id) then
    return nil, validation_error("缺少容器 ID")
  end
  if not ACTIONS[action_name] then
    return nil, validation_error("不支持的操作：" .. tostring(action_name))
  end

  local engine, driver, cli_opts, err = online()
  if not engine then
    return nil, err
  end

  local ok, action_err = driver.container_action(id, action_name, cli_opts)
  if not ok then
    return nil, action_err
  end

  host.app.emit("state:changed", {
    reason = "container_" .. action_name,
    engineId = engine.id,
  })

  -- 操作成功后尽力读取最新名称与状态；失败时退回推断值。
  local final = driver.inspect_container(id, cli_opts)
  local final_id = id
  local final_name = id
  local final_state = INFERRED_STATE[action_name]

  if type(final) == "table" then
    if final.id ~= nil and final.id ~= "" then
      final_id = final.id
    end
    if final.name ~= nil and final.name ~= "" then
      final_name = final.name
    end
    if final.state ~= nil and final.state ~= "" then
      final_state = final.state
    end
  end

  return {
    ok = true,
    id = final_id,
    name = final_name,
    action = action_name,
    state = final_state,
  }, nil
end

function M.batch_action(ids, action_name)
  if type(ids) ~= "table" or #ids == 0 then
    return nil, validation_error("请提供要操作的容器 ID 列表")
  end
  if not BATCH_ACTIONS[action_name] then
    return nil, validation_error("不支持的批量操作：" .. tostring(action_name))
  end

  local engine, driver, cli_opts, err = online()
  if not engine then
    return nil, err
  end

  local results = {}
  local succeeded = 0

  for i = 1, #ids do
    local ref = ids[i]
    local ok, op_err

    if action_name == "remove" then
      ok, op_err = driver.remove_container(ref, { force = true }, cli_opts)
    else
      ok, op_err = driver.container_action(ref, action_name, cli_opts)
    end

    if ok then
      succeeded = succeeded + 1
      results[#results + 1] = {
        ok = true,
        id = ref,
        name = ref,
        action = action_name,
      }
    else
      local message = "操作失败"
      local code = "COMMAND_FAILED"
      if type(op_err) == "table" then
        message = op_err.message or message
        code = op_err.code or code
      elseif op_err ~= nil then
        message = tostring(op_err)
      end
      results[#results + 1] = {
        ok = false,
        id = ref,
        name = ref,
        error = message,
        code = code,
      }
    end
  end

  if action_name == "remove" and succeeded > 0 then
    metrics.invalidate_df(engine.id)
  end

  if succeeded > 0 then
    host.app.emit("state:changed", {
      reason = "containers_batch_" .. action_name,
      engineId = engine.id,
    })
  end

  return {
    ok = (succeeded == #ids),
    action = action_name,
    requested = #ids,
    succeeded = succeeded,
    failed = (#ids - succeeded),
    results = util.array(results),
  }, nil
end

function M.remove(id, options)
  if not valid_id(id) then
    return nil, validation_error("缺少容器 ID")
  end

  local engine, driver, cli_opts, err = online()
  if not engine then
    return nil, err
  end

  if type(options) ~= "table" then
    options = {}
  end
  local force = util.parse_bool(options.force)
  local remove_volumes = util.parse_bool(options.removeVolumes)

  local ok, remove_err = driver.remove_container(id, {
    force = force,
    removeVolumes = remove_volumes,
  }, cli_opts)
  if not ok then
    return nil, remove_err
  end

  metrics.invalidate_df(engine.id)
  host.app.emit("state:changed", {
    reason = "container_removed",
    engineId = engine.id,
  })

  return { ok = true, removed = true, id = id }, nil
end

function M.prune()
  local engine, driver, cli_opts, err = online()
  if not engine then
    return nil, err
  end

  local res, prune_err = driver.prune_containers(cli_opts)
  if prune_err or not res then
    return nil, prune_err
  end

  metrics.invalidate_df(engine.id)
  host.app.emit("state:changed", {
    reason = "containers_pruned",
    engineId = engine.id,
  })

  return res, nil
end

-- ---------------------------------------------------------------------------
-- 统计 / 日志 / 终端
-- ---------------------------------------------------------------------------

function M.stats(id)
  if not valid_id(id) then
    return nil, validation_error("缺少容器 ID")
  end

  local engine, driver, cli_opts, err = online()
  if not engine then
    return nil, err
  end

  local detail, inspect_err = driver.inspect_container(id, cli_opts)
  if inspect_err or not detail then
    return nil, inspect_err
  end

  local stat
  if detail.state == "running" then
    local stats_err
    stat, stats_err = driver.container_stats(detail.id, cli_opts)
    if stats_err or not stat then
      return nil, stats_err
    end
  else
    stat = zero_stat(detail)
  end

  stat.id = detail.id
  stat.name = detail.name
  stat.state = detail.state
  stat.ts = stat.ts or util.iso_now()
  stat.history = metrics.record_container(
    engine.id,
    detail.id,
    stat.cpuPercent or 0,
    stat.memPercent or 0
  )

  return stat, nil
end

function M.logs(id, options)
  if not valid_id(id) then
    return nil, validation_error("缺少容器 ID")
  end

  local engine, driver, cli_opts, err = online()
  if not engine then
    return nil, err
  end

  local res, logs_err = driver.container_logs(id, options or {}, cli_opts)
  if logs_err or not res then
    return nil, logs_err
  end

  return res, nil
end

function M.exec(id, payload)
  if not valid_id(id) then
    return nil, validation_error("缺少容器 ID")
  end

  if type(payload) ~= "table" then
    payload = {}
  end

  local cmd = util.trim(payload.cmd or "")
  local cwd = type(payload.cwd) == "string" and payload.cwd ~= "" and payload.cwd or "/"
  local shell = type(payload.shell) == "string" and payload.shell ~= "" and payload.shell or "sh"

  -- 客户端控制命令不需要访问引擎。
  if cmd == "" then
    return { output = "", cwd = cwd, exitCode = 0 }, nil
  end
  if cmd == "clear" then
    return { output = "", cwd = cwd, exitCode = 0, cleared = true }, nil
  end
  if cmd == "exit" then
    return { output = "", cwd = cwd, exitCode = 0, closed = true }, nil
  end

  local engine, driver, cli_opts, err = online()
  if not engine then
    return nil, err
  end

  local res, exec_err = driver.exec_command(id, shell, cmd, cwd, cli_opts)
  if exec_err or not res then
    return nil, exec_err
  end

  return res, nil
end

-- ---------------------------------------------------------------------------
-- 日志流
-- ---------------------------------------------------------------------------

function M.start_log_stream(payload)
  if type(payload) ~= "table" then
    payload = {}
  end

  local containerId = util.trim(payload.containerId or payload.id or "")
  if containerId == "" then
    return nil, validation_error("缺少容器 ID")
  end

  local engine, driver, cli_opts, err = online()
  if not engine then
    return nil, err
  end

  local detail, inspect_err = driver.inspect_container(containerId, cli_opts)
  if inspect_err or not detail then
    return nil, inspect_err
  end

  if detail.state ~= "running" and detail.state ~= "paused" then
    return nil, validation_error("容器未运行，无法跟随日志")
  end

  local args = driver.log_stream_args(detail.id, {
    tail = payload.tail or 0,
    timestamps = true,
  })

  local streamId, stream_err = streams.start("logs", engine.kind, args, {
    bin = cli_opts.bin,
    socket = cli_opts.socket,
    useSudo = cli_opts.useSudo,
    meta = {
      containerId = detail.id,
      engineId = engine.id,
    },
  })
  if not streamId then
    return nil, stream_err
  end

  return { streamId = streamId, containerId = detail.id }, nil
end

function M.stop_stream(streamId)
  if type(streamId) ~= "string" or util.trim(streamId) == "" then
    return nil, validation_error("缺少流 ID")
  end

  local stopped = streams.stop(streamId, 2000)
  return {
    ok = true,
    stopped = stopped,
    streamId = streamId,
  }, nil
end

return M
