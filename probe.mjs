import { createHash } from 'node:crypto'
import { release } from 'node:os'
import { join } from 'node:path'
import { catalog, selectKey } from './providers.mjs'

const statuses = {
  400: '参数或模型不支持', 401: '鉴权失败', 402: '余额不足', 403: '拒绝访问', 404: '模型或接口不存在',
  408: '请求超时', 429: '请求受限', 500: '上游内部错误', 502: '网关错误', 503: '服务暂不可用', 504: '网关超时',
}
const reasons = [
  [/no key|every key that's on/i, '没有可用于该模型的密钥'],
  [/disabled in magpie/i, '模型在喜鹊设置中已禁用'],
  [/身份验证失败|invalid[_ ]api[_ ]key/i, '鉴权失败'],
  [/接口返回了网页|with a web page/, '接口返回了网页'],
  [/insufficient[_ ](quota|balance)|余额不足/i, '可用额度不足'],
  [/no available (channel|account)|no_capacity|无可用渠道/i, '上游暂无可用渠道或账号'],
  [/model[_ ]not[_ ]found/i, '上游找不到该模型'], [/rate[_ ]limit/i, '请求触发限流'],
  [/certificate|tls/i, 'TLS 连接失败'], [/ENOTFOUND|EAI_AGAIN|no such host/i, '域名解析失败'],
  [/connect|ECONN/i, '连接失败'],
]
const sensitive = /:\/\/|www\.|[<>{}\x00-\x1f\x7f@]|authorization|bearer|cookie|api[-_ ]?key|secret|pass(word|wd)|token[=: ]|sk-[a-z0-9]|[a-z0-9_-]{32,}|(\d{1,3}\.){3}\d{1,3}/i

function failure(error, status, secrets = []) {
  const msg = typeof error === 'string' ? error.trim() : ''
  const detail = reasons.find(([pattern]) => pattern.test(msg))?.[1] || statuses[status] ||
    (status === 200 ? '响应流报错或未收到有效回复' : '请求失败')
  const result = { state: 'failed', status, detail }
  if (status && msg && !sensitive.test(msg) && !secrets.some(s => s && msg.includes(s))) {
    result.message = msg.length > 180 ? msg.slice(0, 180) + '…' : msg
  }
  return result
}

function parse(text) {
  try { return JSON.parse(text) } catch { return null }
}

function errorText(value) {
  const err = value?.response?.error ?? value?.error ?? value
  if (typeof err === 'string') return err
  return [err?.message || err?.msg, err?.code || err?.type].filter(v => typeof v === 'string').join(' · ')
}

function replyError(value) {
  if (value?.error || value?.response?.error || value?.type === 'error' || value?.type === 'response.failed' ||
      value?.status === 'failed' || value?.success === false) return errorText(value) || 'response failed'
}

// Heartbeats and response headers do not finish a probe.
function eventResult(line) {
  if (!line.startsWith('data:')) return
  const event = parse(line.slice(5))
  if (!event) return
  const error = replyError(event)
  if (error) return error
  if (event.type === 'response.completed') return ''
  if (/^(content_block_(start|delta)|response\.(output_item\.added|.+\.delta))$/.test(event.type)) return ''
  for (const { delta } of event.choices || []) {
    if (delta?.content || delta?.reasoning || delta?.reasoning_content || delta?.tool_calls) return ''
  }
}

async function answer(response, stream) {
  const { status, ok, body } = response
  const reader = body?.getReader()
  if (!reader) return { status, error: '未收到有效回复' }
  const type = (response.headers.get('content-type') || '').toLowerCase()
  const decoder = new TextDecoder()
  let errorBytes = 4096
  let events = stream || type.includes('event-stream')
  let text = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (!ok) {
        text += decoder.decode(value.subarray(0, errorBytes), { stream: true })
        errorBytes -= value.length
        if (errorBytes <= 0) break
        continue
      }
      text += decoder.decode(value, { stream: true })
      if (type.startsWith('text/html') || /^\s*<(!doctype|html|head|body)/i.test(text)) {
        return { status: 502, error: '接口返回了网页' }
      }
      // Some endpoints return one JSON document even when streaming was requested.
      if (/^\s*[\[{]/.test(text)) events = false
      if (events) {
        const lines = text.split('\n')
        text = lines.pop()
        for (const line of lines) {
          const error = eventResult(line.trim())
          if (error !== undefined) return { status, error }
        }
      }
      // Bound a single unfinished event or document, not the sum of all heartbeats.
      if (text.length > 1024 * 1024) return { status, error: '响应过长，未收到有效回复' }
    }
    text += decoder.decode()
    if (!ok) return { status, error: errorText(parse(text)) || text || '请求失败' }
    if (events) return { status, error: eventResult(text.trim()) ?? '未收到有效回复' }
    const result = parse(text)
    if (!result) return { status: 502, error: '未收到有效回复' }
    return { status, error: replyError(result) }
  } finally {
    reader.cancel().catch(() => {})
  }
}

// Use Magpie's non-secret Codex client description, with new IDs for each independent test.
function codex(directory, shape, desktop, whole) {
  const id = globalThis.Bun?.randomUUIDv7() || crypto.randomUUID()
  const headers = new Headers({ 'content-type': 'application/json', accept: whole ? 'application/json' : 'application/json, text/event-stream' })
  for (const [key, values] of Object.entries(shape.codex || {})) {
    if (/^(user-agent|version|originator|openai-beta|x-codex-(beta-features|exclude|exclude-stream-fields|installation-id))$/i.test(key)) {
      headers.set(key, values[0])
    }
  }
  if (!headers.has('user-agent')) {
    const origin = desktop ? 'Codex Desktop' : 'codex_cli_rs'
    const version = '0.180.0'
    headers.set('originator', origin)
    headers.set('version', version)
    headers.set('user-agent', origin + '/' + version + ' (Windows ' + release() + '; x86_64) ' +
      (desktop ? 'unknown (Codex Desktop; 26.1218.51556)' : 'WindowsTerminal'))
  }
  for (const key of ['session-id', 'thread-id', 'x-client-request-id']) headers.set(key, id)
  headers.set('x-codex-window-id', id + ':0')
  const meta = parse(shape['codex body']?.Client_metadata?.[0]) || {}
  const turn = crypto.randomUUID()
  for (const key of Object.keys(meta)) {
    if (/^(root_)?turn_id$/.test(key)) meta[key] = turn
    else if (!['originator', 'x-codex-installation-id'].includes(key)) delete meta[key]
  }
  const info = parse(shape.codex?.['X-Codex-Turn-Metadata']?.[0])
  if (info) {
    meta['x-codex-turn-metadata'] = JSON.stringify({ installation_id: info.installation_id, turn_id: turn, turn_started_at_unix_ms: Date.now() })
    headers.set('x-codex-turn-metadata', meta['x-codex-turn-metadata'])
  }
  meta['x-codex-installation-id'] ||= headers.get('x-codex-installation-id') || info?.installation_id || installationId(directory)
  meta.session_id = meta.thread_id = id
  meta['x-codex-window-id'] = id + ':0'
  return { headers, meta }
}

// Same stable fallback as Magpie's test_as.go on a fresh install.
function installationId(directory) {
  const bytes = createHash('sha256').update('magpie test as codex\0' + join(directory, 'client-shapes.json')).digest()
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  return [bytes.subarray(0, 4), bytes.subarray(4, 6), bytes.subarray(6, 8), bytes.subarray(8, 10), bytes.subarray(10, 16)]
    .map(part => part.toString('hex')).join('-')
}

function disabled(patterns, id, model) {
  const names = [model, id + '/' + model, model.split('/').at(-1)]
  return patterns?.some(pattern => {
    const glob = pattern.trim().split('*').map(part => part.split('?').map(RegExp.escape).join('.')).join('.*')
    const match = new RegExp('^' + glob + '$', 'iu')
    return names.some(name => match.test(name))
  })
}

// Let the installed Magpie handle its own signing, certificates and transport overrides.
async function nativeProbe(p, model, signal, secrets) {
  const { execFile } = await import('node:child_process')
  const args = ['provider', 'test', p.id, '--as', 'codex', model]
  const text = await new Promise(resolve => {
    execFile(process.env.MAGPIE_EXE, args, { windowsHide: true, signal }, (_, out) => resolve(out))
  })
  const match = /([✓✗])\s+(responses|chat)\s+(.+)/.exec(text)
  if (!match) return { state: 'failed', detail: '喜鹊原生测活失败' }
  const [, mark, protocol, answer] = match
  if (mark === '✓') return { state: 'ok', protocol, status: 200 }
  const error = answer.slice(model.length).replace(/^\s*·\s*/, '')
  if (/no answer in/i.test(error)) return { state: 'timeout', protocol, detail: '喜鹊原生测试等待超时' }
  const status = /^(\d{3}) · /.exec(error)
  return { protocol, ...failure(error.slice(status?.[0].length || 0), Number(status?.[1]) || undefined, secrets) }
}

async function probe(p, { directory, model, prefs, shape }, signal) {
  const path = p.id + '/' + model
  const own = prefs.modelIDs?.[path] || model
  if (disabled(prefs.disabledModels, p.id, model) || (model !== own && disabled(prefs.disabledModels, p.id, own))) {
    return failure('disabled in magpie')
  }
  const live = await catalog(directory, p.id)
  const cached = live.find(m => m.ID === own)
  if (p.decide && (cached?.Decides || prefs.modelAPIs?.[path] === 'decide')) return { state: 'skipped', detail: '请选择对话模型' }
  const wire = prefs.modelWires?.[path]?.replaceAll('*', model) || prefs.modelWires?.[p.id + '/*']?.replaceAll('*', own) || own
  const declared = !p.responses && /\/v1$/i.test(p.chat) && /^(gpt-|o\d)/i.test(own) &&
    (cached?.Types?.includes('responses') || cached?.APIs?.includes('responses'))
  const custom = { ...p.headers, ...prefs.modelHeaders?.[path] }
  const secrets = [p.key, ...(p.keys || []).map(k => k.key), ...Object.values(custom)]
  const proxy = prefs.modelProxies?.[path]
  if (p.clientCert || p.serverCA || p.serverPin || p.resolve || p.addresses?.length || p.keyPlan || p.keys?.some(k => k.plan) ||
      Object.keys(p.accountModelsSeen || {}).length || ['open.bigmodel.cn', 'api.z.ai'].includes(URL.parse(p.responses)?.hostname) ||
      ['bedrock', 'bedrock-mantle', 'remote-magpie', 'cloudflare-jev', 'mistral'].includes(p.preset) ||
      [proxy || p.proxy, ...Object.values(p.accountProxies || {})].some(url => /^(?:@|socks)/i.test(url))) {
    return nativeProbe(p, model, signal, secrets)
  }
  const preferred = declared ? 'responses' : p.protocol
  const key = selectKey(p, preferred, model, own, live)
  if (!key) return failure('no key')
  const request = { directory, shape, desktop: prefs.codexClient === 'desktop', wire, custom, proxy, signal }
  let result = await sendProbe(p, preferred, key, request)
  // Only an explicit protocol refusal warrants another request. 429 and 5xx are final.
  const other = preferred === 'responses' ? 'chat' : 'responses'
  const wrongAPI = /not a chat model|(?:not supported in|only supported in|use|改用) (?:the )?\/?v1\/(?:responses|chat\/completions)|unsupported_api_for_model|endpoint_not_supported|does not support this protocol|requires responses|入口协议/i
  if (p[other] && [400, 404, 405, 415, 422].includes(result.status) &&
      (wrongAPI.test(result.error) || (declared && [404, 405].includes(result.status)))) {
    const alternate = selectKey(p, other, model, own, live)
    if (alternate) result = await sendProbe(p, other, alternate, request)
  }
  const { protocol, status, error } = result
  return error ? { ...failure(error, status, secrets), protocol } : { state: 'ok', protocol, status }
}

async function sendProbe(p, protocol, key, { directory, shape, desktop, wire, custom, proxy, signal }) {
  signal.throwIfAborted()
  const base = p[protocol] || p.chat
  const { hostname: host, pathname } = new URL(base)
  const { azure } = p
  const { headers, meta } = codex(directory, shape, desktop, p.streamOff)
  if (key.key) headers.set(azure ? 'api-key' : 'authorization', azure ? key.key : 'Bearer ' + key.key)
  const responses = protocol === 'responses'
  const tokens = azure || /(^|\.)openai\.com$/i.test(host) ? 'max_completion_tokens' : 'max_tokens'
  const body = responses ? {
    model: wire, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
    max_output_tokens: 16, store: false, client_metadata: meta, prompt_cache_key: meta.session_id,
  } : { model: wire, messages: [{ role: 'user', content: 'hi' }], [tokens]: 16 }
  if (!p.streamOff) body.stream = true
  if (p.extraBody || Object.keys(custom).length) applyOverrides(headers, body, custom, p.extraBody, meta.session_id)
  const via = proxy || key.proxy || p.proxy
  const options = { method: 'POST', signal, headers, redirect: 'manual', timeout: false }
  if (via && via !== 'global' && !/^(localhost|127\.|\[::1\])/.test(host)) options.proxy = via === 'direct' ? null : via
  if (p.insecureTLS) options.tls = { rejectUnauthorized: false }
  const endpoint = responses ? '/responses' : '/chat/completions'
  const send = async url => answer(await fetch(url + endpoint, { ...options, body: JSON.stringify(body) }), body.stream)
  let result = await send(base)
  if (result.status === 400 && !responses) {
    const want = /use ['"]?(max_completion_tokens|max_tokens)/i.exec(result.error)?.[1]
    if (want && want !== tokens) {
      body[want] = body[tokens]
      delete body[tokens]
      result = await send(base)
    }
  }
  if ((result.status === 404 || result.error === '接口返回了网页') && !azure && !/\/v\d/i.test(pathname)) {
    const retry = await send(base + '/v1')
    if (!retry.error) result = retry
  }
  return { ...result, protocol }
}

function applyOverrides(headers, body, custom, extra, id) {
  const session = 'magpie-test-' + id.replaceAll('-', '').slice(-12)
  const [, modelProvider = '', modelName] = /^(?:models\/)?(?:([^/]+)\/)?(.+)$/.exec(body.model)
  const vars = { sessionId: session, threadId: session, subagentId: '', modelProvider, modelName }
  const expand = value => value.replace(/\$\{(sessionId|threadId|subagentId|modelProvider|modelName)\}/g, (_, k) => vars[k])
  for (const [name, value] of Object.entries(custom)) headers.set(name, expand(value))
  if (!extra) return
  const fields = JSON.parse(JSON.stringify(extra), (_, v) => typeof v === 'string' ? expand(v) : v)
  for (const [field, value] of Object.entries(fields)) {
    const name = field.replace(/^!/, '')
    if (['model', 'stream', 'messages', 'input', 'tools', 'instructions', 'system', 'contents', '__proto__'].includes(name)) continue
    if (!(name in body) || field.startsWith('!')) body[name] = value
  }
}

export async function check(p, context) {
  if (!p || p.blocked) return { state: 'skipped', detail: p?.blocked || '供应商已移除，请刷新列表' }
  const { seconds, signal } = context
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(), seconds * 1000)
  const started = performance.now()
  let result
  try {
    result = await probe(p, context, AbortSignal.any([signal, deadline.signal]))
  } catch (error) {
    result = failure(error.cause?.code || error.code || error.message)
  } finally {
    clearTimeout(timer)
  }
  if (deadline.signal.aborted) result = { state: 'timeout', detail: seconds + ' 秒内未收到回复' }
  result.ms = Math.max(1, Math.round(performance.now() - started))
  return result
}
