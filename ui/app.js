const byId = id => document.getElementById(id)
const token = document.querySelector('meta[name="page-token"]').content
const model = byId('model')
const seconds = byId('seconds')
const concurrency = byId('concurrency')
const tabs = [...document.querySelectorAll('[data-tab]')]
const filters = [...document.querySelectorAll('[data-result]')]
const states = {
  queued: '排队中', running: '测活中', ok: '可用',
  failed: '失败', timeout: '超时', cancelled: '已停止', skipped: '已跳过',
}
const protocols = { responses: 'Responses', chat: 'Chat', anthropic: 'Messages', gemini: 'Gemini' }
const picked = new Set()
const results = new Map()
let providers = []
let visibleIds = []
let tab = 'all'
let filter = 'all'
let viewingResults = false
let job = null
let pending = ''
let ready = false
let retryTimer
let clock
let batchId
let requestId = 0

const theme = new URLSearchParams(location.hash.slice(1)).get('theme')
if (theme) {
  const { dark, tokens } = JSON.parse(theme)
  const root = document.documentElement
  root.style.colorScheme = dark ? 'dark' : 'light'
  for (const [name, value] of Object.entries(tokens || {})) {
    root.style.setProperty('--magpie-' + name, value)
  }
}

async function api(action, data) {
  const headers = { 'X-Model-Check': token }
  const options = { headers }
  if (action === 'state') headers.Accept = 'application/x-ndjson'
  else options.signal = AbortSignal.timeout(15000)
  if (data) {
    headers['Content-Type'] = 'application/json'
    options.method = 'POST'
    options.body = JSON.stringify(data)
  }
  const response = await fetch('api/' + action, options)
  if (action === 'state' && response.ok) return response.body.pipeThrough(new TextDecoderStream())
  const result = await response.json()
  if (!response.ok) throw Error(result.error || '请重新打开模型测活页')
  return result
}

function showError(message) {
  byId('error').textContent = message
  byId('error').hidden = !message
}

function showProvider(row, provider) {
  const name = row.querySelector('.name')
  name.textContent = provider.name || provider.id
  name.title = provider.id
  row.querySelector('.off').hidden = !provider.off
  row.querySelector('.protocol').textContent = protocols[provider.protocol] || '—'
}

function makeRow(provider, index) {
  const row = byId('item').content.firstElementChild.cloneNode(true)
  showProvider(row, provider)
  const pick = row.querySelector('.pick')
  pick.id = 'pick-' + index
  row.querySelector('.provider').htmlFor = pick.id
  pick.onchange = () => {
    if (pick.checked) picked.add(provider.id)
    else picked.delete(provider.id)
    renderSelection()
  }
  row.querySelector('.one').onclick = () => start([provider.id], true)
  return { ...provider, row, pick, search: (provider.name + ' ' + provider.id).toLowerCase() }
}

function duration(ms) {
  if (ms == null) return '—'
  if (ms < 10) return '< 0.01 秒'
  return (ms / 1000).toFixed(2) + ' 秒'
}

function resultRow(check) {
  const { id, state, started } = check
  let row = results.get(id)
  if (!row) {
    row = byId('resultItem').content.firstElementChild.cloneNode(true)
    row.querySelector('.one').onclick = () => update('start', { retryOf: job.started, id })
    results.set(id, row)
  }
  if (row.dataset.state !== state || row.started !== started) {
    row.started = started
    row.dataset.state = state
    showProvider(row, check)
    row.querySelector('.state').textContent = states[state]
    row.querySelector('.time').textContent = duration(check.ms)
    const status = check.status ? 'HTTP ' + check.status : ''
    row.querySelector('.detail').textContent = [status, check.detail].filter(Boolean).join(' · ') || '—'
    row.querySelector('.message').textContent = check.message || ''
  }
  row.querySelector('.one').disabled = !!pending || job.running
  return row
}

function tick() {
  if (document.hidden) return
  for (const row of byId('resultRows').querySelectorAll('[data-state=running]')) {
    row.querySelector('.time').textContent = duration(Date.now() - row.started)
  }
}

function category(state) {
  return state === 'cancelled' || state === 'skipped' ? 'other' : state
}

function fastestFirst(a, b) {
  if (a.state === 'ok' && b.state === 'ok') return a.ms - b.ms
  return Number(b.state === 'ok') - Number(a.state === 'ok')
}

function renderResults() {
  const counts = { all: job.rows.length, running: 0, queued: 0, ok: 0, failed: 0, timeout: 0, other: 0 }
  for (const row of job.rows) counts[category(row.state)]++
  const done = counts.all - counts.running - counts.queued
  if (batchId !== job.started) {
    results.clear()
    byId('resultRows').replaceChildren()
    batchId = job.started
    const started = new Date(batchId).toLocaleTimeString('zh-CN', { hour12: false })
    byId('testedModel').textContent = job.model
    byId('batchInfo').textContent = 'Codex · ' + started + ' 开始 · 每家最多 ' + job.seconds + ' 秒'
  }
  byId('summary').textContent = pending === 'start' ? '准备复测…' :
    (job.running ? '测活中 ' : '本轮结束 ') + done + ' / ' + counts.all
  byId('meter').max = counts.all
  byId('meter').value = done
  for (const button of filters) {
    const key = button.dataset.result
    button.hidden = key === 'other' && !counts.other
    button.setAttribute('aria-pressed', key === filter)
    button.querySelector('span').textContent = counts[key]
  }
  const rows = job.rows.filter(row => filter === 'all' || category(row.state) === filter)
  if (byId('sort').value === 'fastest') rows.sort(fastestFirst)
  const list = byId('resultRows')
  for (const [i, check] of rows.entries()) {
    const row = resultRow(check)
    const current = list.children[i]
    if (row !== current) list.insertBefore(row, current || null)
  }
  while (list.children.length > rows.length) list.lastElementChild.remove()
  if (job.running) tick()
  byId('noResults').hidden = rows.length > 0
}

function renderChoices(locked) {
  const id = model.value.trim()
  const query = byId('query').value.trim().toLowerCase()
  const counts = { all: 0, on: 0, off: 0 }
  visibleIds = []
  for (const p of providers) {
    const status = p.off ? 'off' : 'on'
    const matches = p.search.includes(query)
    if (matches) {
      counts.all++
      counts[status]++
    }
    const row = p.row
    row.hidden = !matches || (tab !== 'all' && tab !== status)
    if (row.hidden) continue
    if (!p.blocked) visibleIds.push(p.id)
    p.pick.checked = picked.has(p.id)
    p.pick.disabled = locked || !!p.blocked
    row.querySelector('.one').disabled = locked || !!p.blocked || !id
    const catalog = row.querySelector('.catalog')
    if (p.blocked) catalog.textContent = p.blocked
    else if (!id) catalog.textContent = '—'
    else if (!p.models?.length) catalog.textContent = '列表为空，可直测'
    else catalog.textContent = p.models.includes(id) ? '已收录' : '未收录，可直测'
  }
  for (const button of tabs) {
    button.setAttribute('aria-pressed', button.dataset.tab === tab)
    button.querySelector('span').textContent = counts[button.dataset.tab]
  }
  const empty = byId('empty')
  empty.hidden = counts[tab] > 0
  if (!ready) empty.textContent = pending ? '正在读取供应商…' : '请刷新重试'
  else if (!providers.length) empty.textContent = '喜鹊中还没有自定义 API 供应商'
  else empty.textContent = '没有匹配的供应商，请调整筛选条件'
  byId('refresh').disabled = locked
  for (const input of [model, seconds, concurrency]) input.disabled = locked
  renderSelection(locked)
}

function renderSelection(locked = false) {
  const count = visibleIds.filter(id => picked.has(id)).length
  const hidden = picked.size - count
  byId('selected').textContent = '当前选中 ' + count + ' 家' + (hidden ? '，另有 ' + hidden + ' 家已隐藏' : '')
  byId('all').checked = count > 0 && count === visibleIds.length
  byId('all').indeterminate = count > 0 && count < visibleIds.length
  byId('all').disabled = locked || !visibleIds.length
  byId('clear').disabled = locked || !picked.size
  byId('runLabel').textContent = count ? '一键测活（' + count + '）' : '一键测活'
  byId('start').disabled = locked || !count || !model.value.trim()
  if (pending === 'start') byId('runLabel').textContent = '准备测活…'
}

function render() {
  const locked = !!pending || !!job?.running
  clearInterval(clock)
  if (viewingResults && job?.running) clock = setInterval(tick, 250)
  byId('selectionPage').hidden = viewingResults
  byId('resultsPage').hidden = !viewingResults
  byId('choose').setAttribute('aria-pressed', !viewingResults)
  byId('showResults').setAttribute('aria-pressed', viewingResults)
  byId('showResults').disabled = !job
  byId('total').textContent = job ? job.rows.length : ''
  byId('refresh').hidden = viewingResults
  byId('start').hidden = viewingResults || !!job?.running
  byId('stop').hidden = !job?.running
  byId('stop').disabled = !!pending
  if (viewingResults) renderResults()
  else renderChoices(locked)
}

function loadProviders({ providers: list, saved }) {
  providers = list.map(makeRow)
  byId('rows').replaceChildren(...providers.map(p => p.row))
  byId('models').replaceChildren()
  model.onfocus = () => {
    const models = new Set(['gpt-6.3-astra'])
    for (const p of providers) for (const id of p.models) models.add(id)
    byId('models').replaceChildren(...[...models].sort().map(id => new Option(id, id)))
    model.onfocus = null
  }
  if (!ready) {
    model.value = saved.model
    seconds.value = saved.seconds
    concurrency.value = saved.concurrency
    for (const id of saved.ids) picked.add(id)
  }
  const available = new Set(providers.filter(p => !p.blocked).map(p => p.id))
  for (const id of picked) if (!available.has(id)) picked.delete(id)
  ready = true
}

// One stream per running batch. When several updates arrive together only paint the newest.
async function watch(current) {
  let tail = ''
  for await (const chunk of await api('state')) {
    if (current !== requestId) return
    const lines = (tail + chunk).split('\n')
    tail = lines.pop()
    if (!lines.length) continue
    job = JSON.parse(lines.at(-1))
    showError('')
    if (!job) viewingResults = false
    if (!job?.running) return
    if (viewingResults) renderResults()
  }
  throw Error('测活连接中断，正在重新连接…')
}

async function update(action, data) {
  clearTimeout(retryTimer)
  const current = ++requestId
  try {
    if (action === 'state') return await watch(current)
    const request = api(action, data)
    pending = action
    showError('')
    render()
    const response = await request
    if (current !== requestId) return
    if (action === 'load') loadProviders(response)
    job = action === 'load' ? response.job : response
    if (!job) viewingResults = false
    if (action === 'start' || (action === 'load' && job?.running)) {
      viewingResults = true
      filter = 'all'
      window.scrollTo(0, 0)
    }
  } catch (error) {
    if (current !== requestId) return
    showError(error instanceof TypeError ? '连接测活服务失败，请重新打开页面' : error.message)
  } finally {
    if (current === requestId) {
      pending = ''
      render()
      if (job?.running) {
        if (byId('error').hidden) update('state')
        else retryTimer = setTimeout(() => update('state'), 2500)
      }
    }
  }
}

function start(ids, single) {
  if (pending || job?.running || !seconds.reportValidity()) return
  update('start', {
    ids, single, model: model.value.trim(), seconds: seconds.valueAsNumber,
    concurrency: Number(concurrency.value),
  })
}

for (const button of tabs) {
  button.onclick = () => {
    tab = button.dataset.tab
    render()
  }
}
for (const button of filters) {
  button.onclick = () => {
    filter = button.dataset.result
    renderResults()
  }
}
byId('choose').onclick = () => { viewingResults = false; render() }
byId('showResults').onclick = () => { viewingResults = true; render() }
byId('sort').onchange = renderResults
model.oninput = render
byId('query').oninput = render
byId('all').onchange = event => {
  for (const id of visibleIds) {
    if (event.target.checked) picked.add(id)
    else picked.delete(id)
  }
  render()
}
byId('clear').onclick = () => { picked.clear(); render() }
byId('refresh').onclick = () => update('load')
byId('start').onclick = () => start(visibleIds.filter(id => picked.has(id)), false)
byId('stop').onclick = () => update('stop', {})
update('load')
