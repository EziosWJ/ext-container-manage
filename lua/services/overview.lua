-- lua/services/overview.lua
-- 概览快照：容器 / 镜像 / 网络 / 卷计数、资源采样与磁盘占用。

local util = require("lib.util")
local metrics = require("lib.metrics")
local store = require("lib.store")
local common = require("engines.common")
local detect = require("engines.detect")
local compose_svc = require("services.compose")

local M = {}

local STOPPED_STATES = {
  exited = true,
  created = true,
  dead = true,
}

local function is_running(container)
  return container.state == "running"
end

local function is_stopped(container)
  return STOPPED_STATES[container.state] == true
end

local function is_unhealthy(container)
  return container.state == "running" and container.health == "unhealthy"
end

local function count_keys(set)
  local count = 0
  for _ in pairs(set) do
    count = count + 1
  end
  return count
end

local function compose_counts(containers)
  local projects = {}
  local running_projects = {}
  for i = 1, #containers do
    local container = containers[i]
    local project = container.composeProject
    if type(project) == "string" and project ~= "" then
      projects[project] = true
      if is_running(container) then
        running_projects[project] = true
      end
    end
  end
  return count_keys(running_projects), count_keys(projects)
end

local function image_is_dangling(image)
  if image.dangling ~= nil then
    return util.parse_bool(image.dangling)
  end
  return type(image.repoTags) == "table" and #image.repoTags == 0
end

local function image_totals(images)
  local total, dangling, size, dangling_size = 0, 0, 0, 0
  for i = 1, #images do
    local image = images[i]
    local bytes = tonumber(image.sizeBytes) or 0
    total = total + 1
    size = size + bytes
    if image_is_dangling(image) then
      dangling = dangling + 1
      dangling_size = dangling_size + bytes
    end
  end
  return total, dangling, size, dangling_size
end

local function used_volume_names(containers)
  local used = {}
  for i = 1, #containers do
    local mounts = containers[i].mounts
    if type(mounts) == "table" then
      for j = 1, #mounts do
        local mount = mounts[j]
        if type(mount) == "table" and (mount.type == nil or mount.type == "volume") then
          local name = mount.name or mount.source or mount.Name or mount.Source
          if type(name) == "string" and name ~= "" then
            used[name] = true
          end
        end
      end
    end
  end
  return used
end

local function with_light(cli_opts)
  local light_opts = {}
  if type(cli_opts) == "table" then
    for key, value in pairs(cli_opts) do
      light_opts[key] = value
    end
  end
  light_opts.light = true
  return light_opts
end

local function volume_is_unused(volume, used)
  local name = volume.name
  if type(used) == "table" and type(name) == "string" and name ~= "" and used[name] == true then
    return false
  end
  if type(volume.containers) == "table" and #volume.containers > 0 then
    return false
  end
  if volume.unused ~= nil then
    return util.parse_bool(volume.unused)
  end
  if type(volume.containers) == "table" then
    return #volume.containers == 0
  end
  if type(used) == "table" and type(name) == "string" and name ~= "" then
    return used[name] ~= true
  end
  return false
end

local function volume_totals(volumes, used)
  local total, unused, size, unused_size = 0, 0, 0, 0
  for i = 1, #volumes do
    local volume = volumes[i]
    local bytes = tonumber(volume.sizeBytes) or 0
    total = total + 1
    size = size + bytes
    if volume_is_unused(volume, used) then
      unused = unused + 1
      unused_size = unused_size + bytes
    end
  end
  return total, unused, size, unused_size
end

-- 统计结果按完整 ID、短 ID、名称建立索引，依次查找以兼容不同引擎。
local function stats_for(stats_map, container)
  local id = container.id
  if type(id) == "string" and stats_map[id] then
    return stats_map[id]
  end

  local short_id = container.shortId
  if type(short_id) == "string" and stats_map[short_id] then
    return stats_map[short_id]
  end

  local name = container.name
  if type(name) == "string" and stats_map[name] then
    return stats_map[name]
  end

  return nil
end

local function merge_stats(container, stat)
  if type(stat) == "table" then
    container.cpuPercent = tonumber(stat.cpuPercent) or 0
    container.memUsedBytes = tonumber(stat.memUsedBytes) or 0
    container.memLimitBytes = tonumber(stat.memLimitBytes) or 0
    container.memPercent = tonumber(stat.memPercent)
  end

  container.cpuPercent = tonumber(container.cpuPercent) or 0
  container.memUsedBytes = tonumber(container.memUsedBytes) or 0
  container.memLimitBytes = tonumber(container.memLimitBytes) or 0
  if container.memPercent == nil then
    if container.memLimitBytes > 0 then
      container.memPercent = util.round1((container.memUsedBytes / container.memLimitBytes) * 100)
    else
      container.memPercent = 0
    end
  end
end

local function fallback_disk(stats)
  local breakdown = util.array({
    {
      key = "images",
      label = "镜像",
      sizeBytes = stats.imagesSizeBytes,
      reclaimableBytes = stats.imagesDanglingBytes,
      count = stats.imagesTotal,
    },
    {
      key = "volumes",
      label = "存储卷",
      sizeBytes = stats.volumesSizeBytes,
      reclaimableBytes = stats.volumesUnusedBytes,
      count = stats.volumesTotal,
    },
  })

  return {
    totalBytes = stats.imagesSizeBytes + stats.volumesSizeBytes,
    reclaimableBytes = stats.imagesDanglingBytes + stats.volumesUnusedBytes,
    breakdown = breakdown,
  }
end

local function df_volumes_unused(disk)
  if type(disk) ~= "table" or type(disk.breakdown) ~= "table" then
    return nil
  end
  for i = 1, #disk.breakdown do
    local entry = disk.breakdown[i]
    if type(entry) == "table" and entry.key == "volumes" and entry.activeCount ~= nil then
      local total = math.floor(tonumber(entry.count) or 0)
      local active = math.floor(tonumber(entry.activeCount) or 0)
      return math.max(0, total - active)
    end
  end
  return nil
end

local function disk_with_pending(disk, pending)
  local out = {
    totalBytes = tonumber(disk.totalBytes) or 0,
    reclaimableBytes = tonumber(disk.reclaimableBytes) or 0,
    breakdown = disk.breakdown or util.array(),
    pending = pending == true,
  }
  if not out.pending then
    local unused = df_volumes_unused(disk)
    if unused ~= nil then
      out.volumesUnused = unused
    end
  end
  return out
end

local function engine_capacity(engine)
  local cpu_cores = tonumber(engine.cpuCores) or 0
  if cpu_cores <= 0 then
    cpu_cores = 1
  end
  local mem_total_bytes = tonumber(engine.memTotalBytes) or 0
  if mem_total_bytes < 0 then
    mem_total_bytes = 0
  end
  return cpu_cores, mem_total_bytes
end

local function copy_top_containers(items)
  local list = util.array()
  if type(items) == "table" then
    for i = 1, #items do
      local item = items[i]
      list[#list + 1] = {
        id = item.id,
        name = item.name,
        image = item.image,
        cpuPercent = tonumber(item.cpuPercent) or 0,
        memUsedBytes = tonumber(item.memUsedBytes) or 0,
        memLimitBytes = tonumber(item.memLimitBytes) or 0,
        state = item.state,
      }
    end
  end
  return list
end

local function collect_live_resources(engine, driver, cli_opts, running)
  local cpu_cores, mem_total_bytes = engine_capacity(engine)

  local stats_map
  if #running > 0 then
    stats_map = driver.list_stats(cli_opts)
  end
  for i = 1, #running do
    local container = running[i]
    local stat = nil
    if type(stats_map) == "table" then
      stat = stats_for(stats_map, container)
    end
    merge_stats(container, stat)
  end

  local cpu_total = 0
  local mem_used = 0
  for i = 1, #running do
    cpu_total = cpu_total + (tonumber(running[i].cpuPercent) or 0)
    mem_used = mem_used + (tonumber(running[i].memUsedBytes) or 0)
  end

  local cpu_percent = math.min(100, util.round1(cpu_total / cpu_cores))
  local mem_percent = 0
  if mem_total_bytes > 0 then
    mem_percent = math.min(100, util.round1((mem_used / mem_total_bytes) * 100))
  end

  local history = metrics.record(engine.id, cpu_percent, mem_percent)

  local sorted_running = {}
  for i = 1, #running do
    sorted_running[i] = running[i]
  end
  table.sort(sorted_running, function(a, b)
    return (tonumber(a.cpuPercent) or 0) > (tonumber(b.cpuPercent) or 0)
  end)

  local top_containers = util.array()
  local top_limit = math.min(#sorted_running, 5)
  for i = 1, top_limit do
    local container = sorted_running[i]
    top_containers[#top_containers + 1] = {
      id = container.id,
      name = container.name,
      image = container.image,
      cpuPercent = tonumber(container.cpuPercent) or 0,
      memUsedBytes = tonumber(container.memUsedBytes) or 0,
      memLimitBytes = tonumber(container.memLimitBytes) or 0,
      state = (container.health == "unhealthy" and "unhealthy") or container.state,
    }
  end

  metrics.set_last_stats(engine.id, {
    cpuPercent = cpu_percent,
    cpuCores = cpu_cores,
    memUsedBytes = mem_used,
    memTotalBytes = mem_total_bytes,
    topContainers = copy_top_containers(top_containers),
  })

  return {
    cpuPercent = cpu_percent,
    cpuCores = cpu_cores,
    memUsedBytes = mem_used,
    memTotalBytes = mem_total_bytes,
    history = history,
    topContainers = top_containers,
    pending = false,
  }
end

function M.get_overview(options)
  options = options or {}
  local fast = util.parse_bool(options.fast)
  local refresh = util.parse_bool(options.refresh)

  local engine, driver, cli_opts, err = detect.require_online()
  if err then
    return nil, err
  end

  local containers, container_err = driver.list_containers(cli_opts)
  if container_err then
    return nil, container_err
  end
  if type(containers) ~= "table" then
    containers = {}
  end

  local light_opts = with_light(cli_opts)
  local images = driver.list_images(light_opts) or {}
  local networks = driver.list_networks(light_opts) or {}
  local volumes = driver.list_volumes(light_opts) or {}
  if type(images) ~= "table" then images = {} end
  if type(networks) ~= "table" then networks = {} end
  if type(volumes) ~= "table" then volumes = {} end

  local running = {}
  for i = 1, #containers do
    local container = containers[i]
    if is_running(container) then
      running[#running + 1] = container
    end
  end

  local images_total, images_dangling, images_size, images_dangling_size = image_totals(images)
  local used_volumes = used_volume_names(containers)
  local volumes_total, volumes_unused, volumes_size, volumes_unused_size = volume_totals(volumes, used_volumes)
  -- 已落盘的 Compose 项目（包括当前无容器、处于停止状态的项目）也应计入总数。
  -- count_summary 内部会通过 cli.exec 执行 compose ls，因此这里必须直接调用，
  -- 绝不能包裹 pcall / xpcall，否则会破坏宿主 HTTP 协程的挂起能力。
  local settings = store.get_settings() or {}
  local compose_opts = {}
  if type(cli_opts) == "table" then
    for key, value in pairs(cli_opts) do
      compose_opts[key] = value
    end
  end
  compose_opts.composeBinary = settings.composeBinary

  local compose_running, compose_total = compose_svc.count_summary(
    engine,
    driver,
    compose_opts,
    settings,
    containers
  )
  if compose_running == nil or compose_total == nil then
    compose_running, compose_total = compose_counts(containers)
  end

  local stopped = 0
  local unhealthy = 0
  for i = 1, #containers do
    local container = containers[i]
    if is_stopped(container) then
      stopped = stopped + 1
    end
    if is_unhealthy(container) then
      unhealthy = unhealthy + 1
    end
  end

  local counts = common.zero_counts()
  counts.containersRunning = #running
  counts.containersStopped = stopped
  counts.containersUnhealthy = unhealthy
  counts.containersTotal = #containers
  counts.composeRunning = compose_running
  counts.composeTotal = compose_total
  counts.imagesTotal = images_total
  counts.imagesDangling = images_dangling
  counts.imagesSizeBytes = images_size
  counts.networksTotal = #networks
  counts.volumesTotal = volumes_total
  counts.volumesUnused = volumes_unused
  counts.podsRunning = 0
  counts.podsTotal = 0
  counts.quadletsTotal = 0

  local resources
  if fast then
    local cpu_cores, mem_total_bytes = engine_capacity(engine)
    if #running == 0 then
      resources = {
        cpuPercent = 0,
        cpuCores = cpu_cores,
        memUsedBytes = 0,
        memTotalBytes = mem_total_bytes,
        history = metrics.history(engine.id),
        topContainers = util.array(),
        pending = false,
      }
    else
      local cached_stats = metrics.get_last_stats(engine.id)
      if type(cached_stats) == "table" then
        resources = {
          cpuPercent = tonumber(cached_stats.cpuPercent) or 0,
          cpuCores = tonumber(cached_stats.cpuCores) or cpu_cores,
          memUsedBytes = tonumber(cached_stats.memUsedBytes) or 0,
          memTotalBytes = tonumber(cached_stats.memTotalBytes) or mem_total_bytes,
          history = metrics.history(engine.id),
          topContainers = copy_top_containers(cached_stats.topContainers),
          pending = true,
        }
      else
        resources = {
          cpuPercent = 0,
          cpuCores = cpu_cores,
          memUsedBytes = 0,
          memTotalBytes = mem_total_bytes,
          history = metrics.history(engine.id),
          topContainers = util.array(),
          pending = true,
        }
      end
    end
  else
    resources = collect_live_resources(engine, driver, cli_opts, running)
  end

  if refresh then
    metrics.invalidate_df(engine.id)
  end

  local cached_df = metrics.get_df(engine.id, 60)
  local disk
  if cached_df then
    disk = disk_with_pending(cached_df, false)
  elseif fast then
    disk = disk_with_pending(fallback_disk({
      imagesTotal = images_total,
      imagesSizeBytes = images_size,
      imagesDanglingBytes = images_dangling_size,
      volumesTotal = volumes_total,
      volumesSizeBytes = volumes_size,
      volumesUnusedBytes = volumes_unused_size,
    }), true)
  else
    local fetched, df_err = driver.system_df(cli_opts)
    if type(fetched) == "table" and not df_err then
      metrics.set_df(engine.id, fetched)
      disk = disk_with_pending(fetched, false)
    else
      disk = disk_with_pending(fallback_disk({
        imagesTotal = images_total,
        imagesSizeBytes = images_size,
        imagesDanglingBytes = images_dangling_size,
        volumesTotal = volumes_total,
        volumesSizeBytes = volumes_size,
        volumesUnusedBytes = volumes_unused_size,
      }), false)
    end
  end

  if not disk.pending and disk.volumesUnused ~= nil then
    counts.volumesUnused = disk.volumesUnused
  end

  local attention = util.array()
  for i = 1, #containers do
    local container = containers[i]
    local state = container.state
    local exit_code = container.exitCode
    if is_unhealthy(container)
      or (state == "exited" and exit_code ~= nil and exit_code ~= 0)
      or state == "restarting"
      or state == "dead" then
      attention[#attention + 1] = container
    end
  end

  local engine_snap = {}
  for key, value in pairs(engine) do
    engine_snap[key] = value
  end
  engine_snap.containerCount = counts.containersTotal
  engine_snap.containerRunning = counts.containersRunning
  engine_snap.imageCount = counts.imagesTotal
  engine_snap.composeCount = counts.composeTotal
  engine_snap.active = true
  engine_snap.online = true

  return {
    engine = engine_snap,
    counts = counts,
    resources = resources,
    disk = disk,
    attentionContainers = attention,
  }, nil
end

function M.get_resources()
  local engine, driver, cli_opts, err = detect.require_online()
  if err then
    return nil, err
  end

  local containers, container_err = driver.list_containers(cli_opts)
  if container_err then
    return nil, container_err
  end
  if type(containers) ~= "table" then
    containers = {}
  end

  local running = {}
  for i = 1, #containers do
    local container = containers[i]
    if is_running(container) then
      running[#running + 1] = container
    end
  end

  return collect_live_resources(engine, driver, cli_opts, running), nil
end

function M.get_disk(options)
  options = options or {}

  local engine, driver, cli_opts, err = detect.require_online()
  if err then
    return nil, err
  end

  if util.parse_bool(options.refresh) then
    metrics.invalidate_df(engine.id)
  end

  local disk = metrics.get_df(engine.id, 60)
  if not disk then
    local fetched, df_err = driver.system_df(cli_opts)
    if type(fetched) == "table" and not df_err then
      metrics.set_df(engine.id, fetched)
      disk = fetched
    else
      local light_opts = with_light(cli_opts)
      local images = driver.list_images(light_opts) or {}
      local volumes = driver.list_volumes(light_opts) or {}
      if type(images) ~= "table" then images = {} end
      if type(volumes) ~= "table" then volumes = {} end
      local images_total, _, images_size, images_dangling_size = image_totals(images)
      local volumes_total, _, volumes_size, volumes_unused_size = volume_totals(volumes, {})
      disk = fallback_disk({
        imagesTotal = images_total,
        imagesSizeBytes = images_size,
        imagesDanglingBytes = images_dangling_size,
        volumesTotal = volumes_total,
        volumesSizeBytes = volumes_size,
        volumesUnusedBytes = volumes_unused_size,
      })
    end
  end

  return disk_with_pending(disk, false), nil
end

return M
