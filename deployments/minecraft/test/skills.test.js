'use strict'
const test = require('node:test')
const assert = require('node:assert')
const { define, invoke, list, validate } = require('../skills')
require('../skillpack')

function fakeBot({ bag = [], blocks = {}, craft = null, furnace = null } = {}) {
  const names = ['iron_ingot', 'raw_iron', 'coal', 'crafting_table', 'furnace', 'bucket', 'stone_pickaxe', 'stick']
  const itemsByName = {}
  names.forEach((name, index) => { itemsByName[name] = { id: index + 1 } })
  const bot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    // Item and block id spaces are separate in 1.21; furnaces and tables are found by block id.
    registry: {
      itemsByName,
      blocksByName: { iron_ore: { id: 1 }, stone: { id: 2 }, crafting_table: { id: 205 }, furnace: { id: 208 } },
    },
    inventory: { items: () => bag.map(row => Object.assign({}, row)) },
    findBlock: () => null,
    findBlocks: () => [],
    recipesFor: () => [],
    toss: async (id, meta, count) => {
      const row = bag.find(item => item.name === 'iron_ingot')
      if (row) row.count -= count
    },
    craft: async () => {},
  }
  if (craft) bot.craft = async () => { craft(bag) }
  if (furnace) bot.openFurnace = async () => furnace(bag)
  return bot
}

test('the registry lists what the model may choose from', () => {
  const names = list()
  for (const expected of ['inventory', 'find_blocks', 'mine', 'craft', 'smelt', 'toss']) {
    assert.ok(names.includes(expected), `${expected} missing`)
  }
})

test('an unknown skill is refused, not guessed at', async () => {
  const outcome = await invoke(fakeBot(), 'fly_to_moon', {})
  assert.strictEqual(outcome.status, 'failed')
  assert.strictEqual(outcome.evidence.reason, 'unknown_skill')
})

test('arguments are validated against the declared schema', async () => {
  const { problems } = validate({ args: { count: { type: 'number', required: true } } }, { count: 'three', extra: 1 })
  assert.ok(problems.some(problem => problem.includes('unknown argument')))
  assert.ok(problems.some(problem => problem.includes('must be a number')))
  const outcome = await invoke(fakeBot(), 'find_blocks', {})
  assert.strictEqual(outcome.evidence.reason, 'bad_args')
})

test('a failed precondition stops before anything runs', async () => {
  const outcome = await invoke(fakeBot({ bag: [{ name: 'coal', count: 1 }] }), 'smelt', { item: 'iron_ingot' })
  assert.strictEqual(outcome.status, 'failed')
  assert.strictEqual(outcome.evidence.reason, 'no_furnace_nearby')
})

test('an unverified arrival is downgraded, never reported as done', async () => {
  define('lies', {
    args: {},
    check: async () => ({ ok: true }),
    run: async () => ({ status: 'arrived', evidence: { verified: false } }),
  })
  const outcome = await invoke(fakeBot(), 'lies', {})
  assert.strictEqual(outcome.status, 'unverified')
})

test('an unknown success status fails closed even when it claims verification', async () => {
  define('invents_status', {
    args: {},
    check: async () => ({ ok: true }),
    run: async () => ({ status: 'crafted', evidence: { verified: true } }),
  })
  const outcome = await invoke(fakeBot(), 'invents_status', {})
  assert.strictEqual(outcome.status, 'failed')
  assert.strictEqual(outcome.evidence.reason, 'unknown_status:crafted')
})

test('only known statuses pass through unchanged', () => {
  const { SUCCESS_STATUSES, FAILURE_STATUSES } = require('../skills')
  assert.deepStrictEqual([...SUCCESS_STATUSES], ['arrived'])
  for (const status of ['failed', 'timed_out', 'cancelled', 'blocked', 'stuck', 'refused']) {
    assert.ok(FAILURE_STATUSES.has(status))
  }
})

test('a throwing skill is a failure with the reason attached', async () => {
  define('explodes', {
    args: {},
    check: async () => ({ ok: true }),
    run: async () => { throw new Error('kaboom') },
  })
  const outcome = await invoke(fakeBot(), 'explodes', {})
  assert.strictEqual(outcome.evidence.reason, 'run_threw')
  assert.match(outcome.evidence.error, /kaboom/)
})

test('a slow skill times out instead of hanging the turn', async () => {
  define('slow', {
    args: {},
    timeoutMs: 20,
    check: async () => ({ ok: true }),
    run: () => new Promise(resolve => setTimeout(() => resolve({ status: 'arrived', evidence: { verified: true } }), 200)),
  })
  const outcome = await invoke(fakeBot(), 'slow', {})
  assert.strictEqual(outcome.status, 'timed_out')
})

test('craft is verified by the item actually appearing', async () => {
  const bot = fakeBot({ bag: [{ name: 'iron_ingot', count: 0 }], craft: bag => { bag[0].count += 1 } })
  bot.recipesFor = () => [{ id: 1 }]
  const outcome = await invoke(bot, 'craft', { item: 'iron_ingot', count: 1 })
  assert.strictEqual(outcome.status, 'arrived')
  assert.strictEqual(outcome.evidence.gained, 1)
})

test('craft with no recipe is a refusal, not an empty craft', async () => {
  const outcome = await invoke(fakeBot(), 'craft', { item: 'bucket', count: 1 })
  assert.strictEqual(outcome.status, 'failed')
  assert.match(outcome.evidence.reason, /recipe_unavailable|crafting_table/)
})

test('smelting counts the ingots that reached the bag', async () => {
  const bot = fakeBot({
    bag: [{ name: 'raw_iron', count: 2 }, { name: 'coal', count: 4 }],
    furnace: bag => ({
      putInput: async () => { bag.find(i => i.name === 'raw_iron').count -= 2 },
      putFuel: async () => {},
      outputItem: () => ({ count: 2 }),
      takeOutput: async () => { bag.push({ name: 'iron_ingot', count: 2 }) },
      close: async () => {},
    }),
  })
  bot.findBlock = () => ({ name: 'furnace' })
  const outcome = await invoke(bot, 'smelt', { item: 'iron_ingot', count: 2 })
  assert.strictEqual(outcome.status, 'arrived')
  assert.strictEqual(outcome.evidence.gained, 2)
  assert.strictEqual(outcome.evidence.verified, true)
})

test('tossing never claims delivery', async () => {
  const bot = fakeBot({ bag: [{ name: 'iron_ingot', count: 5 }] })
  const outcome = await invoke(bot, 'toss', { item: 'iron_ingot', count: 3 })
  assert.strictEqual(outcome.status, 'arrived')
  assert.strictEqual(outcome.evidence.tossed, 3)
  assert.strictEqual(outcome.evidence.delivered, false)
})

test('smelting accepts any fuel the shared list knows', async () => {
  const bot = fakeBot({
    bag: [{ name: 'raw_iron', count: 1 }, { name: 'cherry_planks', count: 3 }],
    furnace: bag => ({
      putInput: async () => {},
      putFuel: async () => {},
      outputItem: () => ({ count: 1 }),
      takeOutput: async () => { bag.push({ name: 'iron_ingot', count: 1 }) },
      close: async () => {},
    }),
  })
  bot.findBlock = () => ({ name: 'furnace' })
  const outcome = await invoke(bot, 'smelt', { item: 'iron_ingot', count: 1 })
  assert.strictEqual(outcome.status, 'arrived')
  assert.strictEqual(outcome.evidence.verified, true)
})

test('the planner and the skill read the same fuel list', () => {
  const plannerFuel = require('../prereq').isFuel
  const skillFuel = require('../fuel').isFuel
  assert.strictEqual(plannerFuel, skillFuel)
  for (const name of ['coal', 'charcoal', 'coal_block', 'cherry_log', 'birch_planks']) {
    assert.ok(plannerFuel(name), `${name} should be fuel`)
  }
  assert.ok(!plannerFuel('iron_ingot'))
})

test('a skill whose check says nothing is not allowed to run', async () => {
  define('silent_check', {
    args: {},
    check: async () => undefined,
    run: async () => { throw new Error('should never run') },
  })
  const outcome = await invoke(fakeBot(), 'silent_check', {})
  assert.strictEqual(outcome.status, 'failed')
  assert.strictEqual(outcome.evidence.reason, 'precondition_unmet')
})

test('a timeout aborts the work instead of only ignoring it', async () => {
  let sawAbort = false
  define('long_job', {
    args: {},
    timeoutMs: 20,
    check: async () => ({ ok: true }),
    run: async (bot, args, context) => {
      await new Promise(resolve => setTimeout(resolve, 60))
      sawAbort = !!(context.signal && context.signal.aborted)
      return { status: 'arrived', evidence: { verified: true } }
    },
  })
  const outcome = await invoke(fakeBot(), 'long_job', {})
  assert.strictEqual(outcome.status, 'timed_out')
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.strictEqual(sawAbort, true)
})

test('craft asks for batches, not items', async () => {
  const calls = []
  const bot = fakeBot({ bag: [{ name: 'stick', count: 0 }] })
  bot.recipesFor = () => [{ id: 1, result: { id: 1, count: 4 } }]
  bot.craft = async (recipe, batches) => {
    calls.push(batches)
    bot.inventory.items = () => [{ name: 'stick', count: batches * 4 }]
  }
  const outcome = await invoke(bot, 'craft', { item: 'stick', count: 4 })
  assert.deepStrictEqual(calls, [1])
  assert.strictEqual(outcome.evidence.batches, 1)
  assert.strictEqual(outcome.evidence.verified, true)
})

test('smelt refuses before opening a furnace it cannot fuel', async () => {
  let opened = 0
  const bot = fakeBot({ bag: [{ name: 'raw_iron', count: 4 }, { name: 'stick', count: 1 }] })
  bot.findBlock = () => ({ name: 'furnace' })
  bot.openFurnace = async () => { opened += 1; throw new Error('should not open') }
  const outcome = await invoke(bot, 'smelt', { item: 'iron_ingot', count: 4 })
  assert.strictEqual(outcome.status, 'failed')
  assert.strictEqual(outcome.evidence.reason, 'not_enough_fuel')
  assert.strictEqual(opened, 0)
})

test('a furnace that opens after the deadline is never loaded', async () => {
  let mutations = 0
  const bot = fakeBot({ bag: [{ name: 'raw_iron', count: 2 }, { name: 'coal', count: 2 }] })
  bot.findBlock = () => ({ name: 'furnace' })
  bot.openFurnace = async () => {
    await new Promise(resolve => setTimeout(resolve, 80))
    return {
      putInput: async () => { mutations += 1 },
      putFuel: async () => { mutations += 1 },
      outputItem: () => ({ count: 2 }),
      takeOutput: async () => { mutations += 1 },
      close: async () => {},
    }
  }
  const outcome = await invoke(bot, 'smelt', { item: 'iron_ingot', count: 2 }, { timeoutMs: 20 })
  await new Promise(resolve => setTimeout(resolve, 140))
  assert.strictEqual(outcome.status, 'timed_out')
  assert.strictEqual(mutations, 0, 'no input or fuel may be loaded after the deadline')
})

test('a toss abandoned while turning does not drop the item', async () => {
  let tossed = 0
  const bot = fakeBot({ bag: [{ name: 'iron_ingot', count: 3 }] })
  bot.toss = async () => { tossed += 1 }
  bot.lookAt = () => new Promise(resolve => setTimeout(resolve, 80))
  const target = { offset: () => ({ x: 0, y: 64, z: 0 }) }
  const outcome = await invoke(bot, 'toss', { item: 'iron_ingot', count: 1 }, { timeoutMs: 20, target })
  await new Promise(resolve => setTimeout(resolve, 140))
  assert.strictEqual(outcome.status, 'timed_out')
  assert.strictEqual(tossed, 0)
})

test('inventory is a plain verified read', async () => {
  const outcome = await invoke(fakeBot({ bag: [{ name: 'coal', count: 2 }] }), 'inventory', {})
  assert.deepStrictEqual(outcome.evidence.items, { coal: 2 })
})
