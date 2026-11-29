'use strict'
// Loopback seam between the Python gate and the mineflayer body. One bearer token,
// small JSON bodies, and outcomes kept as an append-only list so a late reader still
// sees the truth instead of a gap.

const http = require('node:http')

const MAX_BODY = 64 * 1024

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', chunk => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error('bounded body required'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!chunks.length) return resolve({})
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch (error) {
        reject(new Error('bounded JSON required'))
      }
    })
    req.on('error', reject)
  })
}

function send(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

/**
 * @param {object} options {runner, stateOf, token, host}
 *   runner  ActionRunner
 *   stateOf () => state object for the snapshot
 *   token   shared bearer secret
 */
function createServer({ runner, stateOf, token, host = '127.0.0.1' }) {
  if (!runner || typeof stateOf !== 'function') throw new Error('runner and stateOf required')
  if (typeof token !== 'string' || token.length < 16) throw new Error('bounded token required')

  const outcomes = []
  let nextId = 1

  const record = outcome => {
    const event = Object.assign({ id: nextId++ }, outcome)
    outcomes.push(event)
    if (outcomes.length > 512) outcomes.shift()
    return event
  }

  const authorised = req => {
    const header = String(req.headers.authorization || '')
    return header.startsWith('Bearer ') && header.slice(7) === token
  }

  const dispatch = (intent, id) => {
    const action = intent && intent.action
    const run = async () => {
      if (action === 'goto') return runner.goto(id, intent.position, { within: intent.within })
      if (action === 'follow') return runner.follow(id, intent.entity, { range: intent.range })
      if (action === 'jump') return runner.jump(id)
      if (action === 'look') return runner.look(id, intent.point)
      return { token: id, status: 'failed', evidence: { reason: 'unknown action' } }
    }
    return run().catch(error => ({
      token: id,
      status: 'failed',
      evidence: { reason: String((error && error.message) || error) },
    })).then(record)
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${host}`)
    if (!authorised(req)) return send(res, 401, { ok: false, error: 'unauthorised' })

    try {
      if (req.method === 'GET' && url.pathname === '/state') {
        return send(res, 200, { ok: true, state: stateOf(), action: runner.current() })
      }
      if (req.method === 'GET' && url.pathname === '/outcomes') {
        const since = Number(url.searchParams.get('since') || 0)
        return send(res, 200, { ok: true, events: outcomes.filter(e => e.id > since) })
      }
      if (req.method === 'POST' && url.pathname === '/act') {
        const body = await readJson(req)
        if (!body || !body.intent) return send(res, 400, { ok: false, error: 'intent required' })
        const id = typeof body.token === 'number' ? body.token : nextId
        dispatch(body.intent, id)
        return send(res, 202, { ok: true, token: id })
      }
      if (req.method === 'POST' && url.pathname === '/stop') {
        const outcome = runner.stop()
        record(Object.assign({ source: 'stop' }, outcome))
        return send(res, 200, { ok: true, outcome })
      }
      return send(res, 404, { ok: false, error: 'no route' })
    } catch (error) {
      return send(res, 400, { ok: false, error: String((error && error.message) || error) })
    }
  })
  server.on('clientError', (err, socket) => socket.destroy())
  return server
}

module.exports = { createServer }
