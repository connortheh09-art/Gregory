'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')

test('Mindcraft skill and mode modules load without starting its runtime', async () => {
  const [skills, world, data, modes] = await Promise.all([
    import('../vendor/mindcraft/src/agent/library/skills.js'),
    import('../vendor/mindcraft/src/agent/library/world.js'),
    import('../vendor/mindcraft/src/utils/mcdata.js'),
    import('../vendor/mindcraft/src/agent/modes.js'),
  ])

  assert.equal(typeof skills.craftRecipe, 'function')
  assert.equal(typeof world.getInventoryCounts, 'function')
  assert.equal(typeof data.initBot, 'function')
  assert.equal(typeof modes.initModes, 'function')
})
