'use strict'
// Gordon's ask: at the stall, name the first waypoint, say what motion it needs (jump/drop/dig/level),
// and print the first outgoing position the server corrects. No route-length counts.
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

  let outCount = 0
  let lastOut = null
  const firstOuts = []
  let firstCorrection = null
  const write = bot._client.write.bind(bot._client)
  bot._client.write = (name, params) => {
    if (name === 'position' || name === 'position_look') {
      outCount += 1
      lastOut = { x: +params.x.toFixed(3), y: +params.y.toFixed(3), z: +params.z.toFixed(3), onGround: params.onGround }
      if (firstOuts.length < 4) firstOuts.push(JSON.stringify(lastOut))
    }
    return write(name, params)
  }
  bot._client.on('packet', (data, meta) => {
    if (meta && meta.name === 'position' && !firstCorrection && lastOut) {
      firstCorrection = {
        weSent: lastOut,
        serverSays: { x: +data.x.toFixed(3), y: +data.y.toFixed(3), z: +data.z.toFixed(3) },
        teleportId: data.teleportId,
        outgoingSoFar: outCount,
      }
    }
  })

  bot.once('spawn', async () => {
    log('SPAWN', JSON.stringify(bot.entity.position))
    await sleep(3000)
    if (bot.waitForChunksToLoad) { try { await bot.waitForChunksToLoad() } catch (e) {} }

    const oakLog = bot.registry.blocksByName.oak_log.id
    const found = bot.findBlocks({ matching: oakLog, maxDistance: 96, count: 4 })
    if (!found.length) { log('[oak] none'); process.exit(0) }
    const target = found[0]
    log('[oak] target=' + JSON.stringify(target))

    const plan = bot.pathfinder.getPathTo(bot.pathfinder.movements, new goals.GoalNear(target.x, target.y, target.z, 2), 5000)
    const path = (plan && plan.path) || []
    log('[plan] status=' + (plan && plan.status) + ' nodes=' + path.length)
    if (path.length < 2) { process.exit(0) }
    const wp0 = path[0]
    const wp1 = path[1]
    const feet0 = bot.blockAt(wp0)
    const head0 = bot.blockAt(wp0.offset(0, 1, 0))
    const dy = wp1.y - wp0.y
    const motion = dy > 0 ? 'JUMP up ' + dy : (dy < 0 ? 'DROP ' + dy : 'level')
    log('[wp0] ' + wp0.x + ',' + wp0.y + ',' + wp0.z + ' feet=' + (feet0 && feet0.name) + ' head=' + (head0 && head0.name))
    log('[wp1] ' + wp1.x + ',' + wp1.y + ',' + wp1.z + ' motion=' + motion)

    outCount = 0; firstOuts.length = 0; lastOut = null; firstCorrection = null
    bot.pathfinder.setGoal(new goals.GoalNear(target.x, target.y, target.z, 2))
    await sleep(6000)
    bot.pathfinder.setGoal(null)
    log('[stall] outgoing=' + outCount + ' pos=' + JSON.stringify({ x: +bot.entity.position.x.toFixed(2), y: +bot.entity.position.y.toFixed(2), z: +bot.entity.position.z.toFixed(2) }) + ' onGround=' + bot.entity.onGround)
    firstOuts.forEach(s => log('[OUT] ' + s))
    log('[firstCorrection] ' + (firstCorrection ? JSON.stringify(firstCorrection) : 'none received'))
    await sleep(300)
    process.exit(0)
  })
}
run().catch(e => { log('FATAL', e && e.message); process.exit(1) })
