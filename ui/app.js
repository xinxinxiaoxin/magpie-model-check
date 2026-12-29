const byId = id => document.getElementById(id)
const token = document.querySelector('meta[name="page-token"]').content
const model = byId('model')
const seconds = byId('seconds')
const concurrency = byId('concurrency')
const listedOnly = byId('listedOnly')
const tabs = [...document.querySelectorAll('[data-tab]')]
const states = {
  untested: '未测', queued: '排队中', running: '测活中', ok: '可用',
  failed: '失败', timeout: '超时', cancelled: '已停止', skipped: '已跳过',
}
const protocols = { responses: 'Responses', chat: 'Chat', anthropic: 'Messages', gemini: 'Gemini' }
const picked = new Set()
let providers = []
let visibleIds = []
let tab = 'all'
let job = null
let pending = ''
let ready = false
let timer
let requestId = 0
const results = new Map()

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
  const options = { headers, signal: AbortSignal.timeout(15000) }
  if (data) {
    headers['Content-Type'] = 'application/json'
    options.method = 'POST'
    options.body = JSON.stringify(data)
  }
  const response = await fetch('api/' + action, options)
  const result = await response.json()
  if (!response.ok) throw Error(result.error || '请重新打开模型测活页')
  return result
}

function showError(message) {
  byId('error').textContent = message
  byId('error').hidden = !message
}

function makeRow(provider, index) {
  const row = byId('item').content.firstElementChild.cloneNode(true)
  const pick = row.querySelector('.pick')
  pick.id = 'pick-' + index
  row.querySelector('.provider').htmlFor = pick.id
  row.querySelector('.name').textContent = provider.name || provider.id
  row.querySelector('.name').title = provider.id
  row.querySelector('.off').hidden = !provider.off
  pick.onchange = () => {
    if (pick.checked) picked.add(provider.id)
    else picked.delete(provider.id)
    render()
  }
  row.querySelector('.one').onclick = () => start([provider.id], true)
  return { ...provider, row, pick }
}

function progress(batch) {
  if (pending === 'start') {
    byId('progress').hidden = false
    byId('summary').textContent = '正在核对供应商配置…'
    byId('meter').removeAttribute('value')
    return
  }
  byId('progress').hidden = !batch
  if (!batch) return
  const counts = {}
  for (const { state } of batch.rows) counts[state] = (counts[state] || 0) + 1
  const total = batch.rows.length
  const done = total - (counts.running || 0) - (counts.queued || 0)
  const title = document.createElement('strong')
  title.textContent = (batch.running ? '测活中 ' : '本轮结束 ') + done + ' / ' + total
  const summary = byId('summary')
  summary.replaceChildren(title)
  for (const state of ['ok', 'failed', 'timeout', 'cancelled', 'skipped']) {
    if (!counts[state]) continue
    const value = document.createElement('span')
    value.dataset.state = state
    value.textContent = states[state] + ' ' + counts[state]
    summary.append(value)
  }
  byId('meter').max = total
  byId('meter').value = done
}

function render() {
  const id = model.value.trim()
  const batch = job?.model === id ? job : null
  const locked = !!pending || !!job?.running
  const query = byId('query').value.trim().toLowerCase()
  const result = byId('result').value
  const counts = { all: 0, on: 0, off: 0 }
  visibleIds = []
  progress(batch)
  for (const p of providers) {
    const check = batch && results.get(p.id)
    const state = check?.state || (p.blocked ? 'skipped' : 'untested')
    const listed = p.models?.includes(id)
    const status = p.off ? 'off' : 'on'
    const matches = (!listedOnly.checked || listed) && (result === 'all' || state === result) &&
      (p.name + ' ' + p.id).toLowerCase().includes(query)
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
    row.querySelector('.missing').hidden = !id || listed
    row.querySelector('.one').disabled = locked || !!p.blocked || !id
    row.querySelector('.protocol').textContent = protocols[check?.protocol || p.protocol] || '—'
    row.querySelector('.outcome').dataset.state = state
    row.querySelector('.state').textContent = states[state]
    row.querySelector('.detail').textContent = check?.detail || p.blocked || ''
    const ms = state === 'running' ? Date.now() - check.started : check?.ms
    row.querySelector('.time').textContent = ms == null ? '—' : (Math.max(0, ms) / 1000).toFixed(1) + ' 秒'
  }
  for (const button of tabs) {
    button.setAttribute('aria-pressed', button.dataset.tab === tab)
    button.querySelector('span').textContent = counts[button.dataset.tab]
  }
  const empty = byId('empty')
  empty.hidden = counts[tab] > 0
  if (!ready) empty.textContent = pending ? '正在读取供应商…' : '请刷新重试'
  else if (!providers.length) empty.textContent = '喜鹊中还没有自定义 API 供应商'
  else if (!id) empty.textContent = '请选择或输入模型 ID'
  else empty.textContent = listedOnly.checked ? '没有匹配的供应商，可取消「仅显示已收录该模型的供应商」或调整筛选' : '没有匹配的供应商，请调整筛选条件'

  const count = visibleIds.filter(id => picked.has(id)).length
  const hidden = picked.size - count
  byId('selected').textContent = '当前选中 ' + count + ' 家' + (hidden ? '，另有 ' + hidden + ' 家已隐藏' : '')
  byId('all').checked = count > 0 && count === visibleIds.length
  byId('all').indeterminate = count > 0 && count < visibleIds.length
  byId('all').disabled = locked || !visibleIds.length
  byId('clear').disabled = locked || !picked.size
  byId('runLabel').textContent = count ? '一键测活（' + count + '）' : '一键测活'
  byId('start').disabled = locked || !count || !id
  byId('start').hidden = !!job?.running
  byId('stop').hidden = !job?.running
  byId('stop').disabled = !!pending
  byId('refresh').disabled = locked
  for (const input of [model, seconds, concurrency, listedOnly]) input.disabled = locked
}

function loadProviders({ providers: list, saved }) {
  providers = list.map(makeRow)
  byId('rows').replaceChildren(...providers.map(p => p.row))
  const models = new Set(providers.flatMap(p => p.models || []))
  byId('models').replaceChildren(...[...models].sort().map(id => new Option(id, id)))
  if (!ready) {
    model.value = saved.model
    seconds.value = saved.seconds
    concurrency.value = saved.concurrency
    listedOnly.checked = saved.listedOnly
    for (const id of saved.ids) picked.add(id)
  }
  const available = new Set(providers.filter(p => !p.blocked).map(p => p.id))
  for (const id of picked) if (!available.has(id)) picked.delete(id)
  ready = true
}

// A delayed poll must never replace a stop response.
async function update(action, data) {
  clearTimeout(timer)
  const current = ++requestId
  if (action !== 'state') {
    pending = action
    showError('')
    render()
  }
  try {
    const response = await api(action, data)
    if (current !== requestId) return
    if (action === 'load') loadProviders(response)
    const next = action === 'load' ? response.job : response
    if (job?.model !== next?.model || (action === 'start' && !data.single)) results.clear()
    job = next
    for (const row of job?.rows || []) results.set(row.id, row)
    if (action === 'start') byId('result').value = 'all'
    if (action === 'load' && job?.running) {
      model.value = job.model
      seconds.value = job.seconds
      concurrency.value = job.concurrency
      listedOnly.checked = job.listedOnly
    }
    showError('')
  } catch (error) {
    if (current !== requestId) return
    showError(error instanceof TypeError ? '连接测活服务失败，请重新打开页面' : error.message)
  } finally {
    if (current === requestId) {
      pending = ''
      render()
      if (job?.running) timer = setTimeout(() => update('state'), byId('error').hidden ? 500 : 2500)
    }
  }
}

function start(ids, single) {
  if (pending || job?.running || !seconds.reportValidity()) return
  update('start', {
    ids, single, model: model.value.trim(), seconds: seconds.valueAsNumber,
    concurrency: Number(concurrency.value), listedOnly: listedOnly.checked,
  })
}

for (const button of tabs) {
  button.onclick = () => {
    tab = button.dataset.tab
    render()
  }
}
model.oninput = () => {
  byId('result').value = 'all'
  render()
}
byId('query').oninput = render
byId('result').onchange = render
listedOnly.onchange = render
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
