-- lua/services/networks.lua
-- 网络服务：列表、详情、创建、删除与断开容器连接。
-- 目标运行时：Extension-Host v0.3.x（GopherLua，Lua 5.1 语法）。

local util = require("lib.util")
local errors = require("lib.errors")
local common = require("engines.common")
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

-- 可选的 CIDR：IPv4 校验每一段与掩码长度，IPv6 只做形态检查。
local function is_valid_cidr(value)
  local addr, prefix = value:match("^([^/%s]+)/(%d+)$")
  if not addr then
    return false
  end

  local bits = tonumber(prefix)
  if not bits then
    return false
  end

  local a, b, c, d = addr:match("^(%d%d?%d?)%.(%d%d?%d?)%.(%d%d?%d?)%.(%d%d?%d?)$")
  if a then
    a, b, c, d = tonumber(a), tonumber(b), tonumber(c), tonumber(d)
    if a > 255 or b > 255 or c > 255 or d > 255 then
      return false
    end
    return bits <= 32
  end

  if addr:find(":", 1, true) ~= nil and addr:match("^[%x:%.]+$") ~= nil then
    return bits <= 128
  end

  return false
end

local function normalize_driver(payload)
  local driver = util.trim(payload.driver or "")
  if driver == "" then
    return "bridge"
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

  local networks, list_err = driver.list_networks(cli_opts)
  if list_err then
    return nil, list_err
  end
  if type(networks) ~= "table" then
    return util.array(), nil
  end

  return networks, nil
end

function M.get(id)
  local network_id = util.trim(id or "")
  if network_id == "" then
    return nil, validation_error("缺少网络 ID")
  end

  local engine, driver, cli_opts, err = online()
  if not engine then
    return nil, err
  end

  return driver.inspect_network(network_id, cli_opts)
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
    return nil, validation_error("网络名称不合法，仅允许字母、数字、下划线、点和连字符")
  end

  local subnet = util.trim(payload.subnet or "")
  if subnet ~= "" and not is_valid_cidr(subnet) then
    return nil, validation_error("子网必须是合法的 CIDR，例如 10.20.0.0/24")
  end

  local gateway = util.trim(payload.gateway or "")
  if gateway ~= "" and gateway:find("%s") ~= nil then
    return nil, validation_error("网关不能包含空白字符")
  end

  local engine, driver, cli_opts, err = online()
  if not engine then
    return nil, err
  end

  local created_id, create_err = driver.create_network(payload, cli_opts)
  if create_err then
    return nil, create_err
  end

  host.app.emit("state:changed", {
    reason = "network_created",
    engineId = engine.id,
  })

  -- 尽力返回完整详情；inspect 失败时退回最小结果。
  local detail = driver.inspect_network(created_id or name, cli_opts)
  if type(detail) == "table" then
    return detail, nil
  end

  return {
    id = created_id or name,
    name = name,
    driver = normalize_driver(payload),
  }, nil
end

function M.remove(id)
  local network_id = util.trim(id or "")
  if network_id == "" then
    return nil, validation_error("缺少网络 ID")
  end

  local engine, driver, cli_opts, err = online()
  if not engine then
    return nil, err
  end

  if common.BUILTIN_NETWORKS[network_id] then
    return nil, errors.new("IN_USE", "内置网络 " .. network_id .. " 不可删除。")
  end

  local ok, remove_err = driver.remove_network(network_id, cli_opts)
  if not ok then
    return nil, remove_err
  end

  host.app.emit("state:changed", {
    reason = "network_removed",
    engineId = engine.id,
  })

  return { ok = true, removed = true, id = network_id }, nil
end

function M.disconnect(networkId, payload)
  if type(payload) ~= "table" then
    payload = {}
  end

  local network_id = util.trim(networkId or "")
  local container_id = util.trim(payload.containerId or "")

  if network_id == "" then
    return nil, validation_error("缺少网络 ID")
  end
  if container_id == "" then
    return nil, validation_error("缺少容器 ID")
  end

  local engine, driver, cli_opts, err = online()
  if not engine then
    return nil, err
  end

  local ok, disconnect_err = driver.disconnect_network(network_id, container_id, cli_opts)
  if not ok then
    return nil, disconnect_err
  end

  host.app.emit("state:changed", {
    reason = "network_disconnected",
    engineId = engine.id,
  })

  return {
    ok = true,
    network = network_id,
    container = container_id,
  }, nil
end

return M
