'use strict'
// Live probe: does mineflayer-collectblock actually walk to and dig a tree that our hand-written
// chop could only replan against? Same auth path as the body, no HTTP server, exits when done.
const mineflayer = require('mineflayer')
const { pathfinder } = require('mineflayer-pathfinder')
const { plugin: collectBlockPlugin } = require('mineflayer-collectblock')
const { loadToken, profileKeysFor, authFor } = require('./body')

function log() { console.log(new Date().toISOString(), ...arguments) }

async function run() {
  const { accessToken, profile } = loadToken()
  const profileKeys = await profileKeysFor(accessToken)
  const bot = mineflayer.createBot({
    host: '127.0.0.1',
    port: 25565,
    username: profile.name,
    version: '1.21.11',
    auth: authFor(accessToken, profile, profileKeys),
    profileKeys,
    checkTimeoutInterval: 60000,
  })
  bot.loadPlugin(pathfinder)
  bot.loadPlugin(collectBlockPlugin)

  bot.on('path_update', r => log('[path]', r && r.status, 'nodes=' + ((r && r.path) || []).length))
  bot.on('diggingCompleted', b => log('[dig]', b && b.name))
  bot.on('diggingAborted', b => log('[dig-abort]', b && b.name))
  bot.on('kicked', r => log('KICKED', JSON.stringify(r).slice(0, 200)))
  bot.on('error', e => log('ERR', e && e.message))
  bot.on('end', r => log('END', r))

  bot.once('spawn', async () => {
    log('SPAWN', JSON.stringify(bot.entity.position))
    const mv = bot.pathfinder.movements
    log('[movements] canDig=' + mv.canDig + ' allowParkour=' + mv.allowParkour)
    if (bot.waitForChunksToLoad) { try { await bot.waitForChunksToLoad() } catch (e) {} }
    const oakLog = bot.registry.blocksByName.oak_log.id
    let found = []
    for (let i = 0; i < 5 && found.length === 0; i += 1) {
      if (i > 0) { await new Promise(r => setTimeout(r, 3000)) }
      found = bot.findBlocks({ matching: oakLog, maxDistance: 96, count: 8 })
      log('scan ' + i + ' candidates=' + found.length)
    }
    if (!found.length) { process.exit(0) }
    const block = bot.blockAt(found[0])
    log('target', JSON.stringify(found[0]))
    const ticker = setInterval(() => {
      const e = bot.entity
      const v = e.velocity
      log('[tick] pos=' + JSON.stringify({ x: +e.position.x.toFixed(2), y: +e.position.y.toFixed(2), z: +e.position.z.toFixed(2) }) +
        ' onGround=' + e.onGround + ' vel=' + JSON.stringify({ x: +v.x.toFixed(2), y: +v.y.toFixed(2), z: +v.z.toFixed(2) }))
    }, 1000)

    // Six seconds into a stall, describe the ground truth: what is inside him, what is under him,
    // and whether a manual jump moves him at all.
    setTimeout(async () => {
      const pos = bot.entity.position.floored()
      const at = bot.blockAt(pos)
      const head = bot.blockAt(pos.offset(0, 1, 0))
      const under = bot.blockAt(pos.offset(0, -1, 0))
      log('[who] feet=' + (at && at.name) + ' head=' + (head && head.name) + ' under=' + (under && under.name) +
        ' inWater=' + bot.entity.isInWater + ' onGround=' + bot.entity.onGround)
      const before = bot.entity.position.y
      bot.setControlState('jump', true)
      await new Promise(r => setTimeout(r, 600))
      bot.setControlState('jump', false)
      log('[manualjump] dy=' + (bot.entity.position.y - before).toFixed(2))
    }, 6000)
    const started = Date.now()
    try {
      await bot.collectBlock.collect(block, { ignoreNoPath: false })
      log('collected in ' + (Date.now() - started) + 'ms')
    } catch (error) {
      log('collect failed after ' + (Date.now() - started) + 'ms: ' + (error && error.message))
    }
    clearInterval(ticker)
    log('pos', JSON.stringify(bot.entity.position))
    log('inv', bot.inventory.items().map(i => i.name + 'x' + i.count).join(',') || '(empty)')
    process.exit(0)
  })
}

run().catch(error => { log('FATAL', error && error.message); process.exit(1) })
