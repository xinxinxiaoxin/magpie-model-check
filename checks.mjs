import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const binary = fileURLToPath(new URL('./bin/model-check.exe', import.meta.url))
const execute = promisify(execFile)
const defaults = { model: 'gpt-6.3-astra', seconds: 60, concurrency: 1, ids: [] }

function settings(input) {
  const { model, seconds, concurrency, ids } = input
  if (typeof model !== 'string' || !model.trim() || /[\x00-\x1f]/.test(model) || Buffer.byteLength(model) > 256) {
    throw Error('请填写有效的模型 ID')
  }
  if (!Number.isInteger(seconds) || seconds < 5 || seconds > 180) throw Error('等待时间请填 5 到 180 的整数')
  if (![1, 2, 3].includes(concurrency)) throw Error('同时测活的供应商最多 3 家')
  if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) throw Error('请选择供应商')
  return { model: model.trim(), seconds, concurrency, ids: [...new Set(ids)] }
}

export function createChecks(directory) {
  const folder = join(directory, 'model-check')
  const file = join(folder, 'preferences.json')
  const env = { ...process.env, XDG_CONFIG_HOME: dirname(directory) }
  // The plugin host moves the inherited proxy variables under MAGPIE_* for Bun.
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']) {
    if (env['MAGPIE_' + name]) env[name] = env['MAGPIE_' + name]
  }
  let saved = defaults
  if (existsSync(file)) {
    try { saved = settings(JSON.parse(readFileSync(file, 'utf8'))) } catch { saved = defaults }
  }
  let job = null
  let controller = null
  let starting = false

  async function invoke(args, timeout, signal) {
    const { stdout } = await execute(binary, args, {
      env, windowsHide: true, timeout, signal, maxBuffer: 8 * 1024 * 1024,
    })
    return JSON.parse(stdout)
  }

  async function providers() {
    try {
      return await invoke(['list'], 10000)
    } catch {
      if (!existsSync(binary)) throw Error('缺少 bin/model-check.exe，请使用完整的 Windows 插件目录')
      throw Error('读取喜鹊供应商失败，请检查本地配置或刷新重试')
    }
  }

  async function worker(batch, signal) {
    while (!signal.aborted) {
      const row = batch.rows.find(item => item.state === 'queued')
      if (!row) return
      row.state = 'running'
      row.started = Date.now()
      try {
        const result = await invoke(['check', row.id, batch.model, String(batch.seconds)], (batch.seconds + 8) * 1000, signal)
        Object.assign(row, result)
      } catch {
        if (!signal.aborted) {
          row.state = 'failed'
          row.detail = '本地测活程序执行失败'
        }
      }
      if (signal.aborted) {
        row.state = 'cancelled'
        row.ms = Date.now() - row.started
        delete row.detail
      }
    }
  }

  async function start(input) {
    if (controller || starting) throw Error('已有测活任务在运行')
    const retry = input.retryOf != null
    if (retry && (!job || input.retryOf !== job.started || !job.rows.some(row => row.id === input.id))) {
      throw Error('测活批次已变化，请刷新后重试')
    }
    const config = retry ? { ...job, ids: [input.id] } : settings(input)
    if (!config.ids.length) throw Error('请先勾选供应商')
    starting = true
    try {
      const all = await providers()
      // A cached model list is only a hint. The supplier answers the actual test.
      const rows = all.filter(p => config.ids.includes(p.id) && !p.blocked)
        .map(({ id, name, off, protocol }) => ({ id, name, off, protocol, state: 'queued' }))
      if (rows.length !== config.ids.length) throw Error('供应商配置已变化，请刷新后重新选择')
      if (!retry && !input.single) {
        try {
          mkdirSync(folder, { recursive: true })
          writeFileSync(file + '.tmp', JSON.stringify(config))
          renameSync(file + '.tmp', file)
        } catch {
          throw Error('保存测活选择失败，请检查喜鹊配置目录')
        }
        saved = config
      }
      if (retry) {
        job.rows = job.rows.map(row => row.id === input.id ? rows[0] : row)
      } else {
        job = {
          model: config.model, seconds: config.seconds, concurrency: config.concurrency,
          started: Date.now(), rows,
        }
      }
      const batch = job
      batch.running = true
      controller = new AbortController()
      const { signal } = controller
      const count = Math.min(config.concurrency, rows.length)
      Promise.all(Array.from({ length: count }, () => worker(batch, signal))).finally(() => {
        batch.running = false
        controller = null
      })
      return batch
    } finally {
      starting = false
    }
  }

  function stop() {
    if (controller) {
      for (const row of job.rows) {
        if (row.state === 'queued') row.state = 'cancelled'
      }
      controller.abort()
    }
    return job
  }

  return {
    async load() { return { providers: await providers(), saved, job } },
    state: () => job, start, stop,
  }
}
