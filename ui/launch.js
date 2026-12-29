async function launch() {
  await magpie.ready
  const service = magpie.service || 'http://127.0.0.1:' + ((await magpie.options.get()).pagePort || 38436) + '/'
  const target = new URL(service, location.href)
  target.hash = new URLSearchParams({ theme: JSON.stringify(magpie.theme) })
  location.replace(target.href)
}
launch().catch(error => { document.querySelector('#status').textContent = error.message })
