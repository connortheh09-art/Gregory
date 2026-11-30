'use strict'
// Grady's check list in one run: forcedMove count, surroundings, effects, movement speed, and health
// drift while idle. If forcedMove > 0 the server is snapping him back; if 0 and he still barely moves,
// his own physics is the problem.
const mineflayer = require('mineflayer')
const { pathfinder } = require('mineflayer-pathfinder')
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

  let forced = 0
  bot.on('forcedMove', () => { forced += 1 })
  bot.on('kicked', r => log('KICKED', JSON.stringify(r).slice(0, 160)))
  bot.on('error', e => log('ERR', e && e.message))

  bot.once('spawn', async () => {
    log('SPAWN', JSON.stringify(bot.entity.position))
    await sleep(3000)
    const p = bot.entity.position.floored()
    const name = (dx, dy, dz) => {
      const b = bot.blockAt(p.offset(dx, dy, dz))
      return (b && b.name) || 'air'
    }
    log('[around] feet=' + name(0, 0, 0) + ' head=' + name(0, 1, 0) + ' under=' + name(0, -1, 0) +
      ' n=' + name(0, 0, -1) + ' s=' + name(0, 0, 1) + ' e=' + name(1, 0, 0) + ' w=' + name(-1, 0, 0) +
      ' n2=' + name(0, 1, -1) + ' s2=' + name(0, 1, 1) + ' e2=' + name(1, 1, 0) + ' w2=' + name(-1, 1, 0))
    const attrs = bot.entity.attributes || {}
    const speed = attrs['movement_speed'] || attrs.movementSpeed
    log('[attrs] movement_speed=' + JSON.stringify(speed) + ' effects=' + JSON.stringify(bot.entity.effects || {}) +
      ' onGround=' + bot.entity.onGround + ' y=' + bot.entity.position.y.toFixed(3))

    log('[idle] watching health for 10s')
    for (let i = 0; i < 10; i += 1) {
      await sleep(1000)
      log('[idle' + i + '] health=' + bot.health + ' food=' + bot.food + ' forced=' + forced +
        ' y=' + bot.entity.position.y.toFixed(2))
    }

    forced = 0
    const p0 = bot.entity.position.clone()
    bot.setControlState('forward', true)
    await sleep(2000)
    bot.setControlState('forward', false)
    const moved = Math.hypot(bot.entity.position.x - p0.x, bot.entity.position.z - p0.z)
    log('[window] moved=' + moved.toFixed(3) + ' forcedMove=' + forced +
      ' onGround=' + bot.entity.onGround + ' y=' + bot.entity.position.y.toFixed(2))
    await sleep(400)
    process.exit(0)
  })
}
run().catch(e => { log('FATAL', e && e.message); process.exit(1) })
