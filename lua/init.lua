-- lua/init.lua
-- 容器管理扩展入口：注册 HTTP 路由、SQLite 初始化与生命周期钩子。
-- 目标运行时：Extension-Host v0.3.x（GopherLua，Lua 5.1 语法）。
--
-- 重要：Extension-Host v0.3.x 的 HTTP 处理器运行在每请求协程上，
-- host.process.exec 只有不处于 pcall / xpcall 帧内时才能挂起协程。
-- 因此路由处理器必须直接调用服务函数（local data, err = svc.fn(...)），
-- 绝不能写成 pcall(svc.fn, ...) 的形式。

local util = require("lib.util")
local errors = require("lib.errors")
local store = require("lib.store")
local streams = require("lib.streams")
require("lib.metrics")
local detect = require("engines.detect")

local settings_svc = require("services.settings")
local overview_svc = require("services.overview")
local containers_svc = require("services.containers")
local images_svc = require("services.images")
local networks_svc = require("services.networks")
local volumes_svc = require("services.volumes")
local compose_svc = require("services.compose")

-- ---------------------------------------------------------------------------
-- 通用响应辅助
-- ---------------------------------------------------------------------------

-- 服务层统一返回 data, err；err 为 nil 时输出 200 JSON。
local function respond(data, err)
  if err ~= nil then
    return errors.to_response(err)
  end
  return util.json_response(200, data)
end

-- 解析 JSON 请求体；空请求体视为 {}。
-- util.decode_json_body 内部只对 host.json.decode 做 pcall（不会挂起协程），
-- 与路由处理器里禁止包裹 pcall 的规则无关。
local function decode_body(request)
  local body, err = util.decode_json_body(request)
  if err then
    return nil, errors.new("VALIDATION_ERROR", err)
  end
  return body
end

-- DELETE 请求同时接受可选的 JSON 请求体和查询参数；查询参数优先。
local function request_options(request, keys)
  local options = {}

  local body, err = util.decode_json_body(request)
  if err then
    return nil, errors.new("VALIDATION_ERROR", err)
  end
  if type(body) == "table" then
    for key, value in pairs(body) do
      options[key] = value
    end
  end

  local query = request.query
  if type(query) == "table" then
    for i = 1, #keys do
      local key = keys[i]
      if query[key] ~= nil then
        options[key] = query[key]
      end
    end
  end

  return options, nil
end

-- Phase 2 / 3 列表占位：引擎在线时返回空数组，离线时返回真实错误，
-- 便于前端进入对应的错误状态视图。
local function empty_list()
  local _, _, _, err = detect.require_online()
  if err then
    return errors.to_response(err)
  end
  return util.json_response(200, util.array())
end

-- Phase 2 / 3 写操作 / 详情 / 流式占位。
local function not_implemented()
  return errors.to_response(errors.new("NOT_IMPLEMENTED", "该功能将在后续阶段实现"))
end

-- ---------------------------------------------------------------------------
-- 持久化初始化
-- ---------------------------------------------------------------------------

-- 加载时建表，保证任何 HTTP 请求到达前表已存在；store.init() 是幂等的。
store.init()

-- ---------------------------------------------------------------------------
-- Phase 1：引擎
-- ---------------------------------------------------------------------------

host.app.route("GET", "/engines/context", function()
  return respond(settings_svc.get_engine_context())
end)

host.app.route("GET", "/engines", function()
  return respond(settings_svc.list_engines())
end)

host.app.route("POST", "/engines/detect", function()
  return respond(settings_svc.detect_engines())
end)

host.app.route("POST", "/engines/test", function(request)
  local body, err = decode_body(request)
  if err then
    return errors.to_response(err)
  end
  return respond(settings_svc.test_connection(body))
end)

host.app.route("POST", "/engines/test-sudo", function()
  return respond(settings_svc.test_sudo())
end)

host.app.route("POST", "/engines/{id}/switch", function(request)
  return respond(settings_svc.switch_engine(request.params.id))
end)

-- ---------------------------------------------------------------------------
-- Phase 1：概览
-- ---------------------------------------------------------------------------

host.app.route("GET", "/overview", function(request)
  local query = request.query
  return respond(overview_svc.get_overview({
    refresh = util.parse_bool(query and query.refresh),
    fast = util.parse_bool(query and query.fast),
  }))
end)

host.app.route("GET", "/overview/resources", function()
  return respond(overview_svc.get_resources())
end)

host.app.route("GET", "/overview/disk", function(request)
  local query = request.query
  return respond(overview_svc.get_disk({
    refresh = util.parse_bool(query and query.refresh),
  }))
end)

-- ---------------------------------------------------------------------------
-- Phase 1：容器
-- ---------------------------------------------------------------------------

host.app.route("GET", "/containers", function()
  return respond(containers_svc.list())
end)

host.app.route("POST", "/containers", function(request)
  local body, err = decode_body(request)
  if err then
    return errors.to_response(err)
  end
  return respond(containers_svc.create(body))
end)

host.app.route("POST", "/containers/batch-action", function(request)
  local body, err = decode_body(request)
  if err then
    return errors.to_response(err)
  end
  return respond(containers_svc.batch_action(body.ids, body.action))
end)

host.app.route("POST", "/containers/prune", function()
  return respond(containers_svc.prune())
end)

host.app.route("GET", "/containers/{id}", function(request)
  return respond(containers_svc.get(request.params.id))
end)

host.app.route("POST", "/containers/{id}/action", function(request)
  local body, err = decode_body(request)
  if err then
    return errors.to_response(err)
  end
  return respond(containers_svc.action(request.params.id, body.action))
end)

host.app.route("DELETE", "/containers/{id}", function(request)
  local options, err = request_options(request, { "force", "removeVolumes" })
  if err then
    return errors.to_response(err)
  end
  return respond(containers_svc.remove(request.params.id, options))
end)

host.app.route("GET", "/containers/{id}/stats", function(request)
  return respond(containers_svc.stats(request.params.id))
end)

host.app.route("GET", "/containers/{id}/logs", function(request)
  local query = request.query or {}
  return respond(containers_svc.logs(request.params.id, {
    tail = query.tail,
    timestamps = query.timestamps,
    search = query.search,
  }))
end)

host.app.route("POST", "/containers/{id}/exec", function(request)
  local body, err = decode_body(request)
  if err then
    return errors.to_response(err)
  end
  return respond(containers_svc.exec(request.params.id, body))
end)

-- ---------------------------------------------------------------------------
-- Phase 1：流（日志跟随）
-- ---------------------------------------------------------------------------

host.app.route("POST", "/streams/logs/start", function(request)
  local body, err = decode_body(request)
  if err then
    return errors.to_response(err)
  end
  return respond(containers_svc.start_log_stream(body))
end)

host.app.route("POST", "/streams/{streamId}/stop", function(request)
  return respond(containers_svc.stop_stream(request.params.streamId))
end)

-- ---------------------------------------------------------------------------
-- Phase 1：镜像
-- ---------------------------------------------------------------------------

host.app.route("GET", "/images", function()
  return respond(images_svc.list())
end)

host.app.route("POST", "/images/tag", function(request)
  local body, err = decode_body(request)
  if err then
    return errors.to_response(err)
  end
  return respond(images_svc.tag(body))
end)

host.app.route("POST", "/images/untag", function(request)
  local body, err = decode_body(request)
  if err then
    return errors.to_response(err)
  end
  return respond(images_svc.untag(body))
end)

host.app.route("POST", "/images/remove", function(request)
  local body, err = decode_body(request)
  if err then
    return errors.to_response(err)
  end
  return respond(images_svc.remove(body))
end)

host.app.route("POST", "/images/prune", function(request)
  local body, err = decode_body(request)
  if err then
    return errors.to_response(err)
  end
  return respond(images_svc.prune(body))
end)

-- ---------------------------------------------------------------------------
-- Phase 1：网络
-- ---------------------------------------------------------------------------

host.app.route("GET", "/networks", function()
  return respond(networks_svc.list())
end)

host.app.route("POST", "/networks", function(request)
  local body, err = decode_body(request)
  if err then
    return errors.to_response(err)
  end
  return respond(networks_svc.create(body))
end)

host.app.route("GET", "/networks/{id}", function(request)
  return respond(networks_svc.get(request.params.id))
end)

host.app.route("DELETE", "/networks/{id}", function(request)
  return respond(networks_svc.remove(request.params.id))
end)

host.app.route("POST", "/networks/{id}/disconnect", function(request)
  local body, err = decode_body(request)
  if err then
    return errors.to_response(err)
  end
  return respond(networks_svc.disconnect(request.params.id, body))
end)

-- ---------------------------------------------------------------------------
-- Phase 1：存储卷
-- ---------------------------------------------------------------------------

host.app.route("GET", "/volumes", function()
  return respond(volumes_svc.list())
end)

host.app.route("POST", "/volumes", function(request)
  local body, err = decode_body(request)
  if err then
    return errors.to_response(err)
  end
  return respond(volumes_svc.create(body))
end)

host.app.route("POST", "/volumes/prune", function()
  return respond(volumes_svc.prune())
end)

host.app.route("GET", "/volumes/{name}", function(request)
  return respond(volumes_svc.get(request.params.name))
end)

host.app.route("DELETE", "/volumes/{name}", function(request)
  local options, err = request_options(request, { "force" })
  if err then
    return errors.to_response(err)
  end
  return respond(volumes_svc.remove(request.params.name, options))
end)

-- ---------------------------------------------------------------------------
-- Phase 1：设置
-- ---------------------------------------------------------------------------

host.app.route("GET", "/settings", function()
  return respond(settings_svc.get_settings())
end)

host.app.route("POST", "/settings", function(request)
  local body, err = decode_body(request)
  if err then
    return errors.to_response(err)
  end
  return respond(settings_svc.save_settings(body))
end)

-- ---------------------------------------------------------------------------
-- Phase 2：Compose 项目
-- ---------------------------------------------------------------------------

host.app.route("GET", "/compose", function()
  return respond(compose_svc.list())
end)

host.app.route("POST", "/compose", function(request)
  local body, err = decode_body(request)
  if err then
    return errors.to_response(err)
  end
  return respond(compose_svc.create(body))
end)

-- 精确路径优先于 /compose/{name}，分组注册以保证可读性。
host.app.route("POST", "/compose/import", function(request)
  local body, err = decode_body(request)
  if err then
    return errors.to_response(err)
  end
  return respond(compose_svc.import_project(body))
end)

host.app.route("GET", "/compose/{name}", function(request)
  return respond(compose_svc.get(request.params.name))
end)

host.app.route("PUT", "/compose/{name}/files", function(request)
  local body, err = decode_body(request)
  if err then
    return errors.to_response(err)
  end
  return respond(compose_svc.save_files(request.params.name, body))
end)

host.app.route("POST", "/compose/{name}/validate", function(request)
  local body, err = decode_body(request)
  if err then
    return errors.to_response(err)
  end
  return respond(compose_svc.validate(request.params.name, body))
end)

-- ---------------------------------------------------------------------------
-- Phase 2：流式操作（Compose 动作 / 镜像拉取）
-- ---------------------------------------------------------------------------

host.app.route("POST", "/streams/compose/start", function(request)
  local body, err = decode_body(request)
  if err then
    return errors.to_response(err)
  end
  return respond(compose_svc.start_action_stream(body))
end)

host.app.route("POST", "/streams/images/pull", function(request)
  local body, err = decode_body(request)
  if err then
    return errors.to_response(err)
  end
  return respond(images_svc.start_pull_stream(body))
end)

-- ---------------------------------------------------------------------------
-- Phase 3：占位列表（在线返回空数组，离线返回真实错误）
-- ---------------------------------------------------------------------------

host.app.route("GET", "/pods", function()
  return empty_list()
end)

host.app.route("GET", "/quadlets", function()
  return empty_list()
end)

-- ---------------------------------------------------------------------------
-- Phase 3：占位写操作 / 详情（501）
-- ---------------------------------------------------------------------------

-- Pods（Phase 3）
host.app.route("POST", "/pods", function()
  return not_implemented()
end)

host.app.route("GET", "/pods/{id}", function()
  return not_implemented()
end)

host.app.route("POST", "/pods/{id}/action", function()
  return not_implemented()
end)

host.app.route("DELETE", "/pods/{id}", function()
  return not_implemented()
end)

-- Quadlet（Phase 3）
host.app.route("PUT", "/quadlets/{filename}", function()
  return not_implemented()
end)

host.app.route("POST", "/quadlets/reload", function()
  return not_implemented()
end)

host.app.route("POST", "/quadlets/{filename}/action", function()
  return not_implemented()
end)

host.app.route("DELETE", "/quadlets/{filename}", function()
  return not_implemented()
end)

-- 镜像仓库（Phase 3）
host.app.route("POST", "/registries", function()
  return not_implemented()
end)

host.app.route("DELETE", "/registries/{id}", function()
  return not_implemented()
end)

host.app.route("POST", "/registries/{id}/test", function()
  return not_implemented()
end)

-- ---------------------------------------------------------------------------
-- 生命周期
-- ---------------------------------------------------------------------------

host.app.on("start", function()
  -- 幂等：与加载时的调用共同保证表在首个请求前已存在。
  store.init()
end)

host.app.on("stop", function()
  streams.stop_all(2000)
end)

host.app.on("subscribers", function(count)
  -- 没有浏览器订阅者时，日志跟随流没有接收方，立即回收。
  if (tonumber(count) or 0) == 0 then
    streams.stop_by_kind("logs", 2000)
  end
end)
