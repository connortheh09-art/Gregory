'use strict'
// Gordon's ask: at the first server correction, capture the active waypoint, whether jump is held,
// and the collision shapes of the blocks around the bot's ACTUAL position (not a printed waypoint).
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

  let lastOut = null
  let lastPath = null
  let jumpHeld = false
  let caught = false

  const write = bot._client.write.bind(bot._client)
  bot._client.write = (name, params) => {
    if (name === 'position' || name === 'position_look') {
      lastOut = { x: +params.x.toFixed(3), y: +params.y.toFixed(3), z: +params.z.toFixed(3), onGround: params.onGround }
    }
    return write(name, params)
  }
  bot.on('path_update', r => { if (r && r.path && r.path.length) lastPath = r.path.slice(0, 3) })

  bot._client.on('packet', (data, meta) => {
    if (caught || !meta || meta.name !== 'position' || !lastOut) return
    caught = true
    const p = bot.entity.position.floored()
    log('[correction] weSent=' + JSON.stringify(lastOut) +
      ' serverSays=' + JSON.stringify({ x: +data.x.toFixed(3), y: +data.y.toFixed(3), z: +data.z.toFixed(3) }) +
      ' teleportId=' + data.teleportId)
    log('[jumpHeld] ' + jumpHeld + ' onGround=' + bot.entity.onGround + ' yaw=' + bot.entity.yaw.toFixed(2))
    log('[waypoints] ' + (lastPath ? JSON.stringify(lastPath.map(w => [w.x, w.y, w.z])) : 'none'))
    for (let dy = 0; dy <= 1; dy += 1) {
      for (let dx = -1; dx <= 1; dx += 1) {
        for (let dz = -1; dz <= 1; dz += 1) {
          const b = bot.blockAt(p.offset(dx, dy, dz))
          if (!b) continue
          const solid = b.boundingBox && b.boundingBox !== 'empty'
          if (!solid) continue
          log('[around] ' + dx + ',' + dy + ',' + dz + ' ' + b.name + ' bb=' + b.boundingBox +
            ' shapes=' + (b.shapes ? b.shapes.length : 'n/a'))
        }
      }
    }
  })

  bot.once('spawn', async () => {
    await sleep(3000)
    log('SPAWN', JSON.stringify(bot.entity.position))
    if (bot.waitForChunksToLoad) { try { await bot.waitForChunksToLoad() } catch (e) {} }
    // setControlState only exists once the physics plugin is loaded, so hook it here, not at require time.
    const setControl = bot.setControlState.bind(bot)
    bot.setControlState = (control, state) => {
      if (control === 'jump') jumpHeld = state
      return setControl(control, state)
    }
    const oak = bot.registry.blocksByName.oak_log.id
    const found = bot.findBlocks({ matching: oak, maxDistance: 96, count: 1 })
    if (!found.length) { log('[oak] none'); process.exit(0) }
    const t = found[0]
    log('[goal] ' + JSON.stringify(t))
    bot.pathfinder.setGoal(new goals.GoalNear(t.x, t.y, t.z, 2))
    await sleep(8000)
    bot.pathfinder.setGoal(null)
    log('[end] pos=' + JSON.stringify({ x: +bot.entity.position.x.toFixed(2), y: +bot.entity.position.y.toFixed(2), z: +bot.entity.position.z.toFixed(2) }) +
      ' caught=' + caught)
    process.exit(0)
  })
}
run().catch(e => { log('FATAL', e && e.message); process.exit(1) })
