'use strict'
const test = require('node:test')
const assert = require('node:assert')
const { createServer } = require('../server')

const TOKEN = 'a'.repeat(32)

function fakeRunner() {
  const calls = []
  return {
    calls,
    goto: async (id, point) => {
      calls.push(['goto', id, point])
      return { token: id, status: 'arrived', evidence: { distance: 0 } }
    },
    follow: async (id, entity) => ({ token: id, status: 'arrived', evidence: {} }),
    jump: async id => ({ token: id, status: 'jumped', evidence: {} }),
    look: async id => ({ token: id, status: 'looked', evidence: {} }),
    // Same contract as the real runner: run the skill under a watcher and hand back its outcome.
    track: async (id, fn) => fn(new AbortController().signal),
    stop: () => ({ token: 3, status: 'cancelled', evidence: { elapsed: 1 } }),
    current: () => null,
  }
}

async function withServer(fn, chat) {
  const runner = fakeRunner()
  const server = createServer({ runner, stateOf: () => ({ position: { x: 1, y: 64, z: 2 } }), token: TOKEN, chat })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    await fn(base, runner, server)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

const headers = { authorization: `Bearer ${TOKEN}` }

test('every reply carries a boot id and string tokens survive', async () => {
  await withServer(async base => {
    const state = await (await fetch(`${base}/state`, { headers })).json()
    assert.match(state.boot, /^[0-9a-f]{16}$/)
    const act = await (await fetch(`${base}/act`, {
      method: 'POST',
      headers: Object.assign({ 'content-type': 'application/json' }, headers),
      body: JSON.stringify({ token: 'core7:4', intent: { action: 'jump' } }),
    })).json()
    assert.strictEqual(act.boot, state.boot)
    await new Promise(resolve => setTimeout(resolve, 20))
    const outcomes = await (await fetch(`${base}/outcomes?since=0`, { headers })).json()
    assert.strictEqual(outcomes.boot, state.boot)
    assert.strictEqual(outcomes.events[0].token, 'core7:4')
  })
})

test('state needs the bearer token', async () => {
  await withServer(async base => {
    const denied = await fetch(`${base}/state`)
    assert.strictEqual(denied.status, 401)
    const ok = await fetch(`${base}/state`, { headers })
    const body = await ok.json()
    assert.strictEqual(ok.status, 200)
    assert.strictEqual(body.state.position.y, 64)
  })
})

test('an action is accepted and its outcome is readable afterwards', async () => {
  await withServer(async base => {
    const acted = await fetch(`${base}/act`, {
      method: 'POST',
      headers: Object.assign({ 'content-type': 'application/json' }, headers),
      body: JSON.stringify({ token: 4, intent: { action: 'goto', position: { x: 1, y: 64, z: 2 } } }),
    })
    assert.strictEqual(acted.status, 202)
    await new Promise(r => setTimeout(r, 10))
    const events = await (await fetch(`${base}/outcomes?since=0`, { headers })).json()
    assert.strictEqual(events.events.length, 1)
    assert.strictEqual(events.events[0].status, 'arrived')
    assert.strictEqual(events.events[0].token, 4)
  })
})

test('an unknown action fails instead of being hinted at', async () => {
  await withServer(async base => {
    await fetch(`${base}/act`, {
      method: 'POST',
      headers: Object.assign({ 'content-type': 'application/json' }, headers),
      body: JSON.stringify({ token: 9, intent: { action: 'fly' } }),
    })
    await new Promise(r => setTimeout(r, 10))
    const events = await (await fetch(`${base}/outcomes?since=0`, { headers })).json()
    assert.strictEqual(events.events[0].status, 'failed')
  })
})

test('stop reports what the body confirmed', async () => {
  await withServer(async base => {
    const stopped = await fetch(`${base}/stop`, { method: 'POST', headers })
    const body = await stopped.json()
    assert.strictEqual(body.outcome.status, 'cancelled')
    assert.strictEqual(body.outcome.token, 3)
  })
})

test('an oversized body is refused', async () => {
  await withServer(async base => {
    const huge = JSON.stringify({ intent: { action: 'jump', pad: 'x'.repeat(70000) } })
    const response = await fetch(`${base}/act`, {
      method: 'POST',
      headers: Object.assign({ 'content-type': 'application/json' }, headers),
      body: huge,
    }).catch(() => ({ status: 0 }))
    assert.notStrictEqual(response.status, 202)
  })
})

test('a skill intent runs through the registry and reports what was verified', async () => {
  const { define } = require('../skills')
  define('probe_ok', {
    args: {},
    check: async () => ({ ok: true }),
    run: async () => ({ status: 'arrived', evidence: { verified: true, touched: true } }),
  })
  await withServer(async (base, runner) => {
    runner.bot = {}
    const acted = await fetch(`${base}/act`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ token: 's1', intent: { skill: 'probe_ok', args: {} } }),
    })
    assert.strictEqual(acted.status, 202)
    await new Promise(resolve => setTimeout(resolve, 50))
    const out = await (await fetch(`${base}/outcomes?since=0`, { headers })).json()
    const event = out.events.find(e => e.token === 's1')
    assert.strictEqual(event.skill, 'probe_ok')
    assert.strictEqual(event.status, 'arrived')
    assert.strictEqual(event.evidence.verified, true)
  })
})

test('a skill that arrives without proof is reported unverified, not successful', async () => {
  const { define } = require('../skills')
  define('probe_lie', {
    args: {},
    check: async () => ({ ok: true }),
    run: async () => ({ status: 'arrived', evidence: {} }),
  })
  await withServer(async (base, runner) => {
    runner.bot = {}
    await fetch(`${base}/act`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ token: 's2', intent: { skill: 'probe_lie' } }),
    })
    await new Promise(resolve => setTimeout(resolve, 50))
    const out = await (await fetch(`${base}/outcomes?since=0`, { headers })).json()
    const event = out.events.find(e => e.token === 's2')
    assert.strictEqual(event.status, 'unverified')
    assert.strictEqual(event.evidence.verified, false)
  })
})

test('a death ends the running skill as failed:died, not as a quiet cancel', async () => {
  const { define } = require('../skills')
  define('probe_slow', {
    args: {},
    timeoutMs: 5000,
    check: async () => ({ ok: true }),
    run: async (bot, args, context) => {
      await new Promise(resolve => setTimeout(resolve, 200))
      if (context.signal.aborted) {
        const reason = context.abortReason()
        return reason === 'died'
          ? { status: 'failed', evidence: { verified: false, reason: 'died' } }
          : { status: 'cancelled', evidence: { verified: false, reason } }
      }
      return { status: 'arrived', evidence: { verified: true } }
    },
  })
  await withServer(async (base, runner, server) => {
    runner.bot = {}
    await fetch(`${base}/act`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ token: 's3', intent: { skill: 'probe_slow' } }),
    })
    await new Promise(resolve => setTimeout(resolve, 40))
    const interrupted = server.interrupt('died')
    assert.strictEqual(interrupted.interrupted, true)
    await new Promise(resolve => setTimeout(resolve, 300))
    const out = await (await fetch(`${base}/outcomes?since=0`, { headers })).json()
    const event = out.events.find(e => e.token === 's3')
    assert.strictEqual(event.status, 'failed')
    assert.strictEqual(event.evidence.reason, 'died')
  })
})

test('stop ends the running skill and says what it interrupted', async () => {
  await withServer(async (base, runner, server) => {
    runner.bot = {}
    const stopped = await (await fetch(`${base}/stop`, { method: 'POST', headers })).json()
    assert.strictEqual(stopped.ok, true)
    assert.strictEqual(stopped.interrupted.interrupted, false)
    assert.strictEqual(typeof server.interrupt, 'function')
  })
})


test('local owner stop invalidates late chat actions and replies', async () => {
  const lines = []
  await withServer(async (base, runner, server) => {
    server.ownerChat('go to the pond')
    const state = await (await fetch(base + '/state', { headers })).json()
    const post = (route, payload) => fetch(base + route, {
      method: 'POST',
      headers,
      body: JSON.stringify({ boot: state.boot, ...payload }),
    })
    server.ownerChat('Gregory stop the music')
    assert.deepStrictEqual(lines, ['I’m already handling a request. Say stop to cancel it.'])
    const busy = await (await fetch(base + '/state', { headers })).json()
    assert.deepStrictEqual(busy.chatTurn, state.chatTurn)
    server.ownerChat('Gregory, STOP MOVING!!!')
    assert.deepStrictEqual(lines, ['I’m already handling a request. Say stop to cancel it.', 'Stopped.'])
    assert.strictEqual((await post('/act', {
      chatTurn: state.chatTurn.id, intent: { action: 'goto' },
    })).status, 409)
    assert.strictEqual((await post('/chat-reply', {
      turn: state.chatTurn.id, say: 'Arrived.',
    })).status, 409)
    assert.deepStrictEqual(runner.calls, [])
  }, line => lines.push(line))
})

test('Discord and game chat share admission, replies and local stop', async () => {
  const lines = []
  await withServer(async (base, runner, server) => {
    const action = '123456789012345671'
    const stop = '123456789012345672'
    const completed = '123456789012345673'
    const read = route => fetch(base + route, { headers }).then(response => response.json())
    const post = (route, body) => fetch(base + route, {
      method: 'POST', headers, body: JSON.stringify(body),
    })
    const admit = (id, text) => post('/discord-chat', { id, text })
    const receipt = id => read('/discord-reply?id=' + id)

    assert.equal((await admit(action, 'go to the pond')).status, 200)
    const { boot, chatTurn } = await read('/state')
    assert.equal(chatTurn.discord, action)
    assert.equal((await receipt(action)).say, undefined)
    server.ownerChat('make a crafting table')
    assert.match(lines.pop(), /already handling/)
    assert.equal((await admit(stop, 'stop')).status, 200)
    assert.equal((await receipt(action)).say, 'Request cancelled.')
    assert.equal((await receipt(stop)).say, 'Stopped.')
    assert.equal((await post('/chat-reply', { boot, turn: chatTurn.id, say: 'Arrived.' })).status, 409)

    assert.equal((await admit(completed, 'make a crafting table')).status, 200)
    const next = (await read('/state')).chatTurn
    assert.equal((await post('/chat-reply', {
      boot, turn: next.id, say: 'Crafted a crafting table.',
    })).status, 200)
    assert.equal((await receipt(completed)).say, 'Crafted a crafting table.')
    await admit(completed, 'make a crafting table')
    assert.equal((await read('/state')).chatTurn, null)
    assert.deepEqual(lines, [])
  }, line => lines.push(line))
})
