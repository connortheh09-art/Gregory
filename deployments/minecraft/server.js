'use strict'
// Loopback seam between the Python gate and the mineflayer body. One bearer token,
// small JSON bodies, and outcomes kept as an append-only list so a late reader still
// sees the truth instead of a gap.

const http = require('node:http')
const crypto = require('node:crypto')
const { recipeFacts } = require('./recipes')
const { invoke, list, moves: skillMoves } = require('./skills')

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
function createServer({ runner, stateOf, token, chat = null, host = '127.0.0.1' }) {
  if (!runner || typeof stateOf !== 'function') throw new Error('runner and stateOf required')
  if (typeof token !== 'string' || token.length < 16) throw new Error('bounded token required')

  // A restart must be visible to the other side, or a stale backlog reads as new truth.
  const bootId = crypto.randomBytes(8).toString('hex')
  const reply = (res, status, payload) => send(res, status, Object.assign({ boot: bootId }, payload))

  const outcomes = []
  let nextId = 1
  let chatTurn = null
  let chatSequence = 0
  const discordReplies = new Map()
  function finishChat(turn, say) {
    if (turn.discord) {
      discordReplies.set(turn.discord, say)
      if (discordReplies.size > 128) discordReplies.delete(discordReplies.keys().next().value)
    } else if (say) {
      chat(say)
    }
  }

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

  // The skill currently holding the body, so a death or an owner stop can end it instead of
  // letting it keep walking and digging for a player who no longer exists.
  let activeSkill = null

  const dispatch = (intent, id) => {
    const action = intent && intent.action
    const run = async () => {
      // Skills are the only path that can claim a world change happened: they verify before and
      // after, and anything short of `arrived` + verified:true comes back as a failure here.
      if (intent && intent.skill) {
        const controller = new AbortController()
        activeSkill = { id, controller, reason: null }
        try {
          // Skill runs take the same path as goto/follow, so a hang ends as `stalled` instead of
          // silence. Only skills that are supposed to move: a craft stands still by definition.
          // Two reasons to abort now: the caller (death, owner stop) and the runner's stall. The
          // skill must see both, or wrapping it in the runner would hide a death.
          const call = signal => invoke(runner.bot, intent.skill, intent.args || {}, {
            runner,
            signal: signal && typeof AbortSignal.any === 'function'
              ? AbortSignal.any([controller.signal, signal])
              : (signal || controller.signal),
            abortReason: () => (activeSkill && activeSkill.id === id ? activeSkill.reason : null),
          })
          // Coverage comes from the skill's own `moves` flag (default true), not from a list here:
          // a new travelling skill is watched without anyone remembering to add it.
          const outcome = skillMoves(intent.skill)
            ? await runner.track(intent.skill, signal => call(signal))
            : await call(controller.signal)
          return Object.assign({ token: id, skill: intent.skill }, outcome)
        } finally {
          if (activeSkill && activeSkill.id === id) activeSkill = null
        }
      }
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
    if (!authorised(req)) return reply(res, 401, { ok: false, error: 'unauthorised' })

    try {
      if (req.method === 'GET' && url.pathname === '/recipe') {
        const facts = recipeFacts(runner.bot, url.searchParams.get('item'),
          Number(url.searchParams.get('count') ?? 1))
        const available = facts.status !== 'unavailable'
        return reply(res, available ? 200 : 503, { ok: available, facts })
      }
      if (req.method === 'GET' && url.pathname === '/state') {
        return reply(res, 200, { ok: true, state: stateOf(), action: runner.current(), skills: list(), chatTurn })
      }
      if (req.method === 'GET' && url.pathname === '/skills') {
        return reply(res, 200, { ok: true, skills: list() })
      }
      if (req.method === 'GET' && url.pathname === '/outcomes') {
        const since = Number(url.searchParams.get('since') || 0)
        return reply(res, 200, { ok: true, events: outcomes.filter(e => e.id > since) })
      }
      if (req.method === 'POST' && url.pathname === '/discord-chat') {
        const body = await readJson(req)
        if (typeof body?.id !== 'string' || !/^[0-9]{17,20}$/.test(body.id) || !validChat(body.text)) {
          return reply(res, 400, { ok: false, error: 'invalid Discord turn' })
        }
        if (chatTurn?.discord !== body.id && !discordReplies.has(body.id)) {
          const say = admitChat(body.text, body.id)
          if (say !== undefined) finishChat({ discord: body.id }, say)
        }
        return reply(res, 200, { ok: true })
      }
      if (req.method === 'GET' && url.pathname === '/discord-reply') {
        const id = url.searchParams.get('id')
        if (chatTurn?.discord === id) return reply(res, 200, { ok: true })
        if (!discordReplies.has(id)) return reply(res, 409, { ok: false, error: 'Discord turn expired' })
        return reply(res, 200, { ok: true, say: discordReplies.get(id) })
      }
      if (req.method === 'POST' && url.pathname === '/chat-reply') {
        const body = await readJson(req)
        if (!chat || !chatTurn || body?.boot !== bootId || body?.turn !== chatTurn.id ||
            typeof body.say !== 'string' || body.say.length > 160 || /[\r\n]/.test(body.say) ||
            body.say.trimStart().startsWith('/')) {
          return reply(res, 409, { ok: false, error: 'invalid or expired chat reply' })
        }
        const completed = chatTurn
        chatTurn = null
        finishChat(completed, body.say)
        return reply(res, 200, { ok: true })
      }
      if (req.method === 'POST' && url.pathname === '/act') {
        const body = await readJson(req)
        if (!body || !body.intent) return reply(res, 400, { ok: false, error: 'intent required' })
        if (body.boot !== undefined && body.boot !== bootId) {
          return reply(res, 409, { ok: false, error: 'body changed before dispatch' })
        }
        if (body.chatTurn !== undefined && body.chatTurn !== chatTurn?.id) {
          return reply(res, 409, { ok: false, error: 'chat turn expired' })
        }
        if (activeSkill) return reply(res, 409, { ok: false, error: 'skill still running' })
        const id = (typeof body.token === 'number' || typeof body.token === 'string') ? body.token : nextId
        dispatch(body.intent, id)
        return reply(res, 202, { ok: true, token: id })
      }
      if (req.method === 'POST' && url.pathname === '/stop') {
        // Stop has to end the skill too, not just release the pathfinder under it.
        const interrupted = server.interrupt('stopped')
        const outcome = runner.stop()
        record(Object.assign({ source: 'stop' }, outcome))
        return reply(res, 200, { ok: true, outcome, interrupted })
      }
      return reply(res, 404, { ok: false, error: 'no route' })
    } catch (error) {
      return reply(res, 400, { ok: false, error: String((error && error.message) || error) })
    }
  })
  // Outside the request path: the owner said stop, or the bot died. Either way the running
  // skill has to see it, and the outcome has to say why it ended.
  server.interrupt = reason => {
    if (!activeSkill) return { interrupted: false }
    activeSkill.reason = reason || 'interrupted'
    activeSkill.controller.abort()
    return { interrupted: true, token: activeSkill.id, reason: activeSkill.reason }
  }

  const validChat = text => typeof text === 'string' && text.trim() && text.length <= 256

  function admitChat(text, discord) {
    // Keep these directives aligned with greg_voice_protocol.stop_text.
    const directive = text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().replace(/^gregory /, '')
    if (/^(?:stop|wait|halt|freeze|stop moving|stop now|stand still|stay still|don t move|do not move)$/.test(directive)) {
      const pending = chatTurn
      chatTurn = null
      const interrupted = server.interrupt('stopped')
      const outcome = runner.stop()
      if (outcome.token != null) record(Object.assign({ source: 'stop' }, outcome))
      if (pending?.discord) {
        finishChat(pending, interrupted.interrupted
          ? "Stop requested; I can't confirm the skill has stopped yet."
          : 'Request cancelled.')
      }
      return interrupted.interrupted ? "Stop requested; I can't confirm the skill has stopped yet." :
        outcome.status === 'cancelled' ? 'Stopped.' : pending ? 'Request cancelled.' : 'Nothing is running.'
    }
    if (chatTurn) return 'I’m already handling a request. Say stop to cancel it.'
    chatTurn = { id: ++chatSequence, text, ...(discord && { discord }) }
  }

  server.ownerChat = text => {
    if (!chat || !validChat(text)) return
    const say = admitChat(text)
    if (say) chat(say)
  }

  server.on('clientError', (err, socket) => socket.destroy())
  return server
}

module.exports = { createServer }
