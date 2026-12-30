import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

export async function readConfig(directory, name) {
  try {
    const text = await readFile(join(directory, name + '.json'), 'utf8')
    return JSON.parse(text.replace(/^\uFEFF/, '')) || {}
  } catch (error) {
    if (error.code === 'ENOENT') return {}
    throw Error('读取喜鹊本地配置失败，请检查后刷新重试')
  }
}

// Only the cached model list is optional. Never refresh a provider over the network.
export async function catalog(directory, id) {
  if (!id || /[\\/:]/.test(id)) return []
  const cache = basename(directory) === 'data' ? join(directory, 'cache')
    : join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'magpie')
  try {
    const { models = [] } = await readConfig(join(cache, 'models'), id)
    for (const model of models) model.ID ??= model.id
    return models.filter(m => m.ID && !m.Draws && !m.Films && !m.Serves)
  } catch { return [] }
}

function off(item) {
  return !!item.off && (!item.offUntil || Date.parse(item.offUntil) > Date.now())
}

function base(value) {
  if (!value) return ''
  const url = value.trim().replace(/\/+$/, '').replace(/\/(?:chat\/completions|responses)$/i, '')
  return url && !url.includes('://') ? 'https://' + url : url
}

function localHost(host) {
  if (host === 'localhost' || host.endsWith('.local') || host === '[::1]') return true
  if (host.startsWith('[')) return /^\[f[cd]|^\[fe[89ab]/i.test(host)
  const [a, b] = host.split('.').map(Number)
  return a === 10 || a === 127 || host === '0.0.0.0' || (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
}

function blocked(p, host) {
  if (!p.protocol || ['google-vertex', 'clinepass', 'kilo'].includes(p.preset) ||
      /(^|\.)(opencode\.ai|cline\.bot)$|^api\.(kilo|kilocode)\.ai$/.test(host)) {
    return '喜鹊不支持以 Codex 身份测试'
  }
  if (!p.key && !p.accessKeyID && !localHost(host) &&
      !['ollama', 'lmstudio', 'omlx', 'mlx-serve', 'llamacpp', 'strata', 'magnitude'].includes(p.preset)) {
    return '供应商尚未配置完成'
  }
}

export async function listProviders(directory) {
  const { providers, order } = await readConfig(directory, 'providers')
  const rank = new Map(order?.map((id, i) => [id, i]))
  const list = []
  for (const p of providers || []) {
    if (!(p.chat || p.responses || p.anthropic || p.gemini || p.decide || p.preset === 'google-vertex')) continue
    p.id = p.id.trim().toLowerCase()
    p.key = p.key?.trim()
    p.chat = base(p.chat)
    p.responses = base(p.responses)
    const host = URL.parse(p.responses || p.chat)?.hostname || ''
    p.azure = p.preset === 'azure' || /\.(openai|cognitiveservices|services\.ai)\.azure\.com$/i.test(host)
    if (p.azure && host.endsWith('.azure.com')) p.chat = p.responses = 'https://' + host + '/openai/v1'
    if (p.preset === 'mistral') p.responses = ''
    p.off = off(p)
    p.protocol = p.responses ? 'responses' : p.chat ? 'chat' : ''
    p.blocked = blocked(p, host)
    list.push(p)
  }
  return list.sort((a, b) => (rank.get(a.id) ?? rank.size) - (rank.get(b.id) ?? rank.size))
}

// Only these public fields can reach the page or the in-memory result history.
export function summary({ id, name, off, protocol, blocked }) {
  return { id, name: name || id, off, protocol, blocked }
}

export function selectKey(p, protocol, model, own, live) {
  if (!p.keys?.length && !p.keyProtocol && !p.accountModels && !p.accountAdded && !p.accountProxies) return { key: p.key }
  const keys = [{ key: p.key, protocol: p.keyProtocol }, ...(p.keys || [])]
  const available = []
  const listed = live.find(m => m.ID === own)?.Keys
  const includes = ids => ids?.includes(model) || ids?.includes(own)
  const addedOnly = p.accountAdded && Object.values(p.accountAdded).some(includes) &&
    !includes(p.models) && !live.some(m => m.ID === own)
  for (const k of keys) {
    if (off(k) || !k.key) continue
    // Magpie indexes per-key model choices and proxies by the first five SHA-256 bytes.
    const ref = createHash('sha256').update(k.key).digest('hex').slice(0, 10)
    const allowed = p.accountModels?.[ref]
    if (!includes(p.accountAdded?.[ref]) && (addedOnly || (allowed?.length && !includes(allowed)))) continue
    const unlisted = listed?.length && !listed.includes(ref) && live.some(m => m.Keys?.includes(ref))
    available.push({ key: k.key, protocol: k.protocol, proxy: p.accountProxies?.[ref], unlisted })
  }
  const eligible = available.some(k => !k.unlisted) ? available.filter(k => !k.unlisted) : available
  return eligible.find(k => k.protocol === protocol) || eligible.find(k => !k.protocol)
}
