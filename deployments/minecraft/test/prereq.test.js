'use strict'
const test = require('node:test')
const assert = require('node:assert')
const { planItem, describe } = require('../prereq')

// Minimal stand-in for minecraft-data's shape: numeric item ids, inShape grids with
// '#null' empty slots, recipes keyed by result id.
function fakeData() {
  const items = {
    1: { name: 'iron_ingot' }, 2: { name: 'raw_iron' }, 3: { name: 'bucket' },
    4: { name: 'stick' }, 5: { name: 'cobbled_deepslate' }, 6: { name: 'oak_planks' },
    7: { name: 'stone_pickaxe' },
  }
  const itemsByName = {}
  for (const [id, item] of Object.entries(items)) itemsByName[item.name] = { id: Number(id) }
  return {
    items, itemsByName,
    recipes: {
      3: [{ inShape: [[1, '#null', 1], ['#null', 1, '#null']], result: { id: 3, count: 1 }, requiresTable: true }],
      7: [
        { inShape: [[6, 6, 6], ['#null', 4, '#null'], ['#null', 4, '#null']], result: { id: 7, count: 1 }, requiresTable: true },
        { inShape: [[5, 5, 5], ['#null', 4, '#null'], ['#null', 4, '#null']], result: { id: 7, count: 1 }, requiresTable: true },
      ],
    },
  }
}

test('an empty bag reports the direct ingredients and the smelt step', () => {
  const plan = planItem(fakeData(), 'bucket', {})
  assert.deepStrictEqual(plan.short, { iron_ingot: 3 })
  assert.match(describe(plan), /3 iron_ingot \(have 0\)/)
  assert.match(describe(plan), /smelt iron_ingot from raw_iron/)
  assert.match(describe(plan), /furnace/)
})

test('ingots already in the bag leave nothing short', () => {
  const plan = planItem(fakeData(), 'bucket', { iron_ingot: 3 })
  assert.deepStrictEqual(plan.short, {})
  assert.match(describe(plan), /prerequisites satisfied/)
})

test('the variant already satisfiable wins', () => {
  const plan = planItem(fakeData(), 'stone_pickaxe', { cobbled_deepslate: 3 })
  assert.deepStrictEqual(plan.short, { stick: 2 })
  assert.deepStrictEqual(plan.craft.ingredients, { cobbled_deepslate: 3, stick: 2 })
})

test('a plan is scaled to the requested count by output count', () => {
  const data = fakeData()
  const plan = planItem(data, 'bucket', {}, 2)
  assert.deepStrictEqual(plan.short, { iron_ingot: 6 })
  assert.strictEqual(plan.craft.batches, 2)
})

test('a tag-only recipe is refused, never silently satisfied', () => {
  const data = fakeData()
  data.recipes[3] = [{ inShape: [[99, 99, 99]], result: { id: 3, count: 1 } }] // 99 = tag id
  const plan = planItem(data, 'bucket', {})
  assert.strictEqual(plan.craft, null)
  assert.deepStrictEqual(plan.short, { bucket: 1 })
})

test('raw ore resolves through smelting, not a bogus craft', () => {
  const plan = planItem(fakeData(), 'iron_ingot', {}, 3)
  assert.deepStrictEqual(plan.short, { raw_iron: 3 })
  assert.deepStrictEqual(plan.smelt, { from: 'raw_iron', fuel: 'coal' })
})

test('unknown items throw instead of inventing a plan', () => {
  assert.throws(() => planItem(fakeData(), 'unobtainium', {}), /unknown item/)
})

test('real 1.21.11 data agrees', t => {
  let data
  try { data = require('minecraft-data')('1.21.11') } catch (error) { t.skip('minecraft-data absent'); return }
  const bucket = planItem(data, 'bucket', {})
  assert.deepStrictEqual(bucket.short, { iron_ingot: 3 })
  assert.match(describe(bucket), /smelt iron_ingot from raw_iron/)
  const pick = planItem(data, 'stone_pickaxe', { cobbled_deepslate: 3 })
  assert.deepStrictEqual(pick.short, { stick: 2 })
  const iron = planItem(data, 'iron_ingot', {}, 3)
  assert.deepStrictEqual(iron.short, { raw_iron: 3 })
})
