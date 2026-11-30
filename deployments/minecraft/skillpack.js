'use strict'
// The actual skills. Each one is deliberately small: check what it needs, do one thing,
// then measure whether the world changed. Nothing here decides *which* skill runs.

const { define } = require('./skills')
const { countBag, bestPickaxe, mineOre, ORES } = require('./mine')
const { fuelIn, fuelCapacity, pickFuel } = require('./fuel')
const { SMELT } = require('./prereq')

const FURNACE_BLOCKS = ['furnace', 'blast_furnace']

// Gordon's point: "oak_planks went 4 -> 3" cannot distinguish leftover stock, mixed plank
// inputs, and a reporting bug. Count the whole bag by item id, before and after, and name the
// recipe actually chosen.
// Gordon: a shaped recipe's inputs live in inShape, and prismarine-recipe writes consumption as a
// negative count, so "-1 oak_log" is expected, not a bug. The open question is the crafting grid:
// mineflayer moves materials through slots 0-4 and predicts the output locally, so a plank left in
// the grid or a server correction is invisible from the bag alone. Snapshot all of it.
// A craft is confirmed by the server's own inventory update, not by a sleep. Wait up to a deadline
// for that update; if it never comes, the craft stays unverified and is never retried automatically,
// because the materials may already be gone.
// Listen on the raw client packets, not on an inventory event: `windowUpdate` no longer exists in
// mineflayer 4.x (prismarine-windows HISTORY: "update event changed from windowUpdate to updateSlot"),
// and the window's updateSlot also fires for the client's own craft prediction. set_slot,
// window_items and set_player_inventory are server truth only, which is exactly what a receipt needs.
function notchId(item) {
  if (!item) return null
  if (item.itemId !== undefined && item.itemId !== null) return item.itemId
  if (item.id !== undefined && item.id !== null) return item.id
  return null
}

// A packet only counts if it mentions the item we asked for. An unrelated slot update (food, armor,
// another stack) arriving while the craft is in flight must not turn a local prediction into a
// receipt, and a full window resync counts because it carries the output slot too.
function packetMentionsItem(packet, wantId) {
  if (!packet || wantId === undefined || wantId === null) return false
  if (Array.isArray(packet.items)) return packet.items.some(item => notchId(item) === wantId)
  if (packet.contents) return notchId(packet.contents) === wantId
  if (packet.item) return notchId(packet.item) === wantId
  return false
}

// The player inventory as the SERVER described it: seeded from the slots at craft start, then updated
// only from server packets. Mineflayer's own bag is not used here, because it already contains the
// client's predicted output — and a predicted craft must never become its own receipt.
function serverInvToWindowSlot (slotId) {
  if (slotId <= 8) return slotId + 36
  if (slotId >= 36 && slotId <= 39) return 44 - slotId
  if (slotId === 40) return 45
  return slotId
}

function copyServerSlots (bot) {
  const slots = (bot.inventory && bot.inventory.slots) || []
  return slots.map(item => (item ? { type: item.type, count: item.count } : null))
}

function countByType (slots) {
  const counts = {}
  for (const item of slots || []) {
    if (!item || !item.count) continue
    // Slots arrive in two shapes: our own entries ({type}) and raw notch items ({itemId}).
    const id = item.type !== undefined ? item.type : notchId(item)
    if (id === null || id === undefined || id <= 0) continue
    counts[id] = (counts[id] || 0) + item.count
  }
  return counts
}

// The delta must be satisfied by real inventory slots. Window slot 0 is the 2x2 crafting RESULT and
// 1-4 are the grid: a result sitting there has not been delivered, and counting it would confirm a
// craft that only exists inside the crafting window. The cursor is not a slot in this array at all.
function countInventorySlots (slots) {
  const out = {}
  for (let index = 9; index <= 44; index++) {
    const item = slots && slots[index]
    if (!item || !item.count) continue
    const id = item.type !== undefined ? item.type : notchId(item)
    if (id === null || id === undefined || id <= 0) continue
    out[id] = (out[id] || 0) + item.count
  }
  return out
}

function applyServerPacket (slots, packetName, packet) {
  if (!slots || !packet) return
  if (packetName === 'window_items') {
    if (packet.windowId !== 0) return
    // A full resync is the server's whole truth, including "the bag is empty": that is what a craft
    // whose result sits on the cursor looks like. Undecodable entries throw in notchEntry and the
    // caller discards the packet, so an empty resync that reaches here is real emptiness, not a
    // parse failure — and refusing it leaves a stale log in a shadow the server has moved past.
    const items = (packet.items || []).map(notchEntry)
    slots.length = 0
    for (const item of items) slots.push(item)
    return
  }
  if (packetName === 'set_slot') {
    if (packet.windowId !== 0) return
    if (packet.slot < 0 || packet.slot >= slots.length) return
    slots[packet.slot] = notchEntry(packet.item)
    return
  }
  if (packetName === 'set_player_inventory') {
    const index = serverInvToWindowSlot(packet.slotId)
    if (index < 0 || index >= slots.length) return
    slots[index] = notchEntry(packet.contents)
  }
}

// Prefer the main inventory over the hotbar so delivering a crafted item cannot disturb the slot
// the player is holding.
function emptyInventorySlot (bot) {
  const inv = (bot && bot.inventory) || {}
  const slots = inv.slots || []
  const start = inv.inventoryStart === undefined ? 9 : inv.inventoryStart
  const end = inv.inventoryEnd === undefined ? 45 : inv.inventoryEnd
  const order = []
  for (let i = start; i < end; i++) order.push(i)
  order.sort((a, b) => (a >= 36 ? 1 : 0) - (b >= 36 ? 1 : 0))
  for (const index of order) if (!slots[index]) return index
  return null
}

// The craft result ends up on the CURSOR, and on this server mineflayer's own put-away click does
// not land (see craft.js `grabResult` -> `putAway(0)`). Click an empty slot to place it, then let
// the receipt wait for the server's own set_slot. A failed or impossible click is reported, never
// papered over: an item on the cursor is NOT delivered, so the craft must stay unverified.
async function putAwayCursor (bot, beforeClick, serverCursor, force) {
  // The server's cursor is the authority. mineflayer's selectedItem is a local guess and has
  // reported "put away" while the server still held the result, so it is only a fallback for when
  // the server has not spoken yet.
  const fromServer = !!(serverCursor && serverCursor.type)
  const local = bot.inventory && bot.inventory.selectedItem
  const cursor = fromServer
    ? { type: serverCursor.type, count: serverCursor.count }
    : (local ? { type: local.type, count: local.count } : null)
  // `force` exists only for the deliberate stress run: prove our own put-away click can deliver,
  // instead of waiting for the timing bug to hand us a failure by chance.
  if (!cursor && !force) return { needed: false, ok: null, cursorSource: 'none' }
  const item = cursor ? { id: cursor.type, count: cursor.count } : null
  if (bot.currentWindow) return { needed: true, ok: false, reason: 'window_open', item, cursorSource: fromServer ? 'server' : 'local' }
  const slot = emptyInventorySlot(bot)
  if (slot === null) return { needed: true, ok: false, reason: 'no_empty_slot', item, cursorSource: fromServer ? 'server' : 'local' }
  if (typeof bot.clickWindow !== 'function') return { needed: true, ok: false, reason: 'no_click', item, cursorSource: fromServer ? 'server' : 'local' }
  // The stateId the click will carry: a click sent on a stale one is answered with a full resync
  // instead of a slot update, which looks exactly like a silent put-away failure.
  let stateIdSeen = null
  const client = bot._client
  const onState = packet => {
    if (packet && packet.stateId !== undefined) stateIdSeen = packet.stateId
  }
  if (client && typeof client.on === 'function') {
    client.on('window_items', onState)
    client.on('set_slot', onState)
  }
  // The flag has to be up before the click is sent: the server's confirming packet is a direct
  // response to this click and can land before the promise resolves.
  if (typeof beforeClick === 'function') beforeClick()
  try {
    await bot.clickWindow(slot, 0, 0)
  } catch (error) {
    if (client && typeof client.removeListener === 'function') {
      client.removeListener('window_items', onState)
      client.removeListener('set_slot', onState)
    }
    return { needed: true, ok: false, slot, reason: String((error && error.message) || error), item, cursorSource: fromServer ? 'server' : 'local' }
  }
  const left = bot.inventory && bot.inventory.selectedItem
  return {
    needed: true,
    forced: !!force,
    ok: !left,
    slot,
    item,
    cursorSource: fromServer ? 'server' : 'local',
    stateIdSeen,
    cursorLeft: left ? { id: left.type, count: left.count } : null,
  }
}

// The server's own view of the cursor. mineflayer does not handle either of these packets (no
// `set_cursor_item` listener in lib/), so `inventory.selectedItem` is a purely local guess and must
// never be the thing that decides a receipt. Since 1.21.2 the cursor arrives as `set_cursor_item`
// (field: `contents`); older servers reported it as `set_slot` on window -1. Both are tracked, and
// whichever the version sends decides.
function trackServerCursor (bot) {
  const client = bot && bot._client
  if (!client || typeof client.on !== 'function') {
    return { seen: () => false, current: () => null, source: () => 'none', off: () => {} }
  }
  let seen = false
  let current = null
  let source = 'none'
  const handlers = []
  const consume = (packet, name) => {
    if (name === 'set_cursor_item') {
      current = notchEntry(packet && packet.contents)
      seen = true
      source = 'set_cursor_item'
    } else if (name === 'window_items' && packet && packet.windowId === 0) {
      // The full resync carries the server's cursor as carriedItem. Without it, a put-away the
      // server rejected leaves us with no server-backed cursor at all and delivery stays unproven.
      if (packet.carriedItem === undefined) return
      current = notchEntry(packet.carriedItem)
      seen = true
      source = 'window_items:carriedItem'
    } else if (name === 'set_slot' && packet && packet.windowId === -1) {
      current = notchEntry(packet.item)
      seen = true
      source = 'set_slot:-1'
    } else {
      return
    }
    if (process.env.PACKET_DEBUG) {
      console.log('[cursor] ' + source + ' -> ' + JSON.stringify(current))
    }
  }
  for (const name of ['set_cursor_item', 'set_slot', 'window_items']) {
    const handler = packet => consume(packet, name)
    client.on(name, handler)
    handlers.push([name, handler])
  }
  return {
    seen: () => seen,
    current: () => current,
    source: () => source,
    off: () => handlers.forEach(([name, handler]) => client.removeListener(name, handler)),
  }
}

// Bounded record of what the server actually said around a craft, so a failure can be diagnosed
// from the receipt instead of a second run.
function tracePackets (bot, cap = 64) {
  const client = bot && bot._client
  if (!client || typeof client.on !== 'function') return { entries: [], off: () => {} }
  const entries = []
  const names = ['set_slot', 'window_items', 'set_player_inventory', 'set_cursor_item']
  const started = Date.now()
  const handlers = []
  for (const name of names) {
    const handler = packet => {
      if (entries.length >= cap) return
      const item = packet && (packet.item || packet.contents)
      let summary = '-'
      if (item && typeof item === 'object') {
        const id = item.itemId !== undefined ? item.itemId : item.type
        const count = item.count !== undefined ? item.count : item.itemCount
        summary = id + 'x' + (count === undefined ? '?' : count)
      } else if (Array.isArray(packet && packet.items)) {
        // A resync hides its contents in a 46-slot array. Print where the real items sit so a
        // failed delta points at a slot instead of being guessed at.
        const held = packet.items.map((it, i) => [i, it]).filter(([, it]) => {
          if (!it) return false
          const id = it.itemId !== undefined ? it.itemId : it.type
          return typeof id === 'number' && id > 0
        }).map(([i, it]) => {
          const id = it.itemId !== undefined ? it.itemId : it.type
          const count = it.count !== undefined ? it.count : it.itemCount
          return i + ':' + id + 'x' + (count === undefined ? '?' : count)
        })
        summary = packet.items.length + ' items [' + held.join(',') + ']'
        const carried = packet.carriedItem
        const carriedId = carried && (carried.itemId !== undefined ? carried.itemId : carried.type)
        if (carriedId !== undefined && carriedId > 0) {
          const cCount = carried.count !== undefined ? carried.count : carried.itemCount
          summary += ' cursor=' + carriedId + 'x' + (cCount === undefined ? '?' : cCount)
        }
      }
      entries.push({
        ms: Date.now() - started,
        name,
        windowId: packet && packet.windowId !== undefined ? packet.windowId : null,
        slot: packet && (packet.slot !== undefined ? packet.slot : packet.slotId),
        // The stateId the server is on: a click sent with a stale one is rejected with a resync,
        // which is the difference between "put-away failed" and "put-away never reached the server".
        stateId: packet && packet.stateId !== undefined ? packet.stateId : null,
        item: summary,
      })
    }
    client.on(name, handler)
    handlers.push([name, handler])
  }
  return {
    entries,
    off: () => handlers.forEach(([name, handler]) => client.removeListener(name, handler)),
  }
}

// Outbound clicks, not just inbound packets. A put-away the server ignores and one that was never
// sent look identical from clientbound traffic alone, so wrap `_client.write` and record every
// window_click with the stateId it carried. That is what shows whether mineflayer's own put-away
// went out and whether ours raced it.
function traceClicks (bot, cap = 32) {
  const client = bot && bot._client
  if (!client || typeof client.write !== 'function') return { entries: [], off: () => {} }
  const entries = []
  const started = Date.now()
  const original = client.write
  const wrapped = function (name, params) {
    if (entries.length < cap && name === 'window_click' && params) {
      const cur = params.cursorItem
      const curId = cur && (cur.itemId !== undefined ? cur.itemId : cur.type)
      const curCount = cur && (cur.count !== undefined ? cur.count : cur.itemCount)
      entries.push({
        ms: Date.now() - started,
        windowId: params.windowId,
        slot: params.slot,
        button: params.mouseButton,
        mode: params.mode,
        stateId: params.stateId === undefined ? null : params.stateId,
        cursor: curId ? curId + 'x' + curCount : '-',
      })
    }
    return original.call(this, name, params)
  }
  client.write = wrapped
  return {
    entries,
    off: () => { if (client.write === wrapped) client.write = original },
  }
}

function notchEntry (item) {
  // Raw protocol items carry itemId; already-parsed prismarine items carry type. Accept both, or a
  // resync silently looks empty and the receipt never matches anything.
  const id = item && item.type !== undefined && item.type !== null ? item.type : notchId(item)
  // id 0 is air and is what several encodings use for an empty slot; counting it as an item would
  // let a resync blank the whole shadow into a zero delta.
  if (id === null || id === undefined || id <= 0) return null
  // Since 1.20.5 a raw Slot carries itemCount, not count; only prismarine's Item.fromNotch turns it
  // into count. A count that cannot be read is a decoding failure and must never be read as zero:
  // that is exactly how a real craft turns into "the server sent nothing".
  const count = item.count !== undefined && item.count !== null ? item.count : item.itemCount
  if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) {
    throw new Error('unparseable_item_count')
  }
  if (count === 0) return null
  return { type: id, count }
}

// Compare the server-backed bag against the recipe's own delta: output must rise by its count and
// every ingredient must fall by its count. A resync that merely re-sends items we already had
// matches nothing, which is the difference between "the server agrees a craft happened" and
// "the server mentioned an item".
function deltaMatches (before, after, recipeDelta) {
  if (!Array.isArray(recipeDelta) || !recipeDelta.length) return false
  for (const entry of recipeDelta) {
    const was = before[entry.id] || 0
    const now = after[entry.id] || 0
    if (entry.count > 0 && now - was < entry.count) return false
    if (entry.count < 0 && was - now < -entry.count) return false
  }
  return true
}

// Shadow of the player inventory that moves only on server packets, with a match predicate that is
// RE-EVALUATED on demand. The craft path needs that: packets can land while `bot.craft()` is still
// running, and a waiter created only afterwards would miss them and time out on a good craft.
function trackServerInventory (bot, shadow, matches, count = countByType) {
  const client = bot && bot._client
  if (!client || typeof client.on !== 'function') {
    return { packets: () => 0, matched: () => false, check: () => false, wait: async () => false, off: () => {} }
  }
  const names = ['set_slot', 'window_items', 'set_player_inventory']
  let packets = 0
  let matched = false
  const waiters = []
  const check = () => {
    if (matched) return true
    const ok = matches(count(shadow), packets)
    if (ok) {
      matched = true
      waiters.splice(0).forEach(fn => fn())
    }
    return matched
  }
  const handlers = []
  let parseErrors = 0
  let lastParseError = null
  for (const name of names) {
    const handler = packet => {
      if (packet && packet.windowId !== undefined && name !== 'set_player_inventory' && packet.windowId !== 0) return
      packets++
      // Apply to a copy: a packet we cannot decode must not half-move the shadow. Applying part of
      // it is how a real craft turns into a zero delta; record the failure and leave the shadow be.
      const copy = shadow.slice()
      try {
        applyServerPacket(copy, name, packet)
      } catch (err) {
        parseErrors++
        lastParseError = { packet: name, message: String(err && err.message) }
        return
      }
      shadow.length = 0
      for (const item of copy) shadow.push(item)
      check()
    }
    client.on(name, handler)
    handlers.push([name, handler])
  }
  return {
    packets: () => packets,
    matched: () => matched,
    parseErrors: () => parseErrors,
    lastParseError: () => lastParseError,
    check,
    wait: ms => new Promise(resolve => {
      if (matched) return resolve(true)
      const timer = setTimeout(() => resolve(false), ms)
      waiters.push(() => {
        clearTimeout(timer)
        resolve(true)
      })
    }),
    off: () => handlers.forEach(([name, handler]) => client.removeListener(name, handler)),
  }
}

function waitForInventoryUpdate(bot, deadlineMs, { itemId: wantId, accept } = {}) {
  return new Promise(resolve => {
    const client = bot && bot._client
    if (!client || typeof client.on !== 'function') {
      return resolve({ updates: 0, ms: 0, source: 'no_client' })
    }
    const names = ['set_slot', 'window_items', 'set_player_inventory']
    const started = Date.now()
    let done = false
    const off = () => names.forEach(name => client.removeListener(name, onPacket))
    const onPacket = (packet, name) => {
      if (done) return
      if (accept && accept(name, packet) !== true) return
      if (!accept && !packetMentionsItem(packet, wantId)) return
      done = true
      off()
      clearTimeout(timer)
      resolve({ updates: 1, ms: Date.now() - started, source: 'server_packet' })
    }
    const timer = setTimeout(() => {
      if (done) return
      done = true
      off()
      resolve({ updates: 0, ms: Date.now() - started, source: 'timeout' })
    }, deadlineMs)
    names.forEach(name => client.on(name, packet => {
      if (process.env.PACKET_DEBUG) {
        console.log('[pkt] ' + name + ' window=' + (packet && packet.windowId) +
          ' slot=' + (packet && (packet.slot !== undefined ? packet.slot : packet.slotId)) +
          ' items=' + (packet && packet.items ? packet.items.length : '-'))
      }
      onPacket(packet, name)
    }))
  })
}

function craftSnapshot(bot) {
  const slots = []
  for (const index of [36, 37, 38, 39, 40]) {
    const slot = bot.inventory && bot.inventory.slots ? bot.inventory.slots[index] : null
    slots.push(slot ? { id: slot.type, name: itemName(bot, slot.type), count: slot.count } : null)
  }
  const cursor = bot.inventory && bot.inventory.selectedItem
    ? { id: bot.inventory.selectedItem.type, name: itemName(bot, bot.inventory.selectedItem.type), count: bot.inventory.selectedItem.count }
    : null
  return { bag: bagById(bot), slots0to4: slots, cursor }
}

function bagById(bot) {
  const out = {}
  const items = (bot.inventory && bot.inventory.items) ? bot.inventory.items() : []
  for (const it of items) out[it.type] = (out[it.type] || 0) + it.count
  return out
}

function itemName(bot, id) {
  const item = bot.registry && bot.registry.items && bot.registry.items[id]
  return (item && item.name) || String(id)
}

function idDelta(before, after) {
  const out = {}
  const keys = new Set(Object.keys(before).concat(Object.keys(after)))
  for (const key of keys) {
    const change = (after[key] || 0) - (before[key] || 0)
    if (change !== 0) out[key] = { name: null, change }
  }
  return out
}

function bag(bot) {
  return countBag(bot)
}

function itemId(bot, name) {
  const item = bot.registry && bot.registry.itemsByName && bot.registry.itemsByName[name]
  return item ? item.id : null
}

// Items and blocks have different id spaces (oak_log is item 134, block 49). Searching for a
// block with an item id silently matches nothing, which reads as "nothing is there".
function blockId(bot, name) {
  const block = bot.registry && bot.registry.blocksByName && bot.registry.blocksByName[name]
  return block ? block.id : null
}

function nearby(bot, names, maxDistance = 4) {
  if (!bot.findBlock) return null
  const ids = names.map(name => blockId(bot, name)).filter(id => id !== null)
  if (!ids.length) return null
  return bot.findBlock({ matching: ids, maxDistance })
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function aborted(context) {
  return !!(context && context.signal && context.signal.aborted)
}

// A stop the owner asked for is a cancellation. A stop the game imposed (death) is a failure:
// the action did not happen and the caller must not read it as "we chose to stop".
function cancelled(context) {
  const reason = (context && context.abortReason && context.abortReason()) || 'aborted'
  if (reason === 'died') return { status: 'failed', evidence: { verified: false, reason: 'died' } }
  return { status: 'cancelled', evidence: { verified: false, reason } }
}

define('inventory', {
  moves: false,
  args: {},
  async check() { return { ok: true } },
  async run(bot) {
    return { status: 'arrived', evidence: { verified: true, items: bag(bot) } }
  },
})

define('find_blocks', {
  moves: false,
  args: {
    name: { type: 'string', required: true, maxLength: 64 },
    radius: { type: 'number', default: 32 },
    count: { type: 'number', default: 8 },
  },
  async check(bot, args) {
    if (!bot.registry || !bot.registry.blocksByName[args.name]) return { ok: false, reason: 'unknown_block' }
    return { ok: true }
  },
  async run(bot, args) {
    const id = bot.registry.blocksByName[args.name].id
    const found = bot.findBlocks({ matching: id, maxDistance: args.radius, count: args.count })
    return {
      status: gained >= args.count && confirmed ? 'arrived' : 'unverified',
      evidence: { verified: true, blocks: found.map(p => ({ x: p.x, y: p.y, z: p.z })) },
    }
  },
})


// Digging fells the block; the log becomes an item entity on the ground. Walking off without
// standing on it is how a real drop turns into "dug:1, gained:0" and a false failure.
async function pickupDrops(bot, itemName) {
  if (!bot || !bot.entity || !bot.entity.position) return 0
  const near = (bot.entity && bot.entity.position) || null
  const drops = Object.values(bot.entities || {}).filter(e =>
    e && e.name === 'item' && e.position && near && e.position.distanceTo(near) < 8)
  for (const e of drops) {
    const label = e.metadata && e.metadata[8] ? e.metadata[8] : null
    if (itemName && label && label.itemId) {
      const def = bot.registry && bot.registry.items && bot.registry.items[label.itemId]
      if (def && def.name && def.name !== itemName) continue
    }
    try {
      if (bot.pathfinder && bot.pathfinder.goto) {
        const { goals } = require('mineflayer-pathfinder')
        await bot.pathfinder.goto(new goals.GoalNear(e.position.x, e.position.y, e.position.z, 0))
      }
    } catch (error) { /* the wait below still gives pickup a chance */ }
    await sleep(700)
  }
  return drops.length
}

define('collect_block', {
  args: { block: { type: 'string', required: true, maxLength: 64 } },
  timeoutMs: 30000,
  async check(bot, { block }) {
    return { ok: /^[a-z0-9_]+_log$/.test(block) && itemId(bot, block) != null &&
      !!bot.inventory?.slots && !!bot.tool && !!bot.pathfinder, reason: 'collection_unavailable' }
  },
  async run(bot, { block }, context) {
    const { collectOne } = require('./collection')
    const { collectBlock } = await import('./vendor/mindcraft/src/agent/library/skills.js')
    const id = itemId(bot, block)
    const shadow = copyServerSlots(bot)
    const before = countInventorySlots(shadow)[id] || 0
    const tracker = trackServerInventory(bot, shadow,
      counts => (counts[id] || 0) > before, countInventorySlots)
    const scoped = Object.create(bot, {
      output: { value: '', writable: true },
      modes: { value: { isOn: () => false } },
      interrupt_code: { get: () => context.signal.aborted },
      tool: { value: { equipForBlock: target => {
        context.signal.throwIfAborted()
        return bot.tool.equipForBlock(target, { getFromChest: false })
      } } },
      collectBlock: { value: { collect: target => collectOne(bot, target, context.signal) } },
    })
    try {
      context.signal.throwIfAborted()
      const collected = await collectBlock(scoped, block, 1, null, bot.logCollectionRadius)
      if (aborted(context)) return cancelled(context)
      const verified = collected && await tracker.wait(1500)
      if (aborted(context)) return cancelled(context)
      return verified
        ? { status: 'arrived', evidence: { verified: true, item: block } }
        : { status: 'failed', evidence: { verified: false, reason: 'no_server_confirmed_pickup' } }
    } finally {
      tracker.off()
    }
  },
})

define('chop', {
  args: {
    log: { type: 'string', default: 'oak_log', maxLength: 64 },
    wanted: { type: 'number', default: 1 },
    radius: { type: 'number', default: 32 },
  },
  timeoutMs: 180000,
  async check(bot, args) {
    if (blockId(bot, args.log) === null) return { ok: false, reason: 'unknown_block' }
    if (!bot.dig) return { ok: false, reason: 'no_dig' }
    return { ok: true }
  },
  async run(bot, args, context = {}) {
    const before = bag(bot)
    const gained = () => (bag(bot)[args.log] || 0) - (before[args.log] || 0)
    const targetBlock = blockId(bot, args.log)
    let dug = 0
    let reason = null
    const tried = new Set()

    while (dug < args.wanted) {
      if (aborted(context)) return cancelled(context)
      // Several candidates, not one: GoalGetToBlock needs the exact stand next to the trunk,
      // and a single blocked tree would otherwise end the whole trip as 'unreachable'.
      const candidates = bot.findBlocks
        ? bot.findBlocks({ matching: targetBlock, maxDistance: args.radius, count: 8 })
        : []
      const next = candidates.find(position => !tried.has(`${position.x},${position.y},${position.z}`))
      if (!next) { reason = 'no_more_logs'; break }
      tried.add(`${next.x},${next.y},${next.z}`)
      const block = bot.blockAt ? bot.blockAt(next) : { position: next }
      const from = bot.entity && bot.entity.position
      console.log('[chop] try', next.x, next.y, next.z, 'from', from && Math.round(from.x), from && Math.round(from.y), from && Math.round(from.z))
      const started = Date.now()
      try {
        if (bot.pathfinder && bot.pathfinder.goto) {
          const { goals } = require('mineflayer-pathfinder')
          await bot.pathfinder.goto(new goals.GoalNear(next.x, next.y, next.z, 2))
        }
        console.log('[chop] reached in', Date.now() - started, 'ms')
      } catch (error) {
        console.log('[chop] goto failed after', Date.now() - started, 'ms:', error && error.message)
        reason = 'unreachable'
        continue
      }
      if (aborted(context)) return cancelled(context)
      try {
        await bot.dig(block)
      } catch (error) {
        reason = 'dig_failed'
        continue
      }
      dug += 1
      reason = null
      // The server hands the drop over on its own tick; give it a moment before counting.
      await sleep(500)
      // Then stand on it: a felled trunk drops an item entity, not an inventory slot.
      if (gained() < args.wanted) await pickupDrops(bot, args.log)
    }

    const after = bag(bot)
    const delta = {}
    for (const name of Object.keys(after)) {
      const change = (after[name] || 0) - (before[name] || 0)
      if (change > 0) delta[name] = change
    }
    const got = gained()
    if (got >= args.wanted) {
      return { status: 'arrived', evidence: { verified: true, dug, gainedItems: delta } }
    }
    return {
      status: 'failed',
      evidence: { verified: false, reason: reason || 'not_enough_logs', dug, gainedItems: delta, wanted: args.wanted },
    }
  },
})

define('mine', {
  args: {
    ore: { type: 'string', required: true },
    wanted: { type: 'number', default: 1 },
  },
  timeoutMs: 180000,
  async check(bot, args) {
    if (!ORES[args.ore]) return { ok: false, reason: 'unknown_ore' }
    if (bestPickaxe(bot) < 1) return { ok: false, reason: 'no_pickaxe' }
    return { ok: true }
  },
  async run(bot, args, context = {}) {
    const before = bag(bot)
    // mineOre owns the digging loop; ask it to stop between blocks if the turn was abandoned.
    const outcome = await mineOre(bot, args.ore, {
      wanted: args.wanted,
      shouldStop: () => aborted(context),
    })
    if (outcome.status === 'cancelled') return cancelled(context)
    const after = bag(bot)
    const delta = {}
    for (const name of Object.keys(after)) {
      const gained = (after[name] || 0) - (before[name] || 0)
      if (gained > 0) delta[name] = gained
    }
    return { status: outcome.status, evidence: Object.assign({}, outcome.evidence, { gainedItems: delta }) }
  },
})

define('craft', {
  moves: false,
  args: {
    item: { type: 'string', required: true, maxLength: 64 },
    count: { type: 'number', default: 1 },
  },
  timeoutMs: 60000,
  async check(bot, args) {
    const id = itemId(bot, args.item)
    if (id === null) return { ok: false, reason: 'unknown_item' }
    if (!bot.recipesFor) return { ok: false, reason: 'no_recipe_lookup' }
    const table = nearby(bot, ['crafting_table'], 4)
    const recipes = bot.recipesFor(id, null, 1, table)
    if (!recipes.length) {
      return { ok: false, reason: table ? 'recipe_unavailable' : 'no_crafting_table_nearby' }
    }
    return { ok: true }
  },
  async run(bot, args, context = {}) {
    if (aborted(context)) return cancelled(context)
    const id = itemId(bot, args.item)
    const table = context.table !== undefined ? context.table : nearby(bot, ['crafting_table'], 4)
    const recipe = bot.recipesFor(id, null, 1, table)[0]
    // bot.craft takes the number of crafts, not the number of items. A recipe that yields 4
    // needs one batch for 4 wanted, not four.
    const perCraft = (recipe.result && recipe.result.count) || 1
    const batches = Math.ceil(args.count / perCraft)
    if (aborted(context)) return cancelled(context)
    const before = bag(bot)
    const snapshotBefore = craftSnapshot(bot)
    const live = bot.inventory && bot.inventory.slots
    // Subscribe BEFORE the craft: the server's inventory update can land while craft() is still
    // running, and a listener attached afterwards only ever sees the timeout.
    const wantId = recipe.result && recipe.result.id
    // Server-backed view of the player inventory: seeded before the craft, then moved ONLY by server
    // packets. Mineflayer's own bag is not used for matching, because it also carries the client's
    // craft prediction, and a prediction must never become its own receipt. A resync that merely
    // re-sends what we already had produces no delta and confirms nothing.
    const serverShadow = live ? copyServerSlots(bot) : null
    const beforeCounts = serverShadow ? countInventorySlots(serverShadow) : null
    const recipeDelta = (recipe && recipe.delta) || []
    // Until the output actually lands in a slot, no packet may confirm anything: an item on the
    // cursor is not delivered. This flag holds the gate closed until the put-away attempt is done.
    let deliveryAttempted = false
    // Bounded wait; the env override exists so tests do not spend five seconds proving a timeout.
    const receiptMs = Number(process.env.CRAFT_RECEIPT_MS) > 0 ? Number(process.env.CRAFT_RECEIPT_MS) : 5000
    const cursorTrack = live ? trackServerCursor(bot) : null
    const trace = live ? tracePackets(bot) : null
    const clickTrace = live ? traceClicks(bot) : null
    // Matches are evaluated against the server shadow only, and only once a delivery attempt has
    // been issued: an item on the cursor is not delivered, so no packet may confirm it.
    const tracker = live
      ? trackServerInventory(
        bot,
        serverShadow,
        (counts) => deliveryAttempted && deltaMatches(beforeCounts, counts, recipeDelta),
        countInventorySlots,
      )
      : null
    // FORCE_PUTAWAY stress mode: mineflayer's craft calls bot.putAway() itself, so suppressing it for
    // the duration of the craft is the only way to be sure the click under test is OURS.
    const forcePutAway = process.env.FORCE_PUTAWAY === '1'
    const originalPutAway = bot.putAway
    if (live && forcePutAway && typeof bot.putAway === 'function') bot.putAway = async () => {}
    try {
      if (bot.version && !table) {
        const { initializeData } = await import('./vendor/mindcraft/src/utils/mcdata.js')
        const { craftRecipe } = await import('./vendor/mindcraft/src/agent/library/skills.js')
        initializeData(bot.version)
        const scoped = Object.create(bot, {
          output: { value: '', writable: true },
          armorManager: { value: { equipAll() {} } },
          recipesFor: { value: (_id, _metadata, _count, requestedTable) => requestedTable ? [] : [recipe] },
          craft: { value: (selected, count) => {
            context.signal?.throwIfAborted()
            return bot.craft(selected, count, null)
          } },
        })
        await craftRecipe(scoped, args.item, batches)
      } else {
        await bot.craft(recipe, batches, table)
      }
    } finally {
      if (bot.putAway !== originalPutAway) bot.putAway = originalPutAway
    }
    // The server answers a craft with a full resync, and that resync carries the server's cursor.
    // Give it a moment before deciding what to put away: clicking on the strength of the local
    // selectedItem is how the result stayed on the cursor while mineflayer believed it was gone.
    if (live && !forcePutAway) await sleep(250)
    if (live && forcePutAway) {
      // Wait only for the server's first cursor report, not for mineflayer's put-away to land: the
      // whole point is to send our own click while the result is still on the server's cursor.
      const waitFrom = Date.now()
      while (Date.now() - waitFrom < 500 && !(cursorTrack && cursorTrack.seen())) await sleep(10)
    }
    const cursorAfterCraft = bot.inventory && bot.inventory.selectedItem
      ? { id: bot.inventory.selectedItem.type, count: bot.inventory.selectedItem.count }
      : null
    const serverCursorAfterCraft = cursorTrack ? cursorTrack.current() : null
    const putAway = live
      ? await putAwayCursor(bot, () => { deliveryAttempted = true }, serverCursorAfterCraft, forcePutAway)
      : { needed: false, ok: null }
    deliveryAttempted = true
    const snapshotAfter = craftSnapshot(bot)
    // The local prediction and the server's own update are different facts; wait for the latter.
    // Only worth waiting when there is a real inventory behind it.
    let snapshotSettled = snapshotAfter
    let update = { updates: 0, ms: 0, source: 'timeout' }
    if (live) {
      // Check first: packets may have matched while craft() was still running. Only wait when the
      // server state does not already satisfy the recipe.
      tracker.check()
      if (!tracker.matched()) await tracker.wait(receiptMs)
      update = {
        updates: tracker.matched() ? 1 : 0,
        packets: tracker.packets(),
        source: tracker.matched() ? 'server_packet' : 'timeout',
      }
      if (process.env.PACKET_DEBUG) {
        console.log('[receipt] packets=' + update.packets + ' matched=' + tracker.matched() +
          ' counts=' + JSON.stringify(countByType(serverShadow)))
      }
      snapshotSettled = craftSnapshot(bot)
    }
    const afterIds = snapshotSettled.bag
    const gained = (bag(bot)[args.item] || 0) - (before[args.item] || 0)
    const afterCounts = serverShadow ? countInventorySlots(serverShadow) : null
    const deltaOk = serverShadow ? deltaMatches(beforeCounts, afterCounts, recipeDelta) : true
    // Cursor state from the SERVER when it told us. If a put-away was needed and the server never
    // reported the cursor, delivery is UNPROVEN: the receipt cannot say the item left it, so it
    // fails closed rather than trusting mineflayer's local guess. When nothing was on the cursor
    // there is no delivery question to prove, so the local model does not gate the craft at all.
    const serverCursorSeen = !!(cursorTrack && cursorTrack.seen())
    const serverCursor = cursorTrack ? cursorTrack.current() : null
    const putAwayNeeded = !!(putAway && putAway.needed)
    const cursorUnproven = putAwayNeeded && !serverCursorSeen
    const cursorHeld = serverCursorSeen ? !!serverCursor : putAwayNeeded
    const confirmed = !live || (update.updates > 0 && deltaOk && !cursorHeld)
    if (trace) trace.off()
    if (clickTrace) clickTrace.off()
    if (cursorTrack) cursorTrack.off()
    if (tracker) tracker.off()
    const delta = idDelta(snapshotBefore.bag, afterIds)
    for (const key of Object.keys(delta)) delta[key].name = itemName(bot, Number(key))
    const ingredients = (recipe.ingredients || []).map(i => ({
      id: i.id, name: itemName(bot, i.id), count: i.count,
    }))
    return {
      status: 'arrived',
      evidence: {
        verified: gained >= args.count && confirmed, gained, wanted: args.count, batches, perCraft, usedTable: !!table,
        inventoryUpdate: update, recipeDelta,
        recipe: {
          resultId: recipe.result && recipe.result.id,
          resultCount: perCraft,
          ingredients,
          inShape: (recipe.inShape || []).map(row => row.map(c => (c ? c.id : null))),
        },
        recipeDelta: (recipe.delta || []).map(d => ({ id: d.id, name: itemName(bot, d.id), count: d.count })),
        bagBeforeById: snapshotBefore.bag,
        bagAfterById: afterIds,
        idDelta: delta,
        slotsBefore: snapshotBefore.slots0to4,
        slotsAfter: snapshotAfter.slots0to4,
        slotsSettled: snapshotSettled.slots0to4,
        cursorBefore: snapshotBefore.cursor,
        cursorAfterCraft,
        cursorAfter: snapshotAfter.cursor,
        cursorSettled: snapshotSettled.cursor,
        cursorHeld,
        cursorUnproven,
        cursorSource: serverCursorSeen ? cursorTrack.source() : (putAwayNeeded ? 'unknown' : 'not_needed'),
        cursorServer: serverCursor,
        cursorPutAway: putAway,
        serverCountsBefore: beforeCounts,
        serverCountsAfter: afterCounts,
        packetTrace: trace ? trace.entries : [],
        clickTrace: clickTrace ? clickTrace.entries : [],
      },
    }
  },
})

define('smelt', {
  moves: false,
  args: {
    item: { type: 'string', required: true, maxLength: 64 },
    count: { type: 'number', default: 1 },
  },
  timeoutMs: 120000,
  async check(bot, args) {
    if (itemId(bot, args.item) === null) return { ok: false, reason: 'unknown_item' }
    const source = SMELT[args.item] && SMELT[args.item].from
    if (!source) return { ok: false, reason: 'no_smelt_recipe' }
    const furnace = nearby(bot, FURNACE_BLOCKS, 4)
    if (!furnace) return { ok: false, reason: 'no_furnace_nearby' }
    const have = bag(bot)
    if ((have[source] || 0) < args.count) {
      return { ok: false, reason: 'not_enough_input', have: have[source] || 0, need: args.count }
    }
    // Enough fuel is checked before the furnace is opened, not after the input is loaded.
    if (!pickFuel(have, args.count)) {
      return { ok: false, reason: 'not_enough_fuel', need: args.count, capacity: fuelCapacity(have) }
    }
    return { ok: true, furnace }
  },
  async run(bot, args, context = {}) {
    if (aborted(context)) return cancelled(context)
    const source = SMELT[args.item] && SMELT[args.item].from
    if (!source) return { status: 'failed', evidence: { verified: false, reason: 'no_smelt_recipe' } }
    const furnaceBlock = context.furnace || nearby(bot, FURNACE_BLOCKS, 4)
    if (!furnaceBlock) return { status: 'failed', evidence: { verified: false, reason: 'no_furnace_nearby' } }

    const have = bag(bot)
    if ((have[source] || 0) < args.count) {
      return { status: 'failed', evidence: { verified: false, reason: 'not_enough_input', have: have[source] || 0 } }
    }
    const fuel = pickFuel(have, args.count)
    if (!fuel) {
      return { status: 'failed', evidence: { verified: false, reason: 'not_enough_fuel', capacity: fuelCapacity(have) } }
    }

    const before = bag(bot)
    const furnace = await bot.openFurnace(furnaceBlock)
    let loaded = false
    try {
      // The await above can outlive the turn. Recheck before every mutation, and say plainly
      // what was already in the furnace when we stopped caring.
      if (aborted(context)) {
        return { status: 'cancelled', evidence: { verified: false, reason: 'aborted', opened: true, input_loaded: false } }
      }
      await furnace.putInput(itemId(bot, source), null, args.count)
      loaded = true
      if (aborted(context)) {
        return { status: 'cancelled', evidence: { verified: false, reason: 'aborted', opened: true, input_loaded: true } }
      }
      await furnace.putFuel(itemId(bot, fuel.name), null, fuel.count)
      const deadline = Date.now() + 45000
      while (Date.now() < deadline) {
        if (aborted(context)) {
          return { status: 'cancelled', evidence: { verified: false, reason: 'aborted', opened: true, input_loaded: loaded, fuel_loaded: true } }
        }
        const output = furnace.outputItem ? furnace.outputItem() : null
        if (output && output.count >= args.count) break
        await sleep(500)
      }
      if (aborted(context)) {
        return { status: 'cancelled', evidence: { verified: false, reason: 'aborted', opened: true, input_loaded: loaded, fuel_loaded: true } }
      }
      await furnace.takeOutput()
    } finally {
      await furnace.close()
    }

    const after = bag(bot)
    const gained = (after[args.item] || 0) - (before[args.item] || 0)
    return {
      status: 'arrived',
      evidence: {
        verified: gained >= args.count,
        gained, wanted: args.count, from: source,
        fuel: fuel.name, fuelUsed: fuel.count,
      },
    }
  },
})

define('toss', {
  moves: false,
  args: {
    item: { type: 'string', required: true, maxLength: 64 },
    count: { type: 'number', default: 1 },
  },
  async check(bot, args) {
    if (itemId(bot, args.item) === null) return { ok: false, reason: 'unknown_item' }
    const have = bag(bot)[args.item] || 0
    if (have < args.count) return { ok: false, reason: 'not_enough_items', have }
    return { ok: true }
  },
  async run(bot, args, context = {}) {
    if (aborted(context)) return cancelled(context)
    const before = bag(bot)
    // Face the recipient when we know where they are, so the drop lands near them.
    if (context.target && bot.entity && bot.lookAt) {
      try { await bot.lookAt(context.target.offset(0, 1.6, 0), true) } catch (error) { /* aim is best effort */ }
      // lookAt is an await: the turn may have been abandoned while we were turning.
      if (aborted(context)) return cancelled(context)
    }
    await bot.toss(itemId(bot, args.item), null, args.count)
    const lost = (before[args.item] || 0) - (bag(bot)[args.item] || 0)
    return {
      status: 'arrived',
      // Verified means the items left the bag. It does NOT mean anyone picked them up.
      evidence: { verified: lost >= args.count, tossed: lost, delivered: false },
    }
  },
})

module.exports = { waitForInventoryUpdate, packetMentionsItem, copyServerSlots, countByType, applyServerPacket, deltaMatches, trackServerInventory }
