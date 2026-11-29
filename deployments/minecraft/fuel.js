'use strict'
// One fuel list, shared by the planner and the executor. Two lists drifted apart once
// already (prereq demanded coal while skillpack accepted charcoal), which is exactly how a
// plan and the action it authorises start disagreeing.

const FUEL_ITEMS = new Set([
  'coal', 'charcoal', 'coal_block', 'stick', 'bamboo',
  'oak_planks', 'spruce_planks', 'birch_planks', 'jungle_planks',
  'acacia_planks', 'dark_oak_planks', 'mangrove_planks', 'cherry_planks',
  'pale_oak_planks', 'bamboo_planks', 'crimson_planks', 'warped_planks',
  'oak_log', 'spruce_log', 'birch_log', 'jungle_log', 'acacia_log',
  'dark_oak_log', 'mangrove_log', 'cherry_log', 'pale_oak_log',
  'oak_wood', 'spruce_wood', 'birch_wood', 'jungle_wood', 'acacia_wood',
  'dark_oak_wood', 'mangrove_wood', 'cherry_wood',
  'stripped_oak_log', 'stripped_spruce_log', 'stripped_birch_log',
  'stripped_jungle_log', 'stripped_acacia_log', 'stripped_dark_oak_log',
  'stripped_mangrove_log', 'stripped_cherry_log', 'stripped_pale_oak_log',
])

function isFuel(name) {
  if (typeof name !== 'string') return false
  if (FUEL_ITEMS.has(name)) return true
  return /(_planks|_log|_wood|_stem|_hyphae)$/.test(name)
}

/** The first fuel the bag actually holds, or null. */
function fuelIn(holdings) {
  return Object.keys(holdings || {}).find(isFuel) || null
}

module.exports = { FUEL_ITEMS, isFuel, fuelIn }
