'use strict'
// Deterministic prerequisite lookup, one level deep. A 12B model is fine at choosing
// between options and bad at reconstructing crafting chains from memory, so the chain comes
// from data and the model only picks. Offline: minecraft-data ships the 1.21.11 recipes.
//
// Deliberately NOT recursive yet. Full expansion of 1.21.11 data produced wrong counts
// (27 iron ingots for a bucket, 4 logs for 2 sticks) because recipe variants differ in
// output count and some carry tag ingredients. Until variant scoring handles output counts
// and tags properly, report the direct recipe plus the obvious smelt step, and let the
// caller ask again after the bag changes.

const SMELT = {
  iron_ingot: { from: 'raw_iron', fuel: 'coal' },
  gold_ingot: { from: 'raw_gold', fuel: 'coal' },
  copper_ingot: { from: 'raw_copper', fuel: 'coal' },
  glass: { from: 'sand', fuel: 'coal' },
  charcoal: { from: 'oak_log', fuel: 'oak_log' },
  stone: { from: 'cobblestone', fuel: 'coal' },
}

function itemName(data, id) {
  const item = data.items[id]
  return item ? item.name : null // null = a tag id, not an item
}

/** Flatten one recipe variant into {name: count} plus tag slots we cannot resolve. */
function ingredientsOf(data, variant) {
  const counts = {}
  const tags = []
  const add = (id, count) => {
    const name = itemName(data, id)
    if (name) counts[name] = (counts[name] || 0) + count
    else tags.push(`unresolved_tag:${id}`)
  }
  const each = cell => {
    if (Array.isArray(cell)) add(cell[0], cell[1] || 1)
    else if (typeof cell === 'number') add(cell, 1)
    // strings such as '#null' are empty grid slots
  }
  for (const row of variant.inShape || []) for (const cell of row) each(cell)
  for (const ingredient of variant.ingredients || []) each(ingredient)
  // Shaped recipes in 1.21.11 data carry the grid in inShape, not ingredients.
  return { counts, tags }
}

function shortfall(counts, have) {
  let missing = 0
  for (const [name, count] of Object.entries(counts)) {
    missing += Math.max(0, count - (have[name] || 0))
  }
  return missing
}

/** Usable variants only: ingredients we can see, no tag slots, and a real output count. */
function variantsFor(data, name) {
  const item = data.itemsByName[name]
  if (!item) throw new Error(`unknown item ${name}`)
  const recipes = data.recipes[item.id]
  if (!recipes || !recipes.length) return []
  return recipes
    .map(variant => {
      const { counts, tags } = ingredientsOf(data, variant)
      return {
        counts, tags,
        out: (variant.result && variant.result.count) || 1,
        table: !!variant.requiresTable,
      }
    })
    .filter(variant => Object.keys(variant.counts).length > 0 && variant.tags.length === 0)
}

/**
 * What it takes to get `count` of `name`: the direct recipe (scaled to the requested count),
 * what is short, and the smelt step if the item comes from a furnace.
 */
function planItem(data, name, have = {}, count = 1) {
  if (!data.itemsByName[name]) throw new Error(`unknown item ${name}`)
  const held = have[name] || 0
  const short = Math.max(0, count - held)
  const plan = {
    item: name, want: count, have: held,
    short: {}, craft: null, smelt: null, needs: [], tags: [],
  }
  if (!short) return plan

  // Smelting wins over crafting for anything that comes out of a furnace. 1.21.11 also has a
  // storage recipe (iron_block -> 9 iron_ingot), and preferring it reports "1 iron_block"
  // when the bot actually needs raw ore.
  const smelt = SMELT[name]
  if (smelt) {
    plan.smelt = { from: smelt.from, fuel: smelt.fuel }
    plan.needs.push('furnace', `fuel:${smelt.fuel}`)
    const raw = Math.max(0, short - (have[smelt.from] || 0))
    if (raw) {
      plan.short[smelt.from] = raw
      plan.had = plan.had || {}
      plan.had[smelt.from] = have[smelt.from] || 0
    }
    return plan
  }

  const variants = variantsFor(data, name)
  if (variants.length) {
    // Cheapest to satisfy first; ties go to the variant that yields more per craft.
    const best = variants
      .map(variant => Object.assign({}, variant, { gap: shortfall(variant.counts, have) }))
      .sort((a, b) => a.gap - b.gap || b.out - a.out)[0]
    const batches = Math.ceil(short / best.out)
    plan.craft = { batches, out: best.out, ingredients: best.counts, table: best.table }
    if (best.table) plan.needs.push('crafting_table')
    for (const [ingredient, perBatch] of Object.entries(best.counts)) {
      const needed = perBatch * batches
      const missing = Math.max(0, needed - (have[ingredient] || 0))
      if (missing) {
        plan.short[ingredient] = missing
        plan.had = plan.had || {}
        plan.had[ingredient] = have[ingredient] || 0
        const smelt = SMELT[ingredient]
        if (smelt) plan.needs.push(`smelt ${ingredient} from ${smelt.from}`, `fuel:${smelt.fuel}`, 'furnace')
      }
    }
    return plan
  }

  plan.short[name] = short
  return plan
}

/** One sentence the planner can hand to the model without inventing anything. */
function describe(plan) {
  if (plan.want <= plan.have) return 'already have it'
  const entries = Object.entries(plan.short)
  if (!entries.length) return `${plan.item}: prerequisites satisfied`
  const had = plan.had || {}
  const items = entries.map(([name, count]) => `${count} ${name} (have ${had[name] || 0})`)
  const notes = plan.needs.filter(Boolean)
  return `missing ${items.join(', ')}${notes.length ? '; needs ' + [...new Set(notes)].join(', ') : ''}`
}

module.exports = { planItem, describe, ingredientsOf, variantsFor, SMELT }
