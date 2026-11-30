'use strict'
const test = require('node:test')
const assert = require('node:assert')
const { EventEmitter } = require('node:events')
const { ActionRunner } = require('../runner')

class FakeGoalNear {
  constructor(x, y, z, range) { Object.assign(this, { x, y, z, range }) }
}
class FakeGoalFollow {
  constructor(entity, range) { Object.assign(this, { entity, range }) }
}

function fakeBot() {
  const bot = new EventEmitter()
  bot.entities = { 7: { id: 7, name: 'Connor' } }
  bot.goalsSet = []
  bot.pathfinder = { setGoal: goal => bot.goalsSet.push(goal) }
  bot.controls = []
  bot.setControlState = (name, on) => bot.controls.push([name, on])
  bot.clearControlStates = () => bot.controls.push(['clear'])
  bot.lookAt = () => Promise.resolve()
  return bot
}

function runner(bot, over = {}) {
  return new ActionRunner(bot, Object.assign({
    goals: { GoalNear: FakeGoalNear, GoalFollow: FakeGoalFollow },
    Vec3: class { constructor(x, y, z) { Object.assign(this, { x, y, z }) } },
    now: () => 1000,
    timeoutMs: 5000,
    sleep: () => Promise.resolve(),
  }, over))
}

test('a reached goal is the only way to arrive', async () => {
  const bot = fakeBot()
  const action = runner(bot)
  const pending = action.goto(1, { x: 10, y: 64, z: -4 })
  bot.emit('goal_reached')
  const outcome = await pending
  assert.strictEqual(outcome.status, 'arrived')
  assert.strictEqual(outcome.token, 1)
  assert.ok(bot.goalsSet[0] instanceof FakeGoalNear)
})

test('no path is a failure, not an arrival', async () => {
  const bot = fakeBot()
  const action = runner(bot)
  const pending = action.goto(2, { x: 10, y: 64, z: -4 })
  bot.emit('path_update', { status: 'noPath' })
  const outcome = await pending
  assert.strictEqual(outcome.status, 'failed')
  assert.strictEqual(outcome.evidence.reason, 'noPath')
})

test('a stop cancels the run and a late goal_reached cannot resurrect it', async () => {
  const bot = fakeBot()
  const action = runner(bot)
  const pending = action.goto(3, { x: 10, y: 64, z: -4 })
  const stopped = action.stop()
  assert.strictEqual(stopped.status, 'cancelled')
  assert.strictEqual(stopped.token, 3)
  assert.ok(bot.goalsSet.includes(null))
  assert.ok(bot.controls.some(c => c[0] === 'clear'))
  bot.emit('goal_reached')
  const outcome = await pending
  assert.strictEqual(outcome.status, 'cancelled')
  assert.strictEqual(action.current(), null)
})

test('stopping with nothing running is idle, not success', () => {
  const bot = fakeBot()
  const stopped = runner(bot).stop()
  assert.deepStrictEqual(stopped, { token: null, status: 'idle', evidence: {} })
})

test('a second movement cannot stack on a live one', async () => {
  const bot = fakeBot()
  const action = runner(bot)
  const first = action.goto(4, { x: 0, y: 64, z: 0 })
  await assert.rejects(action.goto(5, { x: 1, y: 64, z: 1 }), /already running/)
  bot.emit('goal_reached')
  assert.strictEqual((await first).status, 'arrived')
})

test('follow targets a live entity', async () => {
  const bot = fakeBot()
  const action = runner(bot)
  const pending = action.follow(6, '7')
  assert.ok(bot.goalsSet[0] instanceof FakeGoalFollow)
  bot.emit('goal_reached')
  assert.strictEqual((await pending).status, 'arrived')
  assert.throws(() => action.follow(7, '999'), /unknown entity/)
})

test('a timeout is reported as timed_out', async () => {
  const bot = fakeBot()
  const action = runner(bot, { timeoutMs: 5 })
  const outcome = await action.goto(8, { x: 0, y: 64, z: 0 })
  assert.strictEqual(outcome.status, 'timed_out')
})

test('jump and look report their own confirmed outcomes', async () => {
  const bot = fakeBot()
  bot.entity = { position: { x: 0, y: 64, z: 0 } }
  const record = bot.setControlState
  bot.setControlState = (name, on) => {
    record(name, on)
    if (name === 'jump' && on) bot.entity.position.y += 1.25
  }
  const action = runner(bot)
  const jumped = await action.jump(9)
  assert.strictEqual(jumped.status, 'jumped')
  assert.strictEqual(jumped.evidence.rise, 1.25, 'the jump must report measured height')
  assert.deepStrictEqual(bot.controls, [['jump', true], ['jump', false]])
  assert.strictEqual((await action.look(10, { x: 1, y: 2, z: 3 })).status, 'looked')
})

test('a jump that never leaves the ground is a failure, not a jumped status', async () => {
  const flat = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    setControlState: () => {},
    clearControlStates: () => {},
  }
  const runner = new ActionRunner(flat, { sleep: async () => {} })
  const out = await runner.jump('j1')
  assert.strictEqual(out.status, 'failed')
  assert.strictEqual(out.evidence.reason, 'no_lift')
})

test('a jump reports the height it actually gained', async () => {
  const bot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    setControlState: state => { if (state === 'jump') bot.entity.position.y = 65.25 },
    clearControlStates: () => {},
  }
  const runner = new ActionRunner(bot, { sleep: async () => {} })
  const out = await runner.jump('j2')
  assert.strictEqual(out.status, 'jumped')
  assert.strictEqual(out.evidence.rise, 1.25)
})

test('a run pushed back without progress is stuck, and the cell is reported', async () => {
  const bot = fakeBot()
  bot.entity = { position: { x: 0, y: 65, z: 0, clone() { return { x: this.x, y: this.y, z: this.z } } } }
  let t = 1000
  const r = runner(bot, { now: () => t, stuckMs: 1000, stuckForced: 3 })
  const run = r.goto('t1', { x: 10, y: 65, z: 0 })
  for (let i = 0; i < 3; i += 1) { t += 400; bot.emit('forcedMove') }
  const out = await run
  assert.equal(out.status, 'stuck')
  assert.equal(out.evidence.forced, 3)
  assert.deepEqual(out.evidence.at, { x: 0, y: 65, z: 0 })
  assert.equal(bot.goalsSet[bot.goalsSet.length - 1], null)
})

test('forced moves are not stuck when ground is being gained', async () => {
  const bot = fakeBot()
  bot.entity = { position: { x: 0, y: 65, z: 0, clone() { return { x: this.x, y: this.y, z: this.z } } } }
  let t = 1000
  const r = runner(bot, { now: () => t, stuckMs: 1000, stuckForced: 3 })
  const run = r.goto('t2', { x: 10, y: 65, z: 0 })
  for (let i = 1; i <= 4; i += 1) { t += 400; bot.entity.position.x = i; bot.emit('forcedMove') }
  bot.emit('goal_reached')
  const out = await run
  assert.equal(out.status, 'arrived')
})

test('a goal that gains no ground and finishes no dig is stalled, with no snap-backs at all', async () => {
  const bot = fakeBot()
  bot.entity = { position: { x: 0, y: 65, z: 0, clone() { return { x: this.x, y: this.y, z: this.z } } } }
  let t = 1000
  const timers = []
  const r = runner(bot, {
    now: () => t, stallMs: 5000,
    setInterval: fn => { timers.push(fn); return timers.length },
    clearInterval: () => {},
  })
  const run = r.goto('t3', { x: 10, y: 65, z: 0 })
  for (let i = 0; i < 12; i += 1) { t += 500; timers.forEach(fn => fn()) }
  const out = await run
  assert.equal(out.status, 'stalled')
  assert.equal(out.evidence.moved, 0)
  assert.equal(out.evidence.digCompleted, false)
  assert.equal(bot.goalsSet[bot.goalsSet.length - 1], null)
})

test('a completed dig suppresses the stall trigger', async () => {
  const bot = fakeBot()
  bot.entity = { position: { x: 0, y: 65, z: 0, clone() { return { x: this.x, y: this.y, z: this.z } } } }
  let t = 1000
  const timers = []
  const r = runner(bot, {
    now: () => t, stallMs: 5000,
    setInterval: fn => { timers.push(fn); return timers.length },
    clearInterval: () => {},
  })
  const run = r.goto('t4', { x: 10, y: 65, z: 0 })
  bot.emit('diggingCompleted')
  for (let i = 0; i < 12; i += 1) { t += 500; timers.forEach(fn => fn()) }
  bot.emit('goal_reached')
  const out = await run
  assert.equal(out.status, 'arrived')
})
