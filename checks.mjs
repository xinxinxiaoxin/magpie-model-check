import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { catalog, listProviders, readConfig, summary } from './providers.mjs'
import { check } from './probe.mjs'

function settings({ model, seconds, concurrency, ids }) {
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
  let saved
  let job = null
  let controller
  const listeners = new Set()

  function changed() {
    for (const notify of listeners) notify()
  }

  // A page opened mid-batch gets the latest snapshot before subsequent changes.
  function stream() {
    let output
    function notify() {
      output.enqueue(Buffer.from(JSON.stringify(job) + '\n'))
      if (!job?.running) {
        listeners.delete(notify)
        output.close()
      }
    }
    return new ReadableStream({
      start(controller) {
        output = controller
        listeners.add(notify)
        notify()
      },
      cancel() { listeners.delete(notify) },
    })
  }

  async function load() {
    if (!saved) {
      try { saved = settings(JSON.parse(await readFile(file, 'utf8'))) }
      catch { saved = { model: 'gpt-6.3-astra', seconds: 60, concurrency: 1, ids: [] } }
    }
    const all = await listProviders(directory)
    const providers = await Promise.all(all.map(async p => {
      const models = (await catalog(directory, p.id)).map(m => m.ID)
      const ids = new Set([...(p.models || []), ...(models.length ? models : p.pickedFrom || [])])
      return { ...summary(p), models: [...ids].sort() }
    }))
    return { providers, saved, job }
  }

  async function start(input) {
    if (controller) throw Error('已有测活任务在运行')
    const retry = input.retryOf != null
    const index = retry && job?.rows.findIndex(row => row.id === input.id)
    if (retry && (!job || input.retryOf !== job.started || index < 0)) {
      throw Error('测活批次已变化，请刷新后重试')
    }
    const config = retry ? { ...job, ids: [input.id] } : settings(input)
    const ids = new Set(config.ids)
    if (!ids.size) throw Error('请先勾选供应商')
    controller = new AbortController()
    const { signal } = controller
    try {
      const [all, prefs, shape] = await Promise.all([
        listProviders(directory), readConfig(directory, 'settings'),
        readConfig(directory, 'client-shapes').catch(() => ({})),
      ])
      const selected = all.filter(p => ids.has(p.id) && !p.blocked)
      if (selected.length !== ids.size) throw Error('供应商配置已变化，请刷新后重新选择')
      const preferences = !retry && !input.single && JSON.stringify(config)
      if (preferences && JSON.stringify(saved) !== preferences) {
        try {
          await mkdir(folder, { recursive: true })
          await writeFile(file + '.tmp', preferences)
          await rename(file + '.tmp', file)
        } catch {
          throw Error('保存测活选择失败，请检查喜鹊配置目录')
        }
        saved = config
      }
      signal.throwIfAborted()
      const rows = selected.map(p => ({ ...summary(p), state: 'queued' }))
      if (retry) job.rows[index] = rows[0]
      else job = { model: config.model, seconds: config.seconds, concurrency: config.concurrency, started: Date.now(), rows }
      job.running = true
      const queue = rows.entries()
      const context = { directory, prefs, shape, signal, model: config.model, seconds: config.seconds }
      let remaining = rows.length
      async function worker() {
        for (const [index, row] of queue) {
          if (signal.aborted) return
          row.state = 'running'
          row.started = Date.now()
          changed()
          let provider = selected[index]
          let current = context
          // Queued requests must observe edits to providers and per-model settings.
          if (index >= config.concurrency) {
            try {
              const [fresh, prefs] = await Promise.all([listProviders(directory), readConfig(directory, 'settings')])
              provider = fresh.find(p => p.id === row.id)
              if (provider) Object.assign(row, summary(provider))
              current = { ...context, prefs }
            } catch {
              provider = { blocked: '无法读取最新配置，请刷新后复测' }
            }
          }
          if (signal.aborted) return
          const result = await check(provider, current)
          if (signal.aborted) return
          Object.assign(row, result)
          remaining--
        }
        if (remaining) changed()
      }
      Promise.all(Array.from({ length: Math.min(rows.length, config.concurrency) }, worker)).finally(() => {
        job.running = false
        controller = null
        changed()
      })
      return job
    } catch (error) {
      controller = null
      throw error
    }
  }

  function stop() {
    controller?.abort()
    for (const row of job?.rows || []) {
      if (row.state === 'running') row.ms = Date.now() - row.started
      if (row.state === 'queued' || row.state === 'running') row.state = 'cancelled'
    }
    return job
  }

  return { load, state: () => job, stream, start, stop }
}
