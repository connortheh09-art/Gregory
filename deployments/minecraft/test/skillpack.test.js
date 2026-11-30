'use strict'
const test = require('node:test')
const assert = require('node:assert')
const { invoke } = require('../skills')
require('../skillpack')

test('chop searches by block id, never by item id', async () => {
  const seen = []
  const bot = {
    registry: { blocksByName: { oak_log: { id: 49 } }, itemsByName: { oak_log: { id: 134 } } },
    inventory: { items: () => [] },
    findBlock: ({ matching }) => { seen.push(matching); return null },
    findBlocks: ({ matching }) => { seen.push(matching); return [] },
    dig: async () => {},
  }
  const out = await invoke(bot, 'chop', { log: 'oak_log', wanted: 1, radius: 8 })
  assert.strictEqual(out.status, 'failed')
  assert.strictEqual(out.evidence.reason, 'no_more_logs')
  assert.ok(seen.flat().includes(49), 'must match block id 49, saw ' + JSON.stringify(seen))
  assert.ok(!seen.flat().includes(134), 'must not match item id 134')
})

test('craft looks for a nearby table by block id', async () => {
  const seen = []
  const bot = {
    registry: { blocksByName: { crafting_table: { id: 205 } }, itemsByName: { crafting_table: { id: 332 }, wooden_pickaxe: { id: 900 } } },
    inventory: { items: () => [] },
    findBlock: ({ matching }) => { seen.push(matching); return null },
    recipesFor: () => [],
  }
  const out = await invoke(bot, 'craft', { item: 'wooden_pickaxe', count: 1 })
  assert.strictEqual(out.status, 'failed')
  const flat = seen.flat()
  assert.ok(flat.includes(205), 'must look for block id 205, saw ' + JSON.stringify(seen))
  assert.ok(!flat.includes(332), 'must not search for the item id')
})
