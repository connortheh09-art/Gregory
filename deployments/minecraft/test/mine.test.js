'use strict'
const test = require('node:test')
const assert = require('node:assert')
const { mineOre, findOre, bestPickaxe, countBag } = require('../mine')

function fakeBot({ bag = [], blocks = [], find = [] } = {}) {
  const bot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    registry: { blocksByName: {
      iron_ore: { id: 1 }, deepslate_iron_ore: { id: 2 }, stone: { id: 3 },
    } },
    inventory: { items: () => bag.map(row => Object.assign({}, row)) },
    findBlocks: () => find,
    blockAt: pos => blocks.find(b => b.x === pos.x && b.y === pos.y && b.z === pos.z) || null,
    dig: async block => {
      const drop = { iron_ore: 'raw_iron', deepslate_iron_ore: 'raw_iron' }[block.name]
      if (!drop) return
      const row = bag.find(item => item.name === drop)
      if (row) row.count += 1
      else bag.push({ name: drop, count: 1 })
    },
  }
  return { bot, bag }
}

test('the tool gate refuses iron without a stone pickaxe', async () => {
  const { bot } = fakeBot({ bag: [{ name: 'wooden_pickaxe', count: 1 }], find: [{ x: 1, y: 60, z: 1 }] })
  const outcome = await mineOre(bot, 'iron')
  assert.strictEqual(outcome.status, 'failed')
  assert.strictEqual(outcome.evidence.reason, 'no_pickaxe')
})

test('ore is found nearest first and unknown kinds are refused', () => {
  const { bot } = fakeBot({
    find: [{ x: 10, y: 60, z: 0 }, { x: 2, y: 60, z: 0 }],
    blocks: [{ x: 10, y: 60, z: 0, name: 'iron_ore' }, { x: 2, y: 60, z: 0, name: 'iron_ore' }],
  })
  const found = findOre(bot, 'iron')
  assert.deepStrictEqual(found.map(f => f.x), [2, 10])
  assert.throws(() => findOre(bot, 'unobtainium'), /unknown ore/)
})

test('mining counts the drop that actually landed in the bag', async () => {
  const { bot, bag } = fakeBot({
    bag: [{ name: 'stone_pickaxe', count: 1 }],
    find: [{ x: 1, y: 60, z: 0 }, { x: 2, y: 60, z: 0 }],
    blocks: [{ x: 1, y: 60, z: 0, name: 'iron_ore' }, { x: 2, y: 60, z: 0, name: 'deepslate_iron_ore' }],
  })
  const outcome = await mineOre(bot, 'iron', { wanted: 2 })
  assert.strictEqual(outcome.status, 'arrived')
  assert.strictEqual(outcome.evidence.gained, 2)
  assert.strictEqual(countBag(bot).raw_iron, 2)
  assert.strictEqual(bag.length, 2)
})

test('a dig that yields nothing is not an arrival', async () => {
  const { bot } = fakeBot({
    bag: [{ name: 'stone_pickaxe', count: 1 }],
    find: [{ x: 1, y: 60, z: 0 }],
    blocks: [{ x: 1, y: 60, z: 0, name: 'stone' }], // wrong block: no iron drop
  })
  const outcome = await mineOre(bot, 'iron', { wanted: 1 })
  assert.strictEqual(outcome.status, 'failed')
  assert.strictEqual(outcome.evidence.reason, 'not_enough_ore')
  assert.strictEqual(outcome.evidence.gained, 0)
})

test('no ore in range is a stated failure, not an empty success', async () => {
  const { bot } = fakeBot({ bag: [{ name: 'iron_pickaxe', count: 1 }], find: [] })
  const outcome = await mineOre(bot, 'iron')
  assert.strictEqual(outcome.status, 'failed')
  assert.strictEqual(outcome.evidence.reason, 'no_ore_in_range')
})

test('the best pickaxe decides the tier', () => {
  const { bot } = fakeBot({ bag: [{ name: 'stone_pickaxe', count: 1 }, { name: 'iron_pickaxe', count: 1 }] })
  assert.strictEqual(bestPickaxe(bot), 3)
  assert.strictEqual(bestPickaxe(fakeBot({ bag: [] }).bot), 0)
})
