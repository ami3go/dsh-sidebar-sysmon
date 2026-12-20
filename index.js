/**
 * Host half of the sidebar system monitor.
 *
 * It owns one authenticated read-only Fetch route (`GET /api/sysmon.load`) on
 * the shared Connection channel, so the browser half can poll live CPU,
 * memory, disk, and /tmp figures without registering a public web route.
 *
 * Every field is optional and live-editable from the plugin's Settings page:
 * the values are declared `.volatile()`, so a write changes the running meter
 * without restarting the entry.
 */
import z from '@deepseek-ai/schemastery'
import { readFileSync, statfsSync } from 'node:fs'
import os from 'node:os'

/** Connection must exist before the route can be registered. */
export const inject = ['connection']

const ROUTE = '/api/sysmon.load'
/** Settings namespace (the profile row id) the client page writes through. */
export const SETTINGS_NS = 'sidebar-sysmon'

/** Every field is optional: defaults apply when the profile declares nothing. */
export const Config = z.object({
  refreshMs: z.natural().min(500).max(60000).default(2000).volatile(),
  showCpu: z.boolean().default(true).volatile(),
  showMem: z.boolean().default(true).volatile(),
  showDisk: z.boolean().default(true).volatile(),
  showTmp: z.boolean().default(true).volatile(),
  diskPath: z.string().default('/').volatile(),
  tmpPath: z.string().default('/tmp').volatile(),
  warnPct: z.natural().min(1).max(99).default(60).volatile(),
  errorPct: z.natural().min(2).max(100).default(85).volatile(),
})

/**
 * Count CPUs from a Linux cpu-list string such as "0-1" or "0,2-3".
 * @param text - Contents of an online-cpu or cpuset file.
 * @returns Number of listed CPUs, or 0 when unparsable.
 */
function parseCpuList(text) {
  const value = String(text).trim()
  if (value.length === 0) return 0
  let count = 0
  for (const part of value.split(',')) {
    const [startText, endText] = part.split('-')
    const start = Number(startText)
    if (!Number.isInteger(start)) continue
    const end = endText === undefined ? start : Number(endText)
    if (!Number.isInteger(end) || end < start) continue
    count += end - start + 1
  }
  return count
}

/** Files that describe the machine/container CPU capacity on Linux. */
const CGROUP_CPU_STAT = '/sys/fs/cgroup/cpu.stat'
const CGROUP_CPU_MAX = '/sys/fs/cgroup/cpu.max'
const CGROUP_CPUSET = '/sys/fs/cgroup/cpuset.cpus.effective'
const ONLINE_CPUS = '/sys/devices/system/cpu/online'

/**
 * How many CPUs this process may use. A cgroup quota narrows the online count.
 * @returns Positive CPU capacity used to turn cpu-time deltas into percentages.
 */
function cpuCapacity() {
  let capacity = 0
  for (const path of [ONLINE_CPUS, CGROUP_CPUSET]) {
    try {
      capacity = parseCpuList(readFileSync(path, 'utf8'))
    } catch {
      // Try the next source; some containers hide these files.
    }
    if (capacity > 0) break
  }
  if (capacity <= 0) {
    capacity = typeof os.availableParallelism === 'function' ? os.availableParallelism() : 0
  }
  if (capacity <= 0) capacity = 1
  try {
    const [quota, period] = readFileSync(CGROUP_CPU_MAX, 'utf8').trim().split(/\s+/)
    if (quota !== 'max' && Number(quota) > 0 && Number(period) > 0) {
      capacity = Math.min(capacity, Number(quota) / Number(period))
    }
  } catch {
    // No quota, or a cgroup v1 host: the CPU count above still applies.
  }
  return capacity
}

/**
 * Cumulative CPU time in microseconds from the cgroup v2 usage counter.
 * @returns User + system CPU time, or null when unavailable.
 */
function readCgroupUsage() {
  try {
    const text = readFileSync(CGROUP_CPU_STAT, 'utf8')
    const match = /^usage_usec\s+(\d+)/m.exec(text)
    return match === null ? null : Number(match[1])
  } catch {
    return null
  }
}

/**
 * Snapshot the aggregate CPU counters. Node's os.cpus() reads /proc/stat,
 * which some sandboxed containers hide; fall back to cgroup usage there.
 * @returns One sample, or null when neither source is readable.
 */
function sampleCpu() {
  const cpus = os.cpus()
  if (cpus.length > 0) {
    let idle = 0
    let total = 0
    for (const cpu of cpus) {
      const times = cpu.times
      idle += times.idle
      total += times.user + times.nice + times.sys + times.irq + times.idle
    }
    return { source: 'os', idle, total, at: Date.now() }
  }
  const usage = readCgroupUsage()
  if (usage !== null) {
    return { source: 'cgroup', usage, capacity: cpuCapacity(), at: Date.now() }
  }
  return null
}

let previous = sampleCpu()
/** Last computed value, reused when two requests arrive too close together. */
let previousPercent = 0
/** A longer idle gap is re-measured instead of averaged across the idle time. */
const MAX_GAP_MS = 5000
/** A too-short gap is noise; measure a short fresh window instead. */
const MIN_GAP_MS = 400

/**
 * CPU busy percentage since the previous request.
 * @returns 0-100, rounded to one decimal.
 */
function cpuPercent() {
  const current = sampleCpu()
  if (current === null) return previousPercent
  if (previous !== null && previous.source === current.source) {
    if (current.source === 'os') {
      const totalDelta = current.total - previous.total
      const idleDelta = current.idle - previous.idle
      if (totalDelta > 0) {
        previousPercent = Math.max(0, Math.min(100, (1 - idleDelta / totalDelta) * 100))
      }
    } else {
      const elapsed = current.at - previous.at
      const usageDelta = current.usage - previous.usage
      if (elapsed > 0 && usageDelta >= 0) {
        const busySeconds = usageDelta / 1_000_000
        previousPercent = Math.max(0, Math.min(100, (busySeconds / (elapsed / 1000) / current.capacity) * 100))
      }
    }
  }
  previous = current
  return Math.round(previousPercent * 10) / 10
}

/**
 * Total and available memory in bytes.
 * Linux reports MemAvailable, which reflects reclaimable cache; other
 * platforms fall back to the Node totals.
 * @returns total and available bytes.
 */
function readMemory() {
  try {
    const text = readFileSync('/proc/meminfo', 'utf8')
    const totalKb = Number(/^MemTotal:\s+(\d+)\s+kB/m.exec(text)?.[1])
    const availableKb = Number(/^MemAvailable:\s+(\d+)\s+kB/m.exec(text)?.[1])
    if (Number.isFinite(totalKb) && Number.isFinite(availableKb) && totalKb > 0) {
      return { total: totalKb * 1024, available: availableKb * 1024 }
    }
  } catch {
    // Not Linux: fall through to the portable totals below.
  }
  return { total: os.totalmem(), available: os.freemem() }
}

/**
 * Free and total bytes of the filesystem holding `path`.
 * @param path - Existing path on the filesystem to measure.
 * @returns capacity in bytes, or null when the path cannot be measured.
 */
function readSpace(path) {
  try {
    const stats = statfsSync(path)
    const total = Number(stats.blocks) * Number(stats.bsize)
    const free = Number(stats.bavail) * Number(stats.bsize)
    if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(free)) return null
    const available = Math.max(0, Math.min(total, free))
    return {
      total,
      free: available,
      used: total - available,
      pct: Math.round(((total - available) / total) * 1000) / 10,
    }
  } catch {
    return null
  }
}

/**
 * Read the live (volatile) configuration values.
 * @param config - Resolved plugin config carrying volatile accessors.
 * @returns Plain settings object for the wire payload.
 */
function readSettings(config) {
  const read = (name, fallback) => {
    const entry = config === undefined ? undefined : config[name]
    if (entry !== null && typeof entry === 'object' && typeof entry.get === 'function') return entry.get()
    return entry === undefined ? fallback : entry
  }
  return {
    refreshMs: read('refreshMs', 2000),
    showCpu: read('showCpu', true),
    showMem: read('showMem', true),
    showDisk: read('showDisk', true),
    showTmp: read('showTmp', true),
    diskPath: read('diskPath', '/'),
    tmpPath: read('tmpPath', '/tmp'),
    warnPct: read('warnPct', 60),
    errorPct: read('errorPct', 85),
  }
}

/**
 * Build one load sample.
 * @param config - Resolved plugin config carrying volatile accessors.
 * @returns JSON-serializable CPU, memory, and disk figures for the browser half.
 */
async function sample(config) {
  const settings = readSettings(config)
  const gap = previous === null ? Number.POSITIVE_INFINITY : Date.now() - previous.at
  if (previous === null || gap > MAX_GAP_MS || gap < MIN_GAP_MS) {
    previous = sampleCpu()
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  const memory = readMemory()
  const used = Math.max(0, memory.total - memory.available)
  const diskPath = settings.diskPath.trim() || '/'
  const tmpPath = settings.tmpPath.trim() || '/tmp'
  return {
    cpu: cpuPercent(),
    mem: memory.total > 0 ? Math.round((used / memory.total) * 1000) / 10 : 0,
    total: memory.total,
    used,
    cores: os.cpus().length || cpuCapacity(),
    load1: os.loadavg()[0],
    uptime: os.uptime(),
    disk: readSpace(diskPath),
    tmp: readSpace(tmpPath) ?? readSpace(os.tmpdir()),
    settings,
    ns: SETTINGS_NS,
    at: Date.now(),
  }
}

/**
 * Register the authenticated snapshot route.
 * @param ctx - Host plugin context providing the Connection service.
 * @param config - Resolved plugin config (volatile fields read per request).
 */
export function apply(ctx, config = {}) {
  // This plugin ships its own Settings page, so no auto-generated form is needed.
  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })

  const ns = ctx.fiber?.entry?.options?.id ?? SETTINGS_NS
  ctx.connection.fetch.register({
    path: ROUTE,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async () => {
      const body = await sample(config)
      body.ns = ns
      return Response.json(body, {
        headers: { 'cache-control': 'no-store' },
      })
    },
  })
}
