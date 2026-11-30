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

// Gordon's regression: local craft prediction must never confirm a receipt.
// set_slot / window_items / set_player_inventory are server packets; the window's updateSlot is not.
test('a server inventory packet carrying the crafted item confirms the receipt', async () => {
  const { EventEmitter } = require('node:events')
  const { waitForInventoryUpdate } = require('../skillpack')
  const client = new EventEmitter()
  const bot = { _client: client, inventory: { slots: [] } }
  setTimeout(() => client.emit('set_slot', { item: { itemId: 332, count: 1 } }), 10)
  const seen = await waitForInventoryUpdate(bot, 500, { itemId: 332 })
  assert.strictEqual(seen.updates, 1)
  assert.strictEqual(seen.source, 'server_packet')
})

// Gordon's case: Mineflayer predicts the table locally, the server meanwhile updates an
// unrelated slot. The prediction must not become a receipt just because a packet arrived.
test('an unrelated server slot update cannot verify a predicted craft', async () => {
  const { EventEmitter } = require('node:events')
  const { waitForInventoryUpdate } = require('../skillpack')
  const client = new EventEmitter()
  const bot = { _client: client, inventory: { slots: [] } }
  setTimeout(() => client.emit('set_slot', { item: { itemId: 260, count: 2 } }), 10)
  setTimeout(() => client.emit('set_player_inventory', { contents: { itemId: 36, count: 8 } }), 20)
  const seen = await waitForInventoryUpdate(bot, 200, { itemId: 332 })
  assert.strictEqual(seen.updates, 0)
  assert.strictEqual(seen.source, 'timeout')
})

test('a full window resync carrying the output counts as server truth', async () => {
  const { EventEmitter } = require('node:events')
  const { waitForInventoryUpdate } = require('../skillpack')
  const client = new EventEmitter()
  const bot = { _client: client, inventory: { slots: [] } }
  setTimeout(() => client.emit('window_items', { items: [{ itemId: 260 }, { itemId: 332, count: 1 }] }), 10)
  const seen = await waitForInventoryUpdate(bot, 500, { itemId: 332 })
  assert.strictEqual(seen.updates, 1)
  assert.strictEqual(seen.source, 'server_packet')
})

test('local prediction alone stays unconfirmed and times out', async () => {
  const { EventEmitter } = require('node:events')
  const { waitForInventoryUpdate } = require('../skillpack')
  const client = new EventEmitter()
  const window = new EventEmitter()
  const bot = { _client: client, inventory: { slots: [], on: (...a) => window.on(...a) } }
  setTimeout(() => window.emit('updateSlot', 36), 10)
  const seen = await waitForInventoryUpdate(bot, 120)
  assert.strictEqual(seen.updates, 0)
  assert.strictEqual(seen.source, 'timeout')
})

test('a bot with no packet client cannot confirm anything', async () => {
  const { waitForInventoryUpdate } = require('../skillpack')
  const seen = await waitForInventoryUpdate({ inventory: { slots: [] } }, 120)
  assert.strictEqual(seen.updates, 0)
  assert.strictEqual(seen.source, 'no_client')
})

// Gordon's false positive: he already owns a table, so a resync that re-sends it mentions item 332.
// Nothing changed, so the server-backed delta is zero and the craft must stay unverified.
test('a resync containing only the pre-existing table does not verify', async () => {
  const { EventEmitter } = require('node:events')
  const { waitForInventoryUpdate, copyServerSlots, countByType, applyServerPacket, deltaMatches } = require('../skillpack')
  const client = new EventEmitter()
  const slots = new Array(46).fill(null)
  slots[36] = { type: 332, count: 1, name: 'crafting_table' }
  slots[37] = { type: 36, count: 8, name: 'oak_planks' }
  const bot = { _client: client, inventory: { slots } }
  const serverSlots = copyServerSlots(bot)
  const serverBefore = countByType(serverSlots)
  const recipeDelta = [{ id: 36, count: -4 }, { id: 332, count: 1 }]
  // Same contents, re-sent. Prediction may have shown +1 table locally; the server says otherwise.
  setTimeout(() => client.emit('window_items', { windowId: 0, items: [{ itemId: 332, count: 1 }, { itemId: 36, count: 8 }] }), 10)
  const seen = await waitForInventoryUpdate(bot, 200, {
    accept: (name, packet) => {
      applyServerPacket(serverSlots, name, packet)
      return deltaMatches(serverBefore, countByType(serverSlots), recipeDelta)
    },
  })
  assert.strictEqual(seen.updates, 0)
  assert.strictEqual(seen.source, 'timeout')
})

test('a server-backed delta matching the recipe verifies the craft', async () => {
  const { EventEmitter } = require('node:events')
  const { waitForInventoryUpdate, copyServerSlots, countByType, applyServerPacket, deltaMatches } = require('../skillpack')
  const client = new EventEmitter()
  const slots = new Array(46).fill(null)
  slots[36] = { type: 36, count: 8, name: 'oak_planks' }
  const bot = { _client: client, inventory: { slots } }
  const serverSlots = copyServerSlots(bot)
  const serverBefore = countByType(serverSlots)
  const recipeDelta = [{ id: 36, count: -4 }, { id: 332, count: 1 }]
  setTimeout(() => client.emit('set_slot', { windowId: 0, slot: 36, item: { itemId: 36, count: 4 } }), 10)
  setTimeout(() => client.emit('set_slot', { windowId: 0, slot: 37, item: { itemId: 332, count: 1 } }), 20)
  const seen = await waitForInventoryUpdate(bot, 500, {
    accept: (name, packet) => {
      applyServerPacket(serverSlots, name, packet)
      return deltaMatches(serverBefore, countByType(serverSlots), recipeDelta)
    },
  })
  assert.strictEqual(seen.updates, 1)
  assert.strictEqual(seen.source, 'server_packet')
})
