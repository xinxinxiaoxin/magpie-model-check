import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createChecks } from './checks.mjs'

const asset = name => readFileSync(new URL('./ui/' + name, import.meta.url), 'utf8')

function serve(directory, port) {
  const token = randomUUID()
  const files = new Map([
    ['/', ['text/html', asset('index.html').replace('__TOKEN__', token)]],
    ['/app.js', ['text/javascript', asset('app.js')]],
    ['/style.css', ['text/css', asset('style.css')]],
  ])
  const checks = createChecks(directory)
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    const json = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(data))
    }
    const { host, origin } = req.headers
    if (host !== '127.0.0.1:' + port || (origin && origin !== 'null' && origin !== 'http://' + host)) return json(403, {})
    if (req.method === 'GET' && files.has(req.url)) {
      const [type, body] = files.get(req.url)
      res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' })
      return res.end(body)
    }
    if (origin === 'null') res.setHeader('Access-Control-Allow-Origin', 'null')
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Headers': 'content-type,x-model-check',
        'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Max-Age': '600',
      })
      return res.end()
    }
    if (req.headers['x-model-check'] !== token) return json(403, { error: '请重新打开模型测活页' })
    try {
      if (req.method === 'GET' && req.url === '/api/load') return json(200, await checks.load())
      if (req.method === 'GET' && req.url === '/api/state') return json(200, checks.state())
      if (req.method === 'POST' && req.url === '/api/stop') return json(200, checks.stop())
      if (req.method === 'POST' && req.url === '/api/start') {
        let raw = ''
        req.setEncoding('utf8')
        for await (const chunk of req) {
          raw += chunk
          if (raw.length > 65536) return json(413, { error: '选择的供应商过多' })
        }
        return json(200, await checks.start(JSON.parse(raw)))
      }
      return json(404, {})
    } catch (error) {
      return json(400, { error: error.message })
    }
  })
  server.once('close', checks.stop)
  return server.listen(port, '127.0.0.1')
}

let listener
export default {
  id: 'magpie-model-check',
  async server({ directory }, options = {}) {
    const port = options.pagePort || 38436
    function open() {
      if (listener?.listening) return
      listener = serve(directory, port)
      listener.unref()
      listener.on('error', error => {
        // During a reload the outgoing host can still hold the port briefly.
        if (error.code === 'EADDRINUSE') setTimeout(open, 1500).unref()
        else console.warn('模型测活页面启动失败', error.code)
      })
    }
    open()
    return {}
  },
}
