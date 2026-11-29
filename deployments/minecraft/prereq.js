'use strict'
// Deterministic prerequisite lookup, one level deep. The model chooses between options;
// the chain comes from data. Offline: minecraft-data ships the 1.21.11 recipes.
//
// Four things this file refuses to do, because probing real data showed all four lying:
//  - say "satisfied" while a furnace, fuel or table is missing
//  - call a recipe table-free because the data omits requiresTable (it always omits it)
//  - prefer deepslate over cobblestone when both satisfy the same slot
//  - claim a fuel requirement after he already has fuel

const SMELT = {
  iron_ingot: { from: 'raw_iron' },
  gold_ingot: { from: 'raw_gold' },
  copper_ingot: { from: 'raw_copper' },
  glass: { from: 'sand' },
  stone: { from: 'cobblestone' },
  charcoal: { from: 'oak_log' },
}

const EASY_ORDER = ['cobblestone', 'stone', 'oak_planks', 'stick', 'iron_ingot', 'cobbled_deepslate']

const { isFuel, fuelIn, fuelCapacity, pickFuel } = require('./fuel')

function itemName(data, id) {
  const item = data.items[id]
  return item ? item.name : null // null = a tag id, not an item
}

/** Flatten one recipe variant: ingredient counts, unresolvable tag slots, grid shape. */
function ingredientsOf(data, variant) {
  const counts = {}
  const tags = []
  const add = cell => {
    let id
    let count
    if (Array.isArray(cell)) { id = cell[0]; count = cell[1] || 1 }
    else if (typeof cell === 'number') { id = cell; count = 1 }
    else return // strings such as '#null' are empty grid slots
    const name = itemName(data, id)
    if (name) counts[name] = (counts[name] || 0) + count
    else tags.push(`unresolved_tag:${id}`)
  }
  const grid = Array.isArray(variant.inShape) ? variant.inShape : []
  for (const row of grid) for (const cell of row) add(cell)
  for (const ingredient of variant.ingredients || []) add(ingredient)
  return {
    counts, tags,
    width: grid.reduce((max, row) => Math.max(max, row.length), 0),
    height: grid.length,
    cells: grid.reduce((sum, row) => sum + row.length, 0) + (variant.ingredients || []).length,
  }
}

function shortfall(counts, have) {
  let missing = 0
  for (const [name, count] of Object.entries(counts)) {
    missing += Math.max(0, count - (have[name] || 0))
  }
  return missing
}

function ease(counts) {
  let score = 0
  for (const name of Object.keys(counts)) {
    const rank = EASY_ORDER.indexOf(name)
    score += rank === -1 ? EASY_ORDER.length : rank
  }
  return score
}

/** Usable variants: visible ingredients, no tag slots, real output count, derived table need. */
function variantsFor(data, name) {
  const item = data.itemsByName[name]
  if (!item) throw new Error(`unknown item ${name}`)
  const recipes = data.recipes[item.id]
  if (!recipes || !recipes.length) return []
  return recipes
    .map(variant => {
      const { counts, tags, width, height, cells } = ingredientsOf(data, variant)
      // 1.21.11 data carries no requiresTable field at all, so derive it from the grid:
      // anything wider or taller than 2, or a shapeless recipe with more than 4 inputs,
      // cannot be made in the 2x2 inventory grid.
      const table = !!variant.requiresTable || width > 2 || height > 2 || (height === 0 && cells > 4)
      return { counts, tags, out: (variant.result && variant.result.count) || 1, table }
    })
    .filter(variant => Object.keys(variant.counts).length > 0 && variant.tags.length === 0)
}

function fuelInBag(have) {
  return fuelIn(have)
}

/**
 * What it takes to get `count` of `name`.
 * opts.table / opts.furnace say what the caller already has in reach; both default to false,
 * so a plan never claims readiness on an assumption.
 */
function planItem(data, name, have = {}, count = 1, opts = {}) {
  if (!data.itemsByName[name]) throw new Error(`unknown item ${name}`)
  const held = have[name] || 0
  const short = Math.max(0, count - held)
  const plan = {
    item: name, want: count, have: held, short: {}, had: {},
    craft: null, smelt: null, alternatives: [],
    needsTable: false, needsFurnace: false, fuel: null, unmet: [], ready: false,
  }
  if (!short) { plan.ready = true; return plan }

  const best = variantsFor(data, name)
    .map(variant => Object.assign({}, variant, { gap: shortfall(variant.counts, have), ease: ease(variant.counts) }))
    .sort((a, b) => a.gap - b.gap || a.ease - b.ease || b.out - a.out)[0]

  const smelt = SMELT[name]
  const rawHave = smelt ? (have[smelt.from] || 0) : 0
  // Smelting is the honest path for furnace outputs, unless a recipe he can already complete
  // exists (storage blocks, nuggets) and no raw ore is in the bag.
  const useSmelt = !!smelt && (rawHave > 0 || !(best && best.gap === 0))
  plan.fuel = fuelInBag(have)

  if (useSmelt) {
    plan.smelt = { from: smelt.from, have: rawHave }
    const missingRaw = Math.max(0, short - rawHave)
    if (missingRaw) { plan.short[smelt.from] = missingRaw; plan.had[smelt.from] = rawHave }
    if (!opts.furnace) { plan.needsFurnace = true; plan.unmet.push('furnace') }
    // Enough fuel, not merely some: a stick smelts half an item, bamboo a quarter. The fuel
    // has to cover every ingot still needed, including the ones worth of raw ore not yet mined.
    const toSmelt = short
    if (toSmelt > 0 && !pickFuel(have, toSmelt)) plan.unmet.push('fuel')
    return finish(plan)
  }

  if (best) {
    plan.craft = { batches: Math.ceil(short / best.out), out: best.out, ingredients: best.counts, table: best.table }
    plan.alternatives = [...new Set(variantsFor(data, name)
      .filter(variant => variant !== best)
      .map(variant => Object.keys(variant.counts).join('+')))].slice(0, 3)
    if (best.table && !opts.table) { plan.needsTable = true; plan.unmet.push('crafting_table') }
    let smeltIngredient = false
    for (const [ingredient, perBatch] of Object.entries(best.counts)) {
      const needed = perBatch * Math.ceil(short / best.out)
      const missing = Math.max(0, needed - (have[ingredient] || 0))
      if (!missing) continue
      plan.short[ingredient] = missing
      plan.had[ingredient] = have[ingredient] || 0
      if (SMELT[ingredient]) smeltIngredient = true
    }
    if (smeltIngredient) {
      if (!opts.furnace) { plan.needsFurnace = true; plan.unmet.push('furnace') }
      let toSmelt = 0
      for (const [ingredient, missing] of Object.entries(plan.short)) {
        if (SMELT[ingredient]) toSmelt += missing
      }
      if (toSmelt > 0 && !pickFuel(have, toSmelt)) plan.unmet.push('fuel')
    }
    return finish(plan)
  }

  plan.short[name] = short
  plan.had[name] = held
  return finish(plan)
}

function finish(plan) {
  plan.unmet = [...new Set(plan.unmet)]
  plan.ready = !Object.keys(plan.short).length && !plan.unmet.length
  return plan
}

/** One sentence the planner can hand to the model without inventing anything. */
function describe(plan) {
  const items = Object.entries(plan.short).map(([name, count]) => `${count} ${name} (have ${plan.had[name] || 0})`)
  if (plan.ready) {
    return plan.want <= plan.have ? 'already have it' : `${plan.item}: prerequisites satisfied`
  }
  const notes = []
  if (plan.smelt) notes.push(`smelt ${plan.item} from ${plan.smelt.from}`)
  if (plan.needsTable) notes.push('a crafting table')
  if (plan.needsFurnace) notes.push('a furnace')
  if (plan.unmet.includes('fuel')) notes.push(`fuel (${plan.fuel || 'coal, charcoal, or planks'})`)
  const head = items.length ? `missing ${items.join(', ')}` : `${plan.item}: not ready`
  return `${head}${notes.length ? '; needs ' + notes.join(', ') : ''}`
}

module.exports = { planItem, describe, ingredientsOf, variantsFor, SMELT, isFuel }
