const asset = name => Bun.file(new URL('./ui/' + name, import.meta.url))
const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }

function serve(directory, port) {
  const token = crypto.randomUUID()
  const host = '127.0.0.1:' + port
  let service
  return Bun.serve({
    hostname: '127.0.0.1', port, maxRequestBodySize: 65536, idleTimeout: 20,
    async fetch(req, server) {
      const origin = req.headers.get('origin')
      if (req.headers.get('host') !== host || (origin && origin !== 'null' && origin !== 'http://' + host)) {
        return new Response(null, { status: 403 })
      }
      const path = new URL(req.url).pathname
      if (req.method === 'GET') {
        if (path === '/') {
          const html = await asset('index.html').text()
          return new Response(html.replace('__TOKEN__', token), { headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' } })
        }
        if (path === '/app.js' || path === '/style.css') return new Response(asset(path.slice(1)), { headers })
      }
      const cors = origin === 'null' ? { ...headers, 'Access-Control-Allow-Origin': 'null' } : headers
      if (req.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: {
          ...cors, 'Access-Control-Allow-Headers': 'content-type,x-model-check',
          'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Max-Age': '600',
        } })
      }
      const json = (data, status = 200) => Response.json(data, { status, headers: cors })
      if (req.headers.get('x-model-check') !== token) return json({ error: '请重新打开模型测活页' }, 403)
      try {
        service ??= import('./checks.mjs').then(({ createChecks }) => createChecks(directory))
        const checks = await service
        if (req.method === 'GET' && path === '/api/load') return json(await checks.load())
        if (req.method === 'GET' && path === '/api/state') {
          if (req.headers.get('accept') !== 'application/x-ndjson') return json(checks.state())
          server.timeout(req, 0)
          return new Response(checks.stream(), { headers: { ...cors, 'Content-Type': 'application/x-ndjson', 'X-Accel-Buffering': 'no' } })
        }
        if (req.method === 'POST') {
          if (path === '/api/stop') return json(checks.stop())
          if (path === '/api/start') return json(await checks.start(await req.json()))
        }
        return json({}, 404)
      } catch (error) {
        return json({ error: error.message }, 400)
      }
    },
  })
}

let listener
export default {
  id: 'magpie-model-check',
  async server({ directory }, { pagePort = 38436 } = {}) {
    function open() {
      if (listener) return
      try {
        listener = serve(directory, Number(pagePort) || 38436)
        listener.unref()
      } catch (error) {
        // A previous host can still own the port during a plugin reload.
        if (error.code === 'EADDRINUSE') setTimeout(open, 1500).unref()
        else console.warn('模型测活页面启动失败', error.code)
      }
    }
    open()
    return {}
  },
}
