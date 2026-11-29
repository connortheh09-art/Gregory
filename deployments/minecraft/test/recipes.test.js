'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { recipeFacts } = require('../recipes')
const { createServer } = require('../server')

// Use the installed Mineflayer plugin against the real Java registry without
// starting a server or logging a bot into Minecraft.
const requireFromBot = require('node:module').createRequire(require.resolve('mineflayer'))
const registry = requireFromBot('prismarine-registry')('1.21.11')
function bot(stacks, nearby = false) {
  const live = {
    registry, entity: {},
    inventory: { items: () => stacks.map(([name, count]) => ({ type: registry.itemsByName[name].id, count })) },
    findBlock: ({ matching }) => nearby && matching === registry.blocksByName.crafting_table.id,
  }
  require('mineflayer/lib/plugins/craft')(live)
  return live
}

test('bucket requirements come from Java data, with observed inventory and table kept separate', () => {
  const result = recipeFacts(bot([['bucket', 1], ['iron_ingot', 4]], true), 'bucket', 3)
  assert.equal(result.held, 1)
  assert.equal(result.nearby_table, true)
  assert.deepEqual(result.options, [{
    station: 'crafting_table', batches: 2, produces: 2,
    ingredients: [{ name: 'iron_ingot', need: 6, have: 4, missing: 2 }],
  }])
})

test('multi-output crafting rounds up and ranks available alternatives first', () => {
  const result = recipeFacts(bot([['spruce_planks', 6]]), 'stick', 9)
  assert.equal(result.options[0].station, 'inventory_grid')
  assert.equal(result.options[0].produces, 12)
  assert.deepEqual(result.options[0].ingredients, [{ name: 'spruce_planks', need: 6, have: 6, missing: 0 }])
  assert.equal(result.more_options, true)
})

test('unknown, held, no recipe, disconnected, and malformed queries are distinct', () => {
  const live = bot([['bucket', 1]])
  assert.equal(recipeFacts(live, 'not_an_item', 1).status, 'unknown_item')
  assert.equal(recipeFacts(live, 'bucket', 1).status, 'in_inventory')
  assert.equal(recipeFacts(live, 'diamond_ore', 1).status, 'no_crafting_data')
  assert.equal(recipeFacts(null, 'bucket', 1).status, 'unavailable')
  assert.throws(() => recipeFacts(live, 'bucket', 0), RangeError)
})

test('recipe endpoint requires the same bearer and never dispatches an action', async t => {
  const token = 'test-only-bearer-token'
  const server = createServer({ runner: { bot: bot([]) }, stateOf: () => ({}), token })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const url = `http://127.0.0.1:${server.address().port}/recipe?item=bucket`
  assert.equal((await fetch(url)).status, 401)
  const headers = { authorization: `Bearer ${token}` }
  const response = await fetch(url, { headers })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).facts.options[0].ingredients[0].missing, 3)
  assert.equal((await fetch(url + '&count=65', { headers })).status, 400)
})
