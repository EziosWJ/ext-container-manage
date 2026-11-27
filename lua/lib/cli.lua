-- cli.lua — docker/podman command resolution and process execution helpers.
local errors = require("lib.errors")

local M = {}

local function quote_arg(value)
  local text = tostring(value)
  if text == "" or text:find("%s") then
    text = text:gsub("\\", "\\\\"):gsub('"', '\\"')
    return '"' .. text .. '"'
  end
  return text
end

function M.format_cmd(program, args)
  local parts = { tostring(program or "") }
  if type(args) == "table" then
    for i = 1, #args do
      parts[#parts + 1] = quote_arg(args[i])
    end
  end
  return table.concat(parts, " ")
end

function M.resolve_command(kind, args, opts)
  opts = opts or {}
  local bin = opts.bin or (kind == "podman" and "podman" or "docker")

  local cmd_args = {}
  if type(args) == "table" then
    for i = 1, #args do
      cmd_args[i] = args[i]
    end
  end

  local env = nil
  if type(opts.env) == "table" then
    env = {}
    for key, value in pairs(opts.env) do
      env[key] = value
    end
  end

  local socket = opts.socket
  if type(socket) == "string" and socket ~= "" then
    if socket:sub(1, 1) == "/" then
      socket = "unix://" .. socket
    end
    if kind == "podman" then
      if not env then env = {} end
      env.CONTAINER_HOST = socket
    else
      local with_socket = { "-H", socket }
      for i = 1, #cmd_args do
        with_socket[#with_socket + 1] = cmd_args[i]
      end
      cmd_args = with_socket
    end
  end

  local program
  local final_args
  if opts.useSudo == true and kind == "docker" then
    program = "sudo"
    final_args = { "-n", "--", bin }
    for i = 1, #cmd_args do
      final_args[#final_args + 1] = cmd_args[i]
    end
  else
    program = bin
    final_args = cmd_args
  end

  return program, final_args, env
end

function M.exec(kind, args, opts)
  opts = opts or {}
  local program, final_args, env = M.resolve_command(kind, args, opts)
  local cmd_str = M.format_cmd(program, final_args)

  -- Never wrap host.process.exec in pcall: it must be able to yield the coroutine.
  local result, start_err = host.process.exec(program, final_args, {
    timeoutMs = opts.timeoutMs or 15000,
    maxOutputBytes = opts.maxOutputBytes or (2 * 1024 * 1024),
    cwd = opts.cwd,
    stdin = opts.stdin,
    env = env,
  })

  if not result then
    return nil, errors.classify_cli(kind, nil, start_err, cmd_str), cmd_str
  end
  if result.timedOut or (result.exitCode ~= 0 and not opts.allowNonZero) then
    return result, errors.classify_cli(kind, result, nil, cmd_str), cmd_str
  end
  return result, nil, cmd_str
end

function M.spawn(kind, args, opts)
  opts = opts or {}
  local program, final_args, env = M.resolve_command(kind, args, opts)
  local cmd_str = M.format_cmd(program, final_args)

  local handle, start_err = host.process.spawn(program, final_args, {
    cwd = opts.cwd,
    env = env,
    stdin = opts.stdin,
    timeoutMs = opts.timeoutMs,
    onStdout = opts.onStdout,
    onStderr = opts.onStderr,
    onExit = opts.onExit,
  })

  if not handle then
    return nil, errors.classify_cli(kind, nil, start_err, cmd_str), cmd_str
  end
  return handle, nil, cmd_str
end

return M
