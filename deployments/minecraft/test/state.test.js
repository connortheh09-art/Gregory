'use strict'
const test = require('node:test')
const assert = require('node:assert')
const { buildState, logSurvey } = require('../state')

function fakeBot(overrides = {}) {
  return Object.assign({
    username: 'Gregory',
    entity: { position: { x: 12.44, y: 64.0, z: -30.51 } },
    game: { dimension: 'overworld' },
    health: 18,
    food: 17,
    experience: { level: 7 },
    heldItem: { name: 'iron_sword', count: 1 },
    inventory: {
      items: () => [
        { name: 'bread', count: 12 },
        { name: 'oak_log', count: 32 },
      ],
    },
    time: { isDay: true },
    players: {
      Gregory: { entity: { position: { x: 12.44, y: 64, z: -30.51 } } },
      Connor: { entity: { position: { x: 16.0, y: 64.0, z: -30.51 } } },
      Ghost: { entity: null },
    },
    entities: {
      1: { name: 'zombie', kind: 'Hostile mobs', position: { x: 12.44, y: 64, z: -16.2 } },
      2: { name: 'cow', kind: 'Passive mobs', position: { x: 13, y: 64, z: -31 } },
      3: { name: 'skeleton', kind: 'Hostile mobs', position: { x: 12.44, y: 64, z: -70 } },
    },
  }, overrides)
}

test('state carries exact server facts', () => {
  const state = buildState(fakeBot())
  assert.deepStrictEqual(state.position, { x: 12.4, y: 64, z: -30.5 })
  assert.strictEqual(state.health, 18)
  assert.strictEqual(state.food, 17)
  assert.strictEqual(state.xp_level, 7)
  assert.deepStrictEqual(state.held, { name: 'iron_sword', count: 1 })
  assert.deepStrictEqual(state.players, [{ name: 'Connor', distance: 3.6 }])
  assert.deepStrictEqual(state.mobs, [{ name: 'zombie', distance: 14.3 }])
  assert.strictEqual(state.day, true)
})

test('the bot itself and unspawned players are not listed', () => {
  const state = buildState(fakeBot())
  assert.ok(!state.players.some(p => p.name === 'Gregory'))
  assert.ok(!state.players.some(p => p.name === 'Ghost'))
})

test('passive mobs and out-of-radius hostiles are excluded', () => {
  const state = buildState(fakeBot(), { radius: 20 })
  assert.deepStrictEqual(state.mobs.map(m => m.name), ['zombie'])
})

test('absent facts stay absent', () => {
  const bot = fakeBot({ heldItem: null, time: null })
  delete bot.game.dimension
  const state = buildState(bot)
  assert.ok(!('held' in state))
  assert.ok(!('day' in state))
  assert.strictEqual(state.dimension, 'unknown')
})

test('an unspawned bot is refused instead of guessed', () => {
  assert.throws(() => buildState({}), /spawned entity/)
  assert.throws(() => buildState(null), /spawned entity/)
})

test('out-of-range readings are refused', () => {
  assert.throws(() => buildState(fakeBot({ health: 21 })), /bounded health/)
  assert.throws(() => buildState(fakeBot({ food: -1 })), /bounded food/)
})

test('Mindcraft sees an 80-block log in loaded chunks and does not invent unloaded blocks', async () => {
  const { EventEmitter } = require('node:events')
  const { Vec3 } = require('vec3')
  const registry = require('prismarine-registry')('1.21.11')
  const World = require('prismarine-world')(registry)
  const Chunk = require('prismarine-chunk')(registry)
  const bot = Object.assign(new EventEmitter(), {
    _client: new EventEmitter(),
    registry,
    game: { dimension: 'overworld', minY: -64, height: 384 },
    entity: { position: new Vec3(0, 64, 0) },
    world: new World().sync,
  })
  require('mineflayer/lib/plugins/blocks')(bot, { version: '1.21.11' })
  const { getNearestBlocksWhere } = await import('../vendor/mindcraft/src/agent/library/world.js')
  assert.deepStrictEqual(logSurvey(bot, getNearestBlocksWhere)(), {
    destinations: [], log_search_radius: 96,
  })
  const chunk = new Chunk()
  chunk.setBlockStateId(new Vec3(0, 64, 0), registry.blocksByName.birch_log.defaultState)
  bot.world.setColumn(5, 0, chunk)
  assert.deepStrictEqual(logSurvey(bot, getNearestBlocksWhere)(), {
    destinations: [{ id: 'birch_log', x: 80, y: 64, z: 0, within: 3 }],
    log_search_radius: 96,
  })
})
