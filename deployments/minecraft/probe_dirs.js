'use strict'
// Same authenticated survival session, open-ground question asked one direction at a time: if any
// direction moves him, the freeze is a one-sided collision disagreement and not a dead session.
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
    let total = 0
    for (const dir of ['forward', 'back', 'left', 'right']) {
      forced = 0
      const p0 = bot.entity.position.clone()
      bot.setControlState(dir, true)
      await sleep(1500)
      bot.setControlState(dir, false)
      const moved = Math.hypot(bot.entity.position.x - p0.x, bot.entity.position.z - p0.z)
      total += moved
      log('[dir ' + dir + '] moved=' + moved.toFixed(3) + ' forced=' + forced +
        ' end=' + JSON.stringify({ x: +bot.entity.position.x.toFixed(2), y: +bot.entity.position.y.toFixed(2), z: +bot.entity.position.z.toFixed(2) }))
      await sleep(400)
    }
    log('[total] ' + total.toFixed(2))
    await sleep(300)
    process.exit(0)
  })
}
run().catch(e => { log('FATAL', e && e.message); process.exit(1) })
