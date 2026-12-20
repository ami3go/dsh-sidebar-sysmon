import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { accessSync, constants, existsSync } from 'node:fs'
import os from 'node:os'

const CGROUP_CPU_STAT = '/sys/fs/cgroup/cpu.stat'

function isReadable(path) {
  try {
    accessSync(path, constants.R_OK)
    return true
  } catch {
    return false
  }
}

const HAS_CGROUP_CPU =
  process.platform === 'linux' && existsSync(CGROUP_CPU_STAT) && isReadable(CGROUP_CPU_STAT)

function mount(apply) {
  const routes = new Map()
  apply(
    {
      fiber: { entry: { options: { id: 'sidebar-sysmon' } } },
      inject: () => {},
      connection: {
        fetch: {
          register(route) {
            routes.set(route.path, route)
          },
        },
      },
    },
    {},
  )
  return routes.get('/api/sysmon.load')
}

test(
  'falls back to cgroup CPU usage when os.cpus() is empty',
  {
    timeout: 10_000,
    skip: HAS_CGROUP_CPU ? false : 'root cgroup v2 cpu.stat is unavailable',
  },
  async () => {
    const { mock } = await import('node:test')
    // Import the Host half only after the mock so its module-level CPU sample
    // takes the cgroup path, as it does on hosts with the procfs subset=pid.
    mock.method(os, 'cpus', () => [])

    // Consume CPU in another process so the cgroup usage counter advances
    // during the route's own measurement window.
    const burner = spawn(
      process.execPath,
      ['-e', 'const end = Date.now() + 2000; while (Date.now() < end) {}'],
      { stdio: 'ignore' },
    )
    const burnerExited = new Promise((resolve) => burner.once('exit', resolve))

    try {
      const { apply } = await import('../index.js')
      const route = mount(apply)
      assert.ok(route, 'the host half registers /api/sysmon.load')

      await new Promise((resolve) => setTimeout(resolve, 150))
      const response = await route.fetch(new Request('http://dsh.test/api/sysmon.load'))
      const sample = await response.json()

      assert.equal(typeof sample.cpu, 'number')
      assert.ok(sample.cpu > 0, `cgroup usage produced CPU ${sample.cpu}%`)
      assert.ok(sample.cpu <= 100, `cgroup CPU ${sample.cpu}% is bounded`)
      assert.ok(sample.cores >= 1, 'CPU capacity replaces the empty core list')
    } finally {
      if (burner.exitCode === null && burner.signalCode === null) burner.kill()
      await burnerExited
      mock.restoreAll()
    }
  },
)
