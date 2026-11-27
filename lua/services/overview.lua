-- lua/services/overview.lua
-- 概览快照：容器 / 镜像 / 网络 / 卷计数、资源采样与磁盘占用。

local util = require("lib.util")
local metrics = require("lib.metrics")
local common = require("engines.common")
local detect = require("engines.detect")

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

local function volume_is_unused(volume, used)
  if volume.unused ~= nil then
    return util.parse_bool(volume.unused)
  end
  if type(volume.containers) == "table" then
    return #volume.containers == 0
  end
  local name = volume.name
  if type(name) == "string" and name ~= "" then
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

function M.get_overview(options)
  options = options or {}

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

  local images = driver.list_images(cli_opts) or {}
  local networks = driver.list_networks(cli_opts) or {}
  local volumes = driver.list_volumes(cli_opts) or {}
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

  local images_total, images_dangling, images_size, images_dangling_size = image_totals(images)
  local used_volumes = used_volume_names(containers)
  local volumes_total, volumes_unused, volumes_size, volumes_unused_size = volume_totals(volumes, used_volumes)
  local compose_running, compose_total = compose_counts(containers)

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

  local cpu_total = 0
  local mem_used = 0
  for i = 1, #running do
    cpu_total = cpu_total + (tonumber(running[i].cpuPercent) or 0)
    mem_used = mem_used + (tonumber(running[i].memUsedBytes) or 0)
  end

  local cpu_cores = tonumber(engine.cpuCores) or 0
  if cpu_cores <= 0 then
    cpu_cores = 1
  end
  local mem_total_bytes = tonumber(engine.memTotalBytes) or 0
  if mem_total_bytes < 0 then
    mem_total_bytes = 0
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
    resources = {
      cpuPercent = cpu_percent,
      cpuCores = cpu_cores,
      memUsedBytes = mem_used,
      memTotalBytes = mem_total_bytes,
      history = history,
      topContainers = top_containers,
    },
    disk = disk,
    attentionContainers = attention,
  }, nil
end

return M
