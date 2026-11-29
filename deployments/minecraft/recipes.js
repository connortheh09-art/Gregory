'use strict'

const ITEM_NAME = /^[a-z0-9_]{1,64}$/
const MAX_OPTIONS = 3

function recipeFacts(bot, name, count) {
  if (typeof name !== 'string' || !ITEM_NAME.test(name) ||
      !Number.isInteger(count) || count < 1 || count > 64) {
    throw new RangeError('canonical item and count from 1 to 64 required')
  }
  const registry = bot?.registry
  if (!bot?.entity || !bot.inventory || !registry?.recipes || !bot.recipesAll) {
    return { item: name, count, status: 'unavailable', options: [] }
  }

  const item = Object.hasOwn(registry.itemsByName, name) && registry.itemsByName[name]
  if (!item) return { item: name, count, status: 'unknown_item', options: [] }

  // recipesFor filters out precisely the recipes we need when ingredients are missing.
  // The truthy table argument includes table recipes, not evidence of a reachable table.
  const recipes = bot.recipesAll(item.id, null, true)
  const inventory = bot.inventory.items().slice()
  const held = inventory.reduce((total, stack) => total + (stack.type === item.id ? stack.count : 0), 0)
  const shortfall = Math.max(0, count - held)
  if (!shortfall) return { item: name, count, held, status: 'in_inventory', options: [] }
  const options = []
  const signatures = new Set()
  for (const recipe of recipes) {
    const batches = Math.ceil(shortfall / recipe.result.count)
    if (!Number.isSafeInteger(batches) || batches < 1 || recipe.result.id !== item.id) continue
    const required = new Map()
    const slots = [...(recipe.inShape || []).flat(), ...(recipe.ingredients || [])]
    if (slots.some(slot => slot.id !== -1 && !registry.items[slot.id])) continue
    for (const { id, metadata } of slots) {
      if (id === -1) continue
      const ingredient = registry.items[id]
      const key = JSON.stringify([id, metadata ?? null])
      const row = required.get(key) || { name: ingredient.name, id, metadata, need: 0 }
      row.need += batches
      required.set(key, row)
    }
    if (!required.size) continue

    // Allocate exact variants before wildcard slots; never count the same stack twice.
    const remaining = inventory.map(stack => stack.count)
    const ingredients = [...required.values()]
      .sort((a, b) => Number(a.metadata == null) - Number(b.metadata == null))
      .map(({ name, id, metadata, need }) => {
        let have = 0
        inventory.forEach((stack, index) => {
          if (stack.type !== id || (metadata != null && stack.metadata !== metadata)) return
          const take = Math.min(need - have, remaining[index])
          have += take
          remaining[index] -= take
        })
        return { name, ...(metadata == null ? {} : { metadata }), need, have, missing: need - have }
      })
    const option = {
      station: recipe.requiresTable ? 'crafting_table' : 'inventory_grid',
      batches, produces: batches * recipe.result.count, ingredients,
    }
    const signature = JSON.stringify(option)
    if (!signatures.has(signature)) {
      signatures.add(signature)
      options.push(option)
    }
  }
  options.sort((a, b) => missing(a) - missing(b) ||
    Number(a.station === 'crafting_table') - Number(b.station === 'crafting_table'))
  const tableId = registry.blocksByName?.crafting_table?.id
  const table = tableId != null && options.some(option => option.station === 'crafting_table') &&
    bot.findBlock?.({ matching: tableId, maxDistance: 4 })
  return {
    item: name, count, held, status: options.length ? 'crafting_options' : 'no_crafting_data',
    nearby_table: Boolean(table), options: options.slice(0, MAX_OPTIONS),
    more_options: options.length > MAX_OPTIONS,
  }
}

function missing(option) {
  return option.ingredients.reduce((total, row) => total + row.missing, 0)
}

module.exports = { recipeFacts }
