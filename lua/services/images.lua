-- lua/services/images.lua
-- 镜像服务：列表、打标签、删除标签、删除与清理。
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

local function strip_sha(value)
  if type(value) ~= "string" then
    value = tostring(value or "")
  end
  return (value:gsub("^sha256:", ""))
end

-- 完整 ID、短 ID 与 sha256: 前缀都可以命中同一镜像。
local function id_matches(image_id, wanted)
  local full = strip_sha(image_id)
  local want = strip_sha(wanted)
  if full == "" or want == "" then
    return false
  end
  if full == want then
    return true
  end
  return #want >= 4 and full:sub(1, #want) == want
end

local function tag_matches(repo_tags, wanted)
  if type(repo_tags) ~= "table" or type(wanted) ~= "string" or wanted == "" then
    return false
  end
  for i = 1, #repo_tags do
    if repo_tags[i] == wanted then
      return true
    end
  end
  return false
end

local function find_image(images, id, repo_tag)
  if type(images) ~= "table" then
    return nil
  end

  for i = 1, #images do
    local image = images[i]
    if type(image) == "table"
      and (id_matches(image.id, id) or tag_matches(image.repoTags, repo_tag)) then
      return image
    end
  end

  return nil
end

-- 形如 repository[:port]/path:tag，禁止空白与控制字符。
local function is_valid_repo_tag(value)
  if type(value) ~= "string" or value == "" then
    return false
  end
  if value:find("%c") ~= nil then
    return false
  end
  return value:match("^[A-Za-z0-9][A-Za-z0-9_.%-/:]*:%S+$") ~= nil
end

-- ---------------------------------------------------------------------------
-- 列表
-- ---------------------------------------------------------------------------

function M.list()
  local engine, driver, cli_opts, err = online()
  if not engine then
    return nil, err
  end

  local images, list_err = driver.list_images(cli_opts)
  if list_err then
    return nil, list_err
  end
  if type(images) ~= "table" then
    return util.array(), nil
  end

  return images, nil
end

-- ---------------------------------------------------------------------------
-- 标签
-- ---------------------------------------------------------------------------

function M.tag(payload)
  if type(payload) ~= "table" then
    payload = {}
  end

  local id = util.trim(payload.id or "")
  local new_repo_tag = util.trim(payload.newRepoTag or "")

  if id == "" then
    return nil, validation_error("缺少镜像 ID")
  end
  if new_repo_tag == "" then
    return nil, validation_error("缺少新镜像标签")
  end
  if not is_valid_repo_tag(new_repo_tag) then
    return nil, validation_error("镜像标签格式不合法，应形如 repository:tag")
  end

  local engine, driver, cli_opts, err = online()
  if not engine then
    return nil, err
  end

  local ok, tag_err = driver.tag_image(id, new_repo_tag, cli_opts)
  if not ok then
    return nil, tag_err
  end

  host.app.emit("state:changed", {
    reason = "image_tagged",
    engineId = engine.id,
  })

  -- 尽力返回打标签后的最新镜像；读取失败时退回最小结果。
  local images, list_err = driver.list_images(cli_opts)
  if not list_err then
    local updated = find_image(images, id, new_repo_tag)
    if updated then
      return updated, nil
    end
  end

  return { id = id, repoTags = util.array({ new_repo_tag }) }, nil
end

function M.untag(payload)
  if type(payload) ~= "table" then
    payload = {}
  end

  local id = util.trim(payload.id or "")
  local repo_tag = util.trim(payload.repoTag or "")

  if repo_tag == "" then
    return nil, validation_error("缺少镜像标签")
  end

  local engine, driver, cli_opts, err = online()
  if not engine then
    return nil, err
  end

  local ok, untag_err = driver.untag_image(repo_tag, cli_opts)
  if not ok then
    return nil, untag_err
  end

  metrics.invalidate_df(engine.id)
  host.app.emit("state:changed", {
    reason = "image_untagged",
    engineId = engine.id,
  })

  -- 若镜像仍保留其它标签则返回剩余镜像，否则说明镜像已被移除。
  local images, list_err = driver.list_images(cli_opts)
  if not list_err then
    local remaining = find_image(images, id, nil)
    if remaining then
      return remaining, nil
    end
  end

  return { ok = true, removed = true, id = id, repoTag = repo_tag }, nil
end

-- ---------------------------------------------------------------------------
-- 删除 / 清理
-- ---------------------------------------------------------------------------

function M.remove(payload)
  if type(payload) ~= "table" then
    payload = {}
  end

  local id = util.trim(payload.id or "")
  local force = util.parse_bool(payload.force)

  if id == "" then
    return nil, validation_error("缺少镜像 ID")
  end

  local engine, driver, cli_opts, err = online()
  if not engine then
    return nil, err
  end

  local ok, remove_err = driver.remove_image(id, { force = force }, cli_opts)
  if not ok then
    return nil, remove_err
  end

  metrics.invalidate_df(engine.id)
  host.app.emit("state:changed", {
    reason = "image_removed",
    engineId = engine.id,
  })

  return { ok = true, removed = true, id = id }, nil
end

function M.prune(payload)
  if type(payload) ~= "table" then
    payload = {}
  end

  local all_unused = util.parse_bool(payload.allUnused)

  local engine, driver, cli_opts, err = online()
  if not engine then
    return nil, err
  end

  local res, prune_err = driver.prune_images({ allUnused = all_unused }, cli_opts)
  if prune_err or not res then
    return nil, prune_err
  end

  metrics.invalidate_df(engine.id)
  host.app.emit("state:changed", {
    reason = "images_pruned",
    engineId = engine.id,
  })

  return res, nil
end

return M
