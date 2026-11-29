'use strict'
// The actual skills. Each one is deliberately small: check what it needs, do one thing,
// then measure whether the world changed. Nothing here decides *which* skill runs.

const { define } = require('./skills')
const { countBag, bestPickaxe, mineOre, ORES } = require('./mine')

const FUEL = ['coal', 'charcoal', 'oak_planks', 'spruce_planks', 'birch_planks', 'oak_log', 'spruce_log']
const FURNACE_BLOCKS = ['furnace', 'blast_furnace']
const SMELT_FUEL_PER_ITEM = 1 // one coal smelts eight, but fuel math stays conservative

function bag(bot) {
  return countBag(bot)
}

function itemId(bot, name) {
  const item = bot.registry && bot.registry.itemsByName && bot.registry.itemsByName[name]
  return item ? item.id : null
}

function nearby(bot, names, maxDistance = 4) {
  if (!bot.findBlock) return null
  const ids = names.map(name => itemId(bot, name)).filter(id => id !== null)
  if (!ids.length) return null
  return bot.findBlock({ matching: ids, maxDistance })
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

define('inventory', {
  args: {},
  async check() { return { ok: true } },
  async run(bot) {
    return { status: 'arrived', evidence: { verified: true, items: bag(bot) } }
  },
})

define('find_blocks', {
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
      status: 'arrived',
      evidence: { verified: true, blocks: found.map(p => ({ x: p.x, y: p.y, z: p.z })) },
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
  async run(bot, args) {
    return mineOre(bot, args.ore, { wanted: args.wanted })
  },
})

define('craft', {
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
    const recipes = bot.recipesFor(id, null, args.count, table)
    if (!recipes.length) {
      return { ok: false, reason: table ? 'recipe_unavailable' : 'no_crafting_table_nearby' }
    }
    return { ok: true }
  },
  async run(bot, args, context = {}) {
    const id = itemId(bot, args.item)
    const table = context.table !== undefined ? context.table : nearby(bot, ['crafting_table'], 4)
    const recipe = bot.recipesFor(id, null, args.count, table)[0]
    const before = bag(bot)
    await bot.craft(recipe, args.count, table)
    const gained = (bag(bot)[args.item] || 0) - (before[args.item] || 0)
    return {
      status: 'arrived',
      evidence: { verified: gained >= args.count, gained, wanted: args.count, usedTable: !!table },
    }
  },
})

define('smelt', {
  args: {
    item: { type: 'string', required: true, maxLength: 64 },
    count: { type: 'number', default: 1 },
  },
  timeoutMs: 120000,
  async check(bot, args) {
    if (itemId(bot, args.item) === null) return { ok: false, reason: 'unknown_item' }
    const furnace = nearby(bot, FURNACE_BLOCKS, 4)
    if (!furnace) return { ok: false, reason: 'no_furnace_nearby' }
    const have = bag(bot)
    if (!FUEL.some(name => (have[name] || 0) > 0)) return { ok: false, reason: 'no_fuel' }
    const ore = ORES.iron && null // placeholder: input is decided by the caller's plan
    return { ok: true, furnace }
  },
  async run(bot, args, context = {}) {
    const inputName = args.item.endsWith('_ingot') ? `raw_${args.item.slice(0, -6)}` : null
    if (!inputName || itemId(bot, inputName) === null) {
      return { status: 'failed', evidence: { verified: false, reason: 'no_smelt_source' } }
    }
    const furnaceBlock = context.furnace || nearby(bot, FURNACE_BLOCKS, 4)
    if (!furnaceBlock) return { status: 'failed', evidence: { verified: false, reason: 'no_furnace_nearby' } }
    const have = bag(bot)
    if ((have[inputName] || 0) < args.count) {
      return { status: 'failed', evidence: { verified: false, reason: 'not_enough_input', have: have[inputName] || 0 } }
    }

    const before = bag(bot)
    const furnace = await bot.openFurnace(furnaceBlock)
    try {
      await furnace.putInput(itemId(bot, inputName), null, args.count)
      const fuelName = FUEL.find(name => (bag(bot)[name] || 0) > 0)
      await furnace.putFuel(itemId(bot, fuelName), null, SMELT_FUEL_PER_ITEM * args.count)
      const deadline = Date.now() + 45000
      while (Date.now() < deadline) {
        const output = furnace.outputItem ? furnace.outputItem() : null
        if (output && output.count >= args.count) break
        await sleep(1000)
      }
      await furnace.takeOutput()
    } finally {
      await furnace.close()
    }
    const after = bag(bot)
    const gained = (after[args.item] || 0) - (before[args.item] || 0)
    return {
      status: 'arrived',
      evidence: { verified: gained >= args.count, gained, wanted: args.count, from: inputName },
    }
  },
})

define('toss', {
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
    const before = bag(bot)
    // Face the recipient when we know where they are, so the drop lands near them.
    if (context.target && bot.entity && bot.lookAt) {
      try { await bot.lookAt(context.target.offset(0, 1.6, 0), true) } catch (error) { /* aim is best effort */ }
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

module.exports = {}
