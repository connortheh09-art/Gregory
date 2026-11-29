'use strict'
// One fuel table, shared by the planner and the executor. Burn values are items smelted per
// unit of fuel, so "how much fuel" is arithmetic instead of a guess.
//
// Nether wood is deliberately absent: crimson and warped planks, stems and hyphae are
// fireproof and the furnace refuses them. Listing them made the plan say "ready" and the
// smelt fail only after the 120 s timeout.

const BURN_EXPLICIT = {
  coal: 8,
  charcoal: 8,
  coal_block: 80,
  stick: 0.5,
  bamboo: 0.25,
  ladder: 1.5,
  crafting_table: 1.5,
  sapling: 0.5,
}

// Overworld wood only. `bamboo_planks` is real wood-like fuel; bamboo stems are not.
const OVERWORLD = '(?:oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|pale_oak|bamboo)'
const WOOD = new RegExp(`^(?:stripped_)?${OVERWORLD}_(?:planks|log|wood)$`)

function burnValue(name) {
  if (typeof name !== 'string') return 0
  if (Object.prototype.hasOwnProperty.call(BURN_EXPLICIT, name)) return BURN_EXPLICIT[name]
  if (WOOD.test(name)) return 1.5
  return 0
}

function isFuel(name) {
  return burnValue(name) > 0
}

/** Highest-value fuel the bag holds, or null. */
function fuelIn(holdings) {
  const names = Object.keys(holdings || {}).filter(name => isFuel(name) && (holdings[name] || 0) > 0)
  return names.sort((a, b) => burnValue(b) - burnValue(a))[0] || null
}

/** How many items the whole bag's fuel could smelt. */
function fuelCapacity(holdings) {
  let total = 0
  for (const [name, count] of Object.entries(holdings || {})) {
    total += burnValue(name) * (count || 0)
  }
  return total
}

/** How many units of this fuel are needed for `items`, rounded up. */
function fuelNeeded(items, name) {
  const value = burnValue(name)
  return value > 0 ? Math.ceil(items / value) : Infinity
}

/** The cheapest sufficient fuel stack for `items`, or null when the bag cannot cover it. */
function pickFuel(holdings, items) {
  const names = Object.keys(holdings || {})
    .filter(name => isFuel(name) && (holdings[name] || 0) > 0)
    .sort((a, b) => burnValue(b) - burnValue(a))
  for (const name of names) {
    const count = Math.ceil(items / burnValue(name))
    if ((holdings[name] || 0) >= count) return { name, count, items }
  }
  return null
}

module.exports = { BURN_EXPLICIT, burnValue, isFuel, fuelIn, fuelCapacity, fuelNeeded, pickFuel }
