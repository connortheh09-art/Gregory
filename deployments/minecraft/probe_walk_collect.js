'use strict'
// Walk him off the bad spot with plain control states (those still work), steering at the nearest
// oak in short legs, then hand over to collectblock for the actual chop.
const mineflayer = require('mineflayer')
const { pathfinder } = require('mineflayer-pathfinder')
const { plugin: collectBlockPlugin } = require('mineflayer-collectblock')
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
  bot.loadPlugin(collectBlockPlugin)
  bot.on('kicked', r => log('KICKED', JSON.stringify(r).slice(0, 160)))
  bot.on('error', e => log('ERR', e && e.message))
  bot.on('diggingCompleted', b => log('[dig]', b && b.name))

  bot.once('spawn', async () => {
    log('SPAWN', JSON.stringify(bot.entity.position))
    await sleep(3000)
    if (bot.waitForChunksToLoad) { try { await bot.waitForChunksToLoad() } catch (e) {} }
    const oakLog = bot.registry.blocksByName.oak_log.id

    let stuck = 0
    for (let leg = 0; leg < 26; leg += 1) {
      const found = bot.findBlocks({ matching: oakLog, maxDistance: 96, count: 2 })
      if (!found.length) { log('[leg] no oak'); break }
      const t = found[0]
      const p = bot.entity.position
      const dx = t.x + 0.5 - p.x
      const dz = t.z + 0.5 - p.z
      const dist = Math.hypot(dx, dz)
      if (dist < 3) { log('[leg] at tree, dist=' + dist.toFixed(1)); break }
      await bot.look(Math.atan2(-dx, dz), 0, true)
      const before = bot.entity.position.clone()
      bot.setControlState('forward', true)
      await sleep(1200)
      bot.setControlState('forward', false)
      const moved = Math.hypot(bot.entity.position.x - before.x, bot.entity.position.z - before.z)
      if (leg % 4 === 0) {
        log('[leg ' + leg + '] dist=' + dist.toFixed(1) + ' moved=' + moved.toFixed(2) +
          ' pos=' + JSON.stringify({ x: +bot.entity.position.x.toFixed(1), y: +bot.entity.position.y.toFixed(2), z: +bot.entity.position.z.toFixed(1) }))
      }
      if (moved < 0.25) {
        stuck += 1
        bot.setControlState('jump', true); await sleep(400); bot.setControlState('jump', false)
        await sleep(200)
        if (stuck >= 5) { log('[leg] giving up, stuck at leg ' + leg); break }
      } else { stuck = 0 }
      await sleep(150)
    }

    const found = bot.findBlocks({ matching: oakLog, maxDistance: 32, count: 4 })
    log('[oak] nearby=' + found.length)
    if (!found.length) { log('inv', bot.inventory.items().map(i => i.name + 'x' + i.count).join(',') || '(empty)'); process.exit(0) }
    const block = bot.blockAt(found[0])
    const t0 = Date.now()
    try {
      await bot.collectBlock.collect(block, { ignoreNoPath: false })
      log('[collected] in ' + (Date.now() - t0) + 'ms')
    } catch (error) {
      log('[collect failed] after ' + (Date.now() - t0) + 'ms: ' + (error && error.message))
    }
    log('pos', JSON.stringify(bot.entity.position))
    log('inv', bot.inventory.items().map(i => i.name + 'x' + i.count).join(',') || '(empty)')
    process.exit(0)
  })
}
run().catch(e => { log('FATAL', e && e.message); process.exit(1) })
