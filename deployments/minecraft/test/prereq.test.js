'use strict'
const test = require('node:test')
const assert = require('node:assert')
const { planItem, describe, isFuel } = require('../prereq')

function fakeData() {
  const items = {
    1: { name: 'iron_ingot' }, 2: { name: 'raw_iron' }, 3: { name: 'bucket' },
    4: { name: 'stick' }, 5: { name: 'cobbled_deepslate' }, 6: { name: 'cobblestone' },
    7: { name: 'stone_pickaxe' },
  }
  const itemsByName = {}
  for (const [id, item] of Object.entries(items)) itemsByName[item.name] = { id: Number(id) }
  return {
    items, itemsByName,
    recipes: {
      3: [{ inShape: [[1, '#null', 1], ['#null', 1, '#null']], result: { id: 3, count: 1 } }],
      7: [
        { inShape: [[5, 5, 5], ['#null', 4, '#null'], ['#null', 4, '#null']], result: { id: 7, count: 1 } },
        { inShape: [[6, 6, 6], ['#null', 4, '#null'], ['#null', 4, '#null']], result: { id: 7, count: 1 } },
      ],
    },
  }
}

test('a 3-wide recipe requires a table even though the data never says so', () => {
  const plan = planItem(fakeData(), 'bucket', {})
  assert.deepStrictEqual(plan.short, { iron_ingot: 3 })
  assert.strictEqual(plan.craft.table, true)
  assert.strictEqual(plan.ready, false)
  assert.ok(plan.unmet.includes('crafting_table'))
  assert.match(describe(plan), /crafting table/)
  assert.doesNotMatch(describe(plan), /prerequisites satisfied/)
})

test('the same plan is ready once the table is in reach', () => {
  const plan = planItem(fakeData(), 'bucket', { iron_ingot: 3 }, 1, { table: true })
  assert.deepStrictEqual(plan.short, {})
  assert.strictEqual(plan.ready, true)
  assert.match(describe(plan), /prerequisites satisfied/)
})

test('raw ore with a furnace and no fuel is not "satisfied"', () => {
  const plan = planItem(fakeData(), 'iron_ingot', { raw_iron: 3 }, 3, { furnace: true })
  assert.deepStrictEqual(plan.short, {})
  assert.strictEqual(plan.ready, false)
  assert.ok(plan.unmet.includes('fuel'))
  assert.match(describe(plan), /fuel/)
  assert.doesNotMatch(describe(plan), /prerequisites satisfied/)
})

test('coal in the bag settles the fuel requirement', () => {
  const plan = planItem(fakeData(), 'iron_ingot', { raw_iron: 3, coal: 5 }, 3, { furnace: true })
  assert.deepStrictEqual(plan.unmet, [])
  assert.strictEqual(plan.ready, true)
  assert.strictEqual(plan.fuel, 'coal')
})

test('charcoal and planks count as fuel', () => {
  for (const fuel of ['charcoal', 'oak_planks', 'spruce_log', 'coal_block']) {
    assert.ok(isFuel(fuel), `${fuel} should count`)
  }
  assert.ok(!isFuel('iron_ingot'))
  const plan = planItem(fakeData(), 'iron_ingot', { raw_iron: 3, oak_planks: 2 }, 3)
  assert.ok(!plan.unmet.includes('fuel'))
})

test('the variant with the easier material wins', () => {
  const plan = planItem(fakeData(), 'stone_pickaxe', {})
  assert.deepStrictEqual(plan.short, { cobblestone: 3, stick: 2 })
  assert.ok(plan.alternatives.some(alt => alt.includes('cobbled_deepslate')))
})

test('held ingots beat a smelt path, so no furnace is demanded', () => {
  const plan = planItem(fakeData(), 'bucket', { iron_ingot: 3 }, 1, { table: true })
  assert.strictEqual(plan.smelt, null)
  assert.strictEqual(plan.needsFurnace, false)
  assert.strictEqual(plan.ready, true)
})

test('a tag-only recipe is refused, never silently satisfied', () => {
  const data = fakeData()
  data.recipes[3] = [{ inShape: [[99, 99, 99]], result: { id: 3, count: 1 } }]
  const plan = planItem(data, 'bucket', {})
  assert.strictEqual(plan.craft, null)
  assert.deepStrictEqual(plan.short, { bucket: 1 })
})

test('plans scale to the requested count by output count', () => {
  const plan = planItem(fakeData(), 'bucket', {}, 2, { table: true })
  assert.deepStrictEqual(plan.short, { iron_ingot: 6 })
})

test('unknown items throw instead of inventing a plan', () => {
  assert.throws(() => planItem(fakeData(), 'unobtainium', {}), /unknown item/)
})

test('real 1.21.11 data agrees', t => {
  let data
  try { data = require('minecraft-data')('1.21.11') } catch (error) { t.skip('minecraft-data absent'); return }
  const bucket = planItem(data, 'bucket', {})
  assert.deepStrictEqual(bucket.short, { iron_ingot: 3 })
  assert.strictEqual(bucket.needsTable, true)
  assert.strictEqual(bucket.ready, false)
  const pick = planItem(data, 'stone_pickaxe', {})
  assert.deepStrictEqual(pick.short, { cobblestone: 3, stick: 2 })
  const iron = planItem(data, 'iron_ingot', { raw_iron: 3 }, 3, { furnace: true, table: true })
  assert.deepStrictEqual(iron.short, {})
  assert.ok(iron.unmet.includes('fuel'))
  assert.strictEqual(iron.ready, false)
  const fuelled = planItem(data, 'iron_ingot', { raw_iron: 3, charcoal: 1 }, 3, { furnace: true })
  assert.strictEqual(fuelled.ready, true)
})
