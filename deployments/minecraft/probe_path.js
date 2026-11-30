'use strict'
// Grady's question: does the pathfinder route through blocks the client itself calls solid? Plans a
// route to the nearest oak without walking it, then prints the block at each of the first nodes, plus
// a census of the newer 1.21 plants that could be read wrongly.
const mineflayer = require('mineflayer')
const { pathfinder, goals } = require('mineflayer-pathfinder')
const { loadToken, profileKeysFor, authFor } = require('./body')

const sleep = ms => new Promise(r => setTimeout(r, ms))
function log() { console.log(new Date().toISOString(), ...arguments) }

async function run() {
  const { accessToken, profile } = loadToken()
  const profileKeys = await profileKeysFor(accessToken)
  const bot = mineflayer.createBot({
    host: '127.0.0.1', port: 25565, username: profile.name, version: '1.21.11',
    auth: authFor(accessToken, profile, profileKeys), profileKeys, checkTimeoutInterval: 60000,
  })
  bot.loadPlugin(pathfinder)
  bot.on('kicked', r => log('KICKED', JSON.stringify(r).slice(0, 160)))
  bot.on('error', e => log('ERR', e && e.message))

  bot.once('spawn', async () => {
    log('SPAWN', JSON.stringify(bot.entity.position))
    await sleep(3000)
    if (bot.waitForChunksToLoad) { try { await bot.waitForChunksToLoad() } catch (e) {} }

    const suspects = ['leaf_litter', 'short_dry_grass', 'bush', 'firefly_bush', 'wildflowers', 'short_grass', 'tall_grass']
    for (const name of suspects) {
      const def = bot.registry.blocksByName[name]
      if (!def) { log('[census] ' + name + ' MISSING from client registry'); continue }
      const found = bot.findBlocks({ matching: def.id, maxDistance: 12, count: 4 })
      log('[census] ' + name + ' id=' + def.id + ' count=' + found.length)
    }

    const oakLog = bot.registry.blocksByName.oak_log.id
    const found = bot.findBlocks({ matching: oakLog, maxDistance: 96, count: 4 })
    log('[oak] candidates=' + found.length)
    if (!found.length) { process.exit(0) }
    const target = found[0]
    log('[oak] target=' + JSON.stringify(target))

    const result = bot.pathfinder.getPathTo(bot.pathfinder.movements, new goals.GoalNear(target.x, target.y, target.z, 2), 5000)
    log('[plan] status=' + (result && result.status) + ' nodes=' + ((result && result.path) || []).length)
    const path = (result && result.path) || []
    for (let i = 0; i < Math.min(path.length, 6); i += 1) {
      const n = path[i]
      const feet = bot.blockAt(n)
      const head = bot.blockAt(n.offset(0, 1, 0))
      log('[node ' + i + '] ' + n.x + ',' + n.y + ',' + n.z + ' feet=' + (feet && feet.name) + ' head=' + (head && head.name))
    }
    await sleep(300)
    process.exit(0)
  })
}
run().catch(e => { log('FATAL', e && e.message); process.exit(1) })
