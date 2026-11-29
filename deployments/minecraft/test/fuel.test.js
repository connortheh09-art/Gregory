'use strict'
const test = require('node:test')
const assert = require('node:assert')
const { burnValue, isFuel, pickFuel, fuelCapacity, fuelNeeded } = require('../fuel')

test('overworld wood burns, nether wood does not', () => {
  for (const name of ['oak_planks', 'spruce_log', 'stripped_birch_log', 'cherry_wood', 'bamboo_planks']) {
    assert.ok(isFuel(name), `${name} should burn`)
    assert.strictEqual(burnValue(name), 1.5)
  }
  // Crimson and warped wood is fireproof; the furnace refuses it. Planning a smelt with it
  // used to say "ready" and then fail only at the 120s timeout.
  for (const name of ['crimson_planks', 'warped_planks', 'crimson_stem', 'warped_hyphae', 'crimson_wood']) {
    assert.ok(!isFuel(name), `${name} must not count as fuel`)
  }
})

test('burn values match the game, not a guess', () => {
  assert.strictEqual(burnValue('coal'), 8)
  assert.strictEqual(burnValue('charcoal'), 8)
  assert.strictEqual(burnValue('coal_block'), 80)
  assert.strictEqual(burnValue('stick'), 0.5)
  assert.strictEqual(burnValue('bamboo'), 0.25)
  assert.strictEqual(burnValue('iron_ingot'), 0)
})

test('fuel needed is ceiling of items divided by burn value', () => {
  assert.strictEqual(fuelNeeded(8, 'coal'), 1)
  assert.strictEqual(fuelNeeded(9, 'coal'), 2)
  assert.strictEqual(fuelNeeded(4, 'stick'), 8)
  assert.strictEqual(fuelNeeded(3, 'coal_block'), 1)
})

test('pickFuel refuses a stack that cannot cover the job', () => {
  assert.strictEqual(pickFuel({ stick: 4 }, 4), null) // 4 sticks smelt 2 items
  const coal = pickFuel({ stick: 4, coal: 2 }, 4)
  assert.deepStrictEqual(coal, { name: 'coal', count: 1, items: 4 })
  assert.strictEqual(pickFuel({}, 1), null)
})

test('capacity sums every fuel in the bag', () => {
  assert.strictEqual(fuelCapacity({ coal: 1, oak_planks: 2 }), 11)
  assert.strictEqual(fuelCapacity({ crimson_planks: 64 }), 0)
})
