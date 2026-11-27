-- lua/lib/errors.lua
-- 统一错误码、HTTP 状态映射与 CLI 失败分类。
-- 目标运行时：Extension-Host v0.3.x（GopherLua，Lua 5.1 语法）。

local util = require("lib.util")

local M = {}

-- ---------------------------------------------------------------------------
-- 错误码 -> HTTP 状态
-- ---------------------------------------------------------------------------

local STATUS_BY_CODE = {
  VALIDATION_ERROR = 400,
  PERMISSION_DENIED = 403,
  NOT_FOUND = 404,
  IN_USE = 409,
  CANCELLED = 499,
  NOT_IMPLEMENTED = 501,
  NETWORK_ERROR = 502,
  ENGINE_NOT_INSTALLED = 503,
  ENGINE_STOPPED = 503,
}

local ENGINE_NAMES = {
  docker = "Docker",
  podman = "Podman",
}

local INSTALL_HINTS = {
  docker = "curl -fsSL https://get.docker.com | sh",
  podman = "sudo apt-get install -y podman",
}

local STOP_HINTS = {
  docker = "sudo systemctl start docker",
  podman = "systemctl --user start podman.socket",
}

local PERMISSION_HINTS = {
  docker = "sudo usermod -aG docker $USER",
  podman = "请确认当前用户对 rootless Podman Socket 有访问权限",
}

local KIND_LABELS = {
  container = "容器",
  image = "镜像",
  network = "网络",
  volume = "存储卷",
  pod = "Pod",
  compose = "Compose 项目",
  docker = "Docker 引擎",
  podman = "Podman 引擎",
}

-- ---------------------------------------------------------------------------
-- 构造 / 序列化
-- ---------------------------------------------------------------------------

function M.new(code, message, extra)
  extra = type(extra) == "table" and extra or {}
  code = code or "UNKNOWN_ERROR"
  return {
    code = code,
    message = message or extra.message or code,
    details = extra.details,
    command = extra.command,
    status = extra.status or STATUS_BY_CODE[code] or 500,
  }
end

function M.to_response(err)
  if type(err) ~= "table" then
    err = M.new("UNKNOWN_ERROR", err == nil and "未知错误" or tostring(err))
  end

  local code = err.code or "UNKNOWN_ERROR"
  local message = err.message or code
  local status = err.status or STATUS_BY_CODE[code] or 500

  return util.json_response(status, {
    code = code,
    message = message,
    details = err.details,
    command = err.command,
    error = {
      code = code,
      message = message,
      details = err.details,
      command = err.command,
    },
  })
end

-- ---------------------------------------------------------------------------
-- 引擎状态
-- ---------------------------------------------------------------------------

local function engine_kind(kind, cmd_str)
  local s = (tostring(kind or "") .. " " .. tostring(cmd_str or "")):lower()
  if s:find("podman", 1, true) then
    return "podman"
  end
  return "docker"
end

local function engine_name(kind)
  return ENGINE_NAMES[kind] or "容器"
end

function M.engine_not_installed(kind)
  local ek = engine_kind(kind, nil)
  return M.new("ENGINE_NOT_INSTALLED", "未检测到 " .. engine_name(ek) .. " 引擎", {
    details = "安装完成后请重新检测引擎状态",
    command = INSTALL_HINTS[ek],
  })
end

function M.engine_failure(engine)
  engine = type(engine) == "table" and engine or {}
  if engine.status == "online" then
    return nil
  end

  local ek = engine_kind(engine.kind or engine.engine or engine.id, nil)
  local status = engine.status or "error"
  local details = engine.error or engine.message

  if status == "not_installed" then
    local err = M.engine_not_installed(ek)
    if err.details == nil then
      err.details = details
    end
    return err
  end

  if status == "stopped" then
    return M.new("ENGINE_STOPPED", engine_name(ek) .. " 引擎未运行", {
      details = details,
      command = STOP_HINTS[ek],
    })
  end

  if status == "permission_denied" then
    return M.new("PERMISSION_DENIED", "没有访问 " .. engine_name(ek) .. " 引擎的权限", {
      details = details,
      command = PERMISSION_HINTS[ek],
    })
  end

  return M.new("NETWORK_ERROR", engine_name(ek) .. " 引擎连接失败", {
    details = details,
    command = engine.command,
  })
end

-- ---------------------------------------------------------------------------
-- CLI 结果分类
-- ---------------------------------------------------------------------------

local function has(haystack, needle)
  return haystack:find(needle, 1, true) ~= nil
end

local function match_any(haystack, patterns)
  for _, needle in ipairs(patterns) do
    if has(haystack, needle) then
      return true
    end
  end
  return false
end

local function start_error_message(start_err)
  if type(start_err) == "table" then
    return tostring(start_err.message or start_err.error or start_err.code or "启动命令失败")
  end
  return tostring(start_err)
end

function M.classify_cli(kind, result, start_err, cmd_str)
  local ek = engine_kind(kind, cmd_str)

  -- 1. 进程未能启动
  if start_err ~= nil then
    local message = start_error_message(start_err)
    local lower = message:lower()

    if match_any(lower, { "permission denied", "operation not permitted", "eacces" }) then
      return M.new("PERMISSION_DENIED", "没有执行 " .. engine_name(ek) .. " 命令的权限", {
        details = message,
        command = cmd_str,
      })
    end

    if match_any(lower, { "no such file", "not found", "enoent" }) then
      return M.engine_not_installed(ek)
    end

    if match_any(lower, { "timeout", "timed out", "deadline exceeded" }) then
      return M.new("NETWORK_ERROR", "启动命令超时", {
        details = message,
        command = cmd_str,
      })
    end

    return M.new("NETWORK_ERROR", "无法启动命令", {
      details = message,
      command = cmd_str,
    })
  end

  if type(result) ~= "table" then
    return M.new("NETWORK_ERROR", "命令未返回结果", { command = cmd_str })
  end

  local stdout = type(result.stdout) == "string" and result.stdout or ""
  local stderr = type(result.stderr) == "string" and result.stderr or ""
  local combined = (stderr .. "\n" .. stdout):lower()
  local output = util.trim(stderr ~= "" and stderr or stdout)

  if result.timedOut == true or result.timed_out == true then
    return M.new("NETWORK_ERROR", "命令执行超时", {
      details = output ~= "" and output or nil,
      command = cmd_str,
    })
  end

  local exit_code = result.exitCode
  if exit_code == nil then
    exit_code = result.exit_code
  end
  if exit_code == nil then
    exit_code = result.code
  end

  local numeric_exit = tonumber(exit_code)
  if exit_code == nil or exit_code == 0 or (numeric_exit and numeric_exit == 0) then
    return nil
  end

  local common = {
    details = output ~= "" and output or nil,
    command = cmd_str,
  }

  -- 2. sudo 密码 / sudoers 限制
  if has(combined, "sudo:") and match_any(combined, {
    "a password is required",
    "no tty present",
    "no askpass program",
    "not in the sudoers",
    "is not allowed to execute",
    "incorrect password",
  }) then
    return M.new("PERMISSION_DENIED", "执行命令需要 sudo 权限，请配置免密 sudo 或使用 rootless 模式", common)
  end

  -- 3. Socket / 文件权限
  if match_any(combined, { "permission denied", "operation not permitted", "eacces" }) then
    return M.new("PERMISSION_DENIED", "没有访问容器引擎 Socket 的权限", common)
  end

  -- 4. 守护进程未运行 / Socket 缺失
  if match_any(combined, {
    "cannot connect to the docker daemon",
    "docker daemon is not running",
    "is the docker daemon running",
    "cannot connect to podman",
    "unable to connect to podman",
    "podman.socket",
    "connection refused",
  }) or (has(combined, "no such file or directory") and has(combined, ".sock")) then
    return M.new("ENGINE_STOPPED", engine_name(ek) .. " 引擎未运行或 Socket 不可用", common)
  end

  -- 5. 资源不存在
  if match_any(combined, {
    "no such container",
    "no such image",
    "no such network",
    "no such volume",
    "no such pod",
    "no such object",
    "not found",
    "unable to find",
    "does not exist",
  }) then
    return M.new("NOT_FOUND", "未找到" .. (KIND_LABELS[kind] or "目标资源"), common)
  end

  -- 6. 资源仍被占用
  if match_any(combined, {
    "is in use",
    "in use by",
    "is running",
    "running container",
    "container is running",
    "cannot remove a running container",
    "must stop the container",
    "stop the container before",
    "predefined network",
    "has active endpoints",
    "cannot remove network",
  }) then
    return M.new("IN_USE", "资源正在使用中，无法执行该操作", common)
  end

  -- 7. 重名 / 参数非法 / 端口冲突
  if match_any(combined, {
    "already in use",
    "already allocated",
    "already exists",
    "duplicate",
    "conflict",
    "invalid",
    "bad parameter",
    "requires exactly",
    "unknown flag",
    "no such option",
    "unrecognized",
    "bind for",
    "port is already",
  }) then
    return M.new("VALIDATION_ERROR", "参数校验失败", common)
  end

  -- 8. 连接中断 / 超时
  if match_any(combined, {
    "eof",
    "timeout",
    "timed out",
    "context deadline exceeded",
    "connection reset",
    "broken pipe",
  }) then
    return M.new("NETWORK_ERROR", "与容器引擎通信中断或超时", common)
  end

  -- 9. 兜底
  return M.new("COMMAND_FAILED", "命令执行失败", {
    details = output ~= "" and output or ("exit code " .. tostring(exit_code)),
    command = cmd_str,
  })
end

return M
