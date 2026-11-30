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

// Real 1.21.11 packets carry itemCount, not count: prismarine only turns it into count through
// Item.fromNotch. Reading count alone made every slot look like an item with no amount, which is
// what turned a real craft into "the server sent nothing". These fixtures use the raw shape.
test('raw set_slot with itemCount is counted', () => {
  const { countByType, applyServerPacket } = require('../skillpack')
  const slots = new Array(46).fill(null)
  applyServerPacket(slots, 'set_slot', { windowId: 0, slot: 36, item: { itemId: 36, itemCount: 4 } })
  assert.deepStrictEqual(countByType(slots), { 36: 4 })
})

test('raw window_items with itemCount resyncs the shadow', () => {
  const { countByType, applyServerPacket } = require('../skillpack')
  const slots = new Array(46).fill(null)
  const items = new Array(46).fill(null)
  items[36] = { itemId: 36, itemCount: 4 }
  items[37] = { itemId: 134, itemCount: 1 }
  applyServerPacket(slots, 'window_items', { windowId: 0, items })
  assert.deepStrictEqual(countByType(slots), { 36: 4, 134: 1 })
})

// A count that cannot be read is a decoding failure. Treating it as zero is what let a resync blank
// the shadow; it must raise instead, and the tracker must refuse to apply the packet at all.
test('an item with no readable count raises instead of counting zero', () => {
  const { applyServerPacket } = require('../skillpack')
  const slots = new Array(46).fill(null)
  assert.throws(() => applyServerPacket(slots, 'set_slot', { windowId: 0, slot: 36, item: { itemId: 36 } }),
    /unparseable_item_count/)
})

test('a packet that fails to parse does not move the shadow', async () => {
  const { EventEmitter } = require('node:events')
  const { trackServerInventory } = require('../skillpack')
  const client = new EventEmitter()
  const slots = new Array(46).fill(null)
  slots[36] = { type: 134, count: 1 }
  const shadow = slots.slice()
  const tracker = trackServerInventory({ _client: client }, shadow, () => false, s => s)
  client.emit('set_slot', { windowId: 0, slot: 36, item: { itemId: 36 } })
  assert.strictEqual(tracker.parseErrors(), 1)
  assert.strictEqual(shadow[36].type, 134)
  tracker.off()
})

// The crafted result lands on the cursor, not in the bag. These three tests pin the delivery gate:
// deliver first, then let the server's packet confirm it — and nothing else counts.
function craftFixture({ mode = 'ok' } = {}) {
  const { EventEmitter } = require('node:events')
  const client = new EventEmitter()
  const slots = new Array(46).fill(null)
  slots[36] = { type: 36, count: 4, name: 'oak_planks' }
  const inventory = {
    slots,
    inventoryStart: 9,
    inventoryEnd: 45,
    selectedItem: null,
    items: () => slots.slice(9, 45).filter(Boolean),
  }
  const recipe = {
    result: { id: 332, count: 1 },
    delta: [{ id: 36, count: -4 }, { id: 332, count: 1 }],
    ingredients: [{ id: 36, count: 4 }],
    inShape: [[{ id: 36, count: 1 }, { id: 36, count: 1 }], [{ id: 36, count: 1 }, { id: 36, count: 1 }]],
  }
  const bot = {
    registry: {
      itemsByName: { crafting_table: { id: 332 }, oak_planks: { id: 36 } },
      items: { 332: { name: 'crafting_table' }, 36: { name: 'oak_planks' } },
    },
    _client: client,
    inventory,
    currentWindow: null,
    findBlock: () => ({ position: { x: 0, y: 0, z: 0 }, name: 'crafting_table' }),
    recipesFor: () => [recipe],
    // mineflayer's craft leaves the predicted result on the cursor when the server ignores the
    // put-away click; the bag is untouched.
    craft: async () => {
      // mode 'nocursor': the server put the result away on its own, so nothing is left to deliver —
      // the bag changes are still reported, just no cursor packet.
      if (mode === 'resultslot') {
        // The server reports the output in window slot 0 — the 2x2 RESULT slot, not a bag slot.
        slots[36] = null
        slots[0] = { type: 332, count: 1, name: 'crafting_table' }
        client.emit('set_slot', { windowId: 0, slot: 36, item: { itemId: 36, count: 0 } })
        client.emit('set_slot', { windowId: 0, slot: 0, item: { itemId: 332, count: 1 } })
        return
      }
      if (mode === 'nocursor') {
        slots[36] = null
        slots[9] = { type: 332, count: 1, name: 'crafting_table' }
        client.emit('set_slot', { windowId: 0, slot: 36, item: { itemId: 36, count: 0 } })
        client.emit('set_slot', { windowId: 0, slot: 9, item: { itemId: 332, count: 1 } })
        return
      }
      inventory.selectedItem = { type: 332, count: 1, name: 'crafting_table' }
    },
    clickWindow: async (slot) => {
      if (mode === 'throw') throw new Error('window out of sync')
      if (mode === 'ghost') {
        // Server claims the output exists while our model still holds it on the cursor.
        client.emit('set_slot', { windowId: 0, slot: 36, item: { itemId: 36, count: 0 } })
        client.emit('set_slot', { windowId: 0, slot: 37, item: { itemId: 332, count: 1 } })
        return
      }
      if (mode === 'cursorheld') {
        // The client thinks it delivered the item; the server says the cursor still holds it.
        const item = inventory.selectedItem
        inventory.selectedItem = null
        slots[slot] = item
        client.emit('set_slot', { windowId: 0, slot: 36, item: { itemId: 36, count: 0 } })
        client.emit('set_slot', { windowId: 0, slot, item: { itemId: 332, count: 1 } })
        client.emit('set_cursor_item', { contents: { itemId: 332, count: 1 } })
        return
      }
      const item = inventory.selectedItem
      inventory.selectedItem = null
      slots[slot] = item
      client.emit('set_slot', { windowId: 0, slot: 36, item: { itemId: 36, count: 0 } })
      client.emit('set_slot', { windowId: 0, slot, item: { itemId: 332, count: 1 } })
      // mode 'silent': the server never reports the cursor, so delivery is unproven
      if (mode !== 'silent') client.emit('set_cursor_item', { contents: null })
    },
  }
  return { bot, slots, inventory }
}

test('craft: the cursor result is delivered, and only then does the server packet confirm', async () => {
  const { bot } = craftFixture()
  const out = await invoke(bot, 'craft', { item: 'crafting_table', count: 1 })
  assert.strictEqual(out.status, 'arrived')
  assert.strictEqual(out.evidence.cursorAfterCraft.id, 332)
  assert.strictEqual(out.evidence.cursorPutAway.ok, true)
  assert.strictEqual(out.evidence.cursorHeld, false)
  assert.strictEqual(out.evidence.inventoryUpdate.updates, 1)
  assert.strictEqual(out.evidence.verified, true)
})

test('craft: a failed put-away click leaves the craft unverified', async () => {
  process.env.CRAFT_RECEIPT_MS = '150'
  try {
    const { bot } = craftFixture({ mode: 'throw' })
    const out = await invoke(bot, 'craft', { item: 'crafting_table', count: 1 })
    assert.strictEqual(out.evidence.cursorPutAway.ok, false)
    assert.strictEqual(out.evidence.cursorPutAway.reason, 'window out of sync')
    assert.strictEqual(out.evidence.cursorHeld, true)
    assert.strictEqual(out.evidence.inventoryUpdate.updates, 0)
    assert.strictEqual(out.evidence.verified, false)
  } finally {
    delete process.env.CRAFT_RECEIPT_MS
  }
})

test('craft: a matching server delta cannot confirm an item still on the cursor', async () => {
  process.env.CRAFT_RECEIPT_MS = '200'
  try {
    const { bot } = craftFixture({ mode: 'ghost' })
    const out = await invoke(bot, 'craft', { item: 'crafting_table', count: 1 })
    assert.strictEqual(out.evidence.inventoryUpdate.updates, 1, 'the packets do match the recipe')
    assert.strictEqual(out.evidence.cursorHeld, true)
    assert.strictEqual(out.evidence.verified, false, 'on the cursor is not delivered')
  } finally {
    delete process.env.CRAFT_RECEIPT_MS
  }
})

// Grady's case: mineflayer's cursor model says delivered, the server's set_cursor_item says the
// item is still held. The server wins, and the craft must not verify.
test('craft: the server cursor packet outranks the local cursor model', async () => {
  process.env.CRAFT_RECEIPT_MS = '200'
  try {
    const { bot } = craftFixture({ mode: 'cursorheld' })
    const out = await invoke(bot, 'craft', { item: 'crafting_table', count: 1 })
    assert.strictEqual(out.evidence.inventoryUpdate.updates, 1)
    assert.strictEqual(out.evidence.cursorSource, 'set_cursor_item')
    assert.deepStrictEqual(out.evidence.cursorServer, { type: 332, count: 1 })
    assert.strictEqual(out.evidence.cursorHeld, true)
    assert.strictEqual(out.evidence.verified, false, 'the server still holds it')
  } finally {
    delete process.env.CRAFT_RECEIPT_MS
  }
})

test('craft: a server cursor packet that clears the cursor allows confirmation', async () => {
  const { bot } = craftFixture()
  const out = await invoke(bot, 'craft', { item: 'crafting_table', count: 1 })
  assert.strictEqual(out.evidence.cursorSource, 'set_cursor_item')
  assert.strictEqual(out.evidence.cursorServer, null)
  assert.strictEqual(out.evidence.verified, true)
})

test('craft: the receipt carries the raw server packet sequence', async () => {
  const { bot } = craftFixture()
  const out = await invoke(bot, 'craft', { item: 'crafting_table', count: 1 })
  const names = out.evidence.packetTrace.map(e => e.name)
  assert.ok(names.includes('set_slot'), 'trace must record set_slot, saw ' + JSON.stringify(names))
  assert.ok(names.includes('set_cursor_item'), 'trace must record the cursor packet, saw ' + JSON.stringify(names))
  assert.ok(names.indexOf('set_cursor_item') > names.indexOf('set_slot'), 'ordered by arrival')
})

// Grady's rule: if the server never reports the cursor, the receipt cannot prove the item left it.
// That is a fail-closed case, not a fall back to mineflayer's local guess.
test('craft: a needed put-away with no server cursor packet stays unverified', async () => {
  const { bot } = craftFixture({ mode: 'silent' })
  const out = await invoke(bot, 'craft', { item: 'crafting_table', count: 1 })
  assert.strictEqual(out.evidence.cursorPutAway.ok, true, 'the click itself landed locally')
  assert.strictEqual(out.evidence.cursorUnproven, true)
  assert.strictEqual(out.evidence.cursorSource, 'unknown')
  assert.strictEqual(out.evidence.inventoryUpdate.updates, 1)
  assert.strictEqual(out.evidence.verified, false, 'unproven delivery cannot verify')
})

// The counterpart: nothing was ever on the cursor, so there is no delivery to prove. The local
// model must not gate a craft it has no question about.
test('craft: no put-away needed does not require a cursor packet', async () => {
  const { bot } = craftFixture({ mode: 'nocursor' })
  const out = await invoke(bot, 'craft', { item: 'crafting_table', count: 1 })
  assert.strictEqual(out.evidence.cursorPutAway.needed, false)
  assert.strictEqual(out.evidence.cursorUnproven, false)
  assert.strictEqual(out.evidence.cursorSource, 'not_needed')
  assert.strictEqual(out.evidence.verified, true)
})

// Grady's requirement: the delta must be satisfied by a real inventory slot. An output sitting in the
// crafting result slot has not been delivered to the bag, so it cannot confirm the craft.
test('craft: output in the result slot does not verify', async () => {
  process.env.CRAFT_RECEIPT_MS = '150'
  try {
    const { bot } = craftFixture({ mode: 'resultslot' })
    const out = await invoke(bot, 'craft', { item: 'crafting_table', count: 1 })
    assert.strictEqual(out.evidence.inventoryUpdate.packets, 2, 'the packets arrived')
    assert.strictEqual(out.evidence.inventoryUpdate.matched ?? out.evidence.inventoryUpdate.updates, 0)
    assert.strictEqual(out.evidence.verified, false, 'a result-slot item is not delivered')
  } finally {
    delete process.env.CRAFT_RECEIPT_MS
  }
})
