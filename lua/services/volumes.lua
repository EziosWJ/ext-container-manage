-- lua/services/volumes.lua
-- 存储卷服务：列表、详情、创建、删除与清理。
-- 目标运行时：Extension-Host v0.3.x（GopherLua，Lua 5.1 语法）。

local util = require("lib.util")
local errors = require("lib.errors")
local metrics = require("lib.metrics")
local detect = require("engines.detect")

local M = {}

-- ---------------------------------------------------------------------------
-- 内部辅助
-- ---------------------------------------------------------------------------

local function validation_error(message)
  return errors.new("VALIDATION_ERROR", message)
end

-- 统一做在线校验，返回 engine / driver / cli_opts；失败时返回错误。
local function online()
  local engine, driver, cli_opts, err = detect.require_online()
  if not engine or not driver then
    return nil, nil, nil, err or errors.new("ENGINE_STOPPED", "容器引擎不可用")
  end
  return engine, driver, cli_opts or {}, nil
end

local function normalize_driver(payload)
  local driver = util.trim(payload.driver or "")
  if driver == "" then
    return "local"
  end
  return driver
end

-- ---------------------------------------------------------------------------
-- 列表 / 详情
-- ---------------------------------------------------------------------------

function M.list()
  local engine, driver, cli_opts, err = online()
  if not engine then
    return nil, err
  end

  local volumes, list_err = driver.list_volumes(cli_opts)
  if list_err then
    return nil, list_err
  end
  if type(volumes) ~= "table" then
    return util.array(), nil
  end

  return volumes, nil
end

function M.get(name)
  local volume_name = util.trim(name or "")
  if volume_name == "" then
    return nil, validation_error("缺少存储卷名称")
  end

  local engine, driver, cli_opts, err = online()
  if not engine then
    return nil, err
  end

  return driver.inspect_volume(volume_name, cli_opts)
end

-- ---------------------------------------------------------------------------
-- 创建 / 删除
-- ---------------------------------------------------------------------------

function M.create(payload)
  if type(payload) ~= "table" then
    payload = {}
  end

  local name = util.trim(payload.name or "")
  if not util.is_valid_name(name) then
    return nil, validation_error("存储卷名称不合法，仅允许字母、数字、下划线、点和连字符")
  end

  -- 兼容 "k=v,k2=v2" 形式的逗号分隔标签。
  if type(payload.labels) == "string" then
    payload.labels = util.parse_kv_csv(payload.labels)
  end

  local engine, driver, cli_opts, err = online()
  if not engine then
    return nil, err
  end

  local _, create_err = driver.create_volume(payload, cli_opts)
  if create_err then
    return nil, create_err
  end

  host.app.emit("state:changed", {
    reason = "volume_created",
    engineId = engine.id,
  })

  -- 尽力返回完整详情；inspect 失败时退回最小结果。
  local detail = driver.inspect_volume(name, cli_opts)
  if type(detail) == "table" then
    return detail, nil
  end

  return {
    name = name,
    driver = normalize_driver(payload),
  }, nil
end

function M.remove(name, options)
  local volume_name = util.trim(name or "")
  if volume_name == "" then
    return nil, validation_error("缺少存储卷名称")
  end

  local engine, driver, cli_opts, err = online()
  if not engine then
    return nil, err
  end

  local force = util.parse_bool(type(options) == "table" and options.force or false)

  local ok, remove_err = driver.remove_volume(volume_name, { force = force }, cli_opts)
  if not ok then
    return nil, remove_err
  end

  metrics.invalidate_df(engine.id)
  host.app.emit("state:changed", {
    reason = "volume_removed",
    engineId = engine.id,
  })

  return { ok = true, removed = true, name = volume_name }, nil
end

function M.prune()
  local engine, driver, cli_opts, err = online()
  if not engine then
    return nil, err
  end

  local res, prune_err = driver.prune_volumes(cli_opts)
  if prune_err or not res then
    return nil, prune_err
  end

  metrics.invalidate_df(engine.id)
  host.app.emit("state:changed", {
    reason = "volumes_pruned",
    engineId = engine.id,
  })

  return res, nil
end

return M
