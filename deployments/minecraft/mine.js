'use strict'
// Mining beyond movement: find the ore, check the tool, dig it, and count what actually
// landed in the bag. A dig that yields nothing is a failure, never an arrival.

const ORES = {
  iron: ['iron_ore', 'deepslate_iron_ore'],
  coal: ['coal_ore', 'deepslate_coal_ore'],
  copper: ['copper_ore', 'deepslate_copper_ore'],
  gold: ['gold_ore', 'deepslate_gold_ore', 'nether_gold_ore'],
  diamond: ['diamond_ore', 'deepslate_diamond_ore'],
  redstone: ['redstone_ore', 'deepslate_redstone_ore'],
  lapis: ['lapis_ore', 'deepslate_lapis_ore'],
  emerald: ['emerald_ore', 'deepslate_emerald_ore'],
  stone: ['stone', 'cobblestone', 'deepslate'],
}

// Drops are not always the block name. Only what the game really yields counts.
const DROPS = {
  iron_ore: ['raw_iron'],
  deepslate_iron_ore: ['raw_iron'],
  copper_ore: ['raw_copper'],
  deepslate_copper_ore: ['raw_copper'],
  gold_ore: ['raw_gold'],
  deepslate_gold_ore: ['raw_gold'],
  diamond_ore: ['diamond'],
  deepslate_diamond_ore: ['diamond'],
  emerald_ore: ['emerald'],
  deepslate_emerald_ore: ['emerald'],
  coal_ore: ['coal'],
  deepslate_coal_ore: ['coal'],
  redstone_ore: ['redstone'],
  deepslate_redstone_ore: ['redstone'],
  lapis_ore: ['lapis_lazuli'],
  deepslate_lapis_ore: ['lapis_lazuli'],
  stone: ['cobblestone'],
  deepslate: ['cobblestone'],
  cobblestone: ['cobblestone'],
}

const PICKAXE_TIER = {
  wooden_pickaxe: 1, stone_pickaxe: 2, iron_pickaxe: 3,
  golden_pickaxe: 2, diamond_pickaxe: 4, netherite_pickaxe: 5,
}

// Minimum pickaxe tier each block needs. Anything lower cannot drop it.
const NEEDS_TIER = {
  iron_ore: 2, deepslate_iron_ore: 2, copper_ore: 2, deepslate_copper_ore: 2,
  lapis_ore: 2, deepslate_lapis_ore: 2,
  gold_ore: 3, deepslate_gold_ore: 3, diamond_ore: 3, deepslate_diamond_ore: 3,
  redstone_ore: 3, deepslate_redstone_ore: 3, emerald_ore: 3, deepslate_emerald_ore: 3,
  stone: 1, cobblestone: 1, deepslate: 1,
}

function countBag(bot) {
  const bag = {}
  for (const item of bot.inventory ? bot.inventory.items() : []) {
    bag[item.name] = (bag[item.name] || 0) + item.count
  }
  return bag
}

function bestPickaxe(bot) {
  let tier = 0
  for (const item of bot.inventory ? bot.inventory.items() : []) {
    tier = Math.max(tier, PICKAXE_TIER[item.name] || 0)
  }
  return tier
}

function blockIds(bot, names) {
  return names.map(name => {
    const block = bot.registry && bot.registry.blocksByName && bot.registry.blocksByName[name]
    if (!block) throw new Error(`unknown block ${name}`)
    return block.id
  })
}

function findOre(bot, kind, { radius = 32, count = 16 } = {}) {
  const names = ORES[kind]
  if (!names) throw new Error(`unknown ore ${kind}`)
  if (!bot.findBlocks) throw new Error('bot lacks findBlocks')
  const found = bot.findBlocks({ matching: blockIds(bot, names), maxDistance: radius, count })
  const here = bot.entity.position
  return found
    .map(position => ({
      name: bot.blockAt ? (bot.blockAt(position) || {}).name : undefined,
      x: position.x, y: position.y, z: position.z,
      distance: Math.hypot(position.x - here.x, position.y - here.y, position.z - here.z),
    }))
    .sort((a, b) => a.distance - b.distance)
}

/**
 * Mine until `wanted` drops of the ore are actually in the bag.
 * Returns {status, evidence:{gained, attempted, reason}} and never claims a drop it
 * did not count.
 */
async function mineOre(bot, kind, { wanted = 3, radius = 32, maxBlocks = 16, shouldStop = null } = {}) {
  const names = ORES[kind]
  if (!names) throw new Error(`unknown ore ${kind}`)
  const needed = Math.min(...names.map(n => NEEDS_TIER[n] || 0))
  if (bestPickaxe(bot) < needed) {
    return { status: 'failed', evidence: { reason: 'no_pickaxe', needed_tier: needed } }
  }
  const targets = findOre(bot, kind, { radius, count: maxBlocks })
  if (!targets.length) return { status: 'failed', evidence: { reason: 'no_ore_in_range', attempted: 0 } }

  const before = countBag(bot)
  let attempted = 0
  for (const target of targets) {
    // Stop between blocks when the turn has been abandoned; never keep digging for a
    // caller that already gave up.
    if (shouldStop && shouldStop()) {
      return { status: 'cancelled', evidence: { verified: false, reason: 'aborted', attempted } }
    }
    if (gain(before, countBag(bot), kind) >= wanted) break
    const block = bot.blockAt ? bot.blockAt(target) : null
    if (!block) continue
    attempted += 1
    if (bot.pathfinder) {
      const { goals } = require('mineflayer-pathfinder')
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('approach timed_out')), 30000)
        bot.pathfinder.setGoal(new goals.GoalNear(target.x, target.y, target.z, 1))
        const done = () => { clearTimeout(timer); bot.removeListener('goal_reached', done); resolve() }
        bot.on('goal_reached', done)
      }).catch(() => {})
    }
    // Walking is an await too: the caller may have abandoned the turn on the way there.
    if (shouldStop && shouldStop()) {
      return { status: 'cancelled', evidence: { verified: false, reason: 'aborted', attempted } }
    }
    try {
      await bot.dig(block)
    } catch (error) {
      continue
    }
  }
  const gained = gain(before, countBag(bot), kind)
  return {
    status: gained >= wanted ? 'arrived' : 'failed',
    evidence: {
      gained, wanted, attempted,
      reason: gained >= wanted ? undefined : 'not_enough_ore',
    },
  }
}

function gain(before, after, kind) {
  // Several block names can drop the same item (iron_ore and deepslate_iron_ore both give
  // raw_iron), so de-duplicate the drops or the same delta is counted twice.
  const drops = new Set()
  for (const name of ORES[kind]) {
    for (const drop of (DROPS[name] || [name])) drops.add(drop)
  }
  let total = 0
  for (const drop of drops) {
    total += Math.max(0, (after[drop] || 0) - (before[drop] || 0))
  }
  return total
}

module.exports = { mineOre, findOre, countBag, bestPickaxe, ORES, DROPS }
