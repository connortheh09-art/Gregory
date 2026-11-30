'use strict'
// Grady's check 1: in the stuck state, what does our client think is directly in front of him at
// foot and head level, and which way is he facing?
const mineflayer = require('mineflayer')
const { pathfinder } = require('mineflayer-pathfinder')
const { loadToken, profileKeysFor, authFor } = require('./body')

const sleep = ms => new Promise(r => setTimeout(r, ms))
function log() { console.log(new Date().toISOString(), ...arguments) }
const name = b => (b && b.name) || 'air'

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
    let forced = 0
    bot.on('forcedMove', () => { forced += 1 })
    const p0 = bot.entity.position.clone()
    bot.setControlState('forward', true)
    await sleep(2000)
    bot.setControlState('forward', false)
    const moved = Math.hypot(bot.entity.position.x - p0.x, bot.entity.position.z - p0.z)

    const yaw = bot.entity.yaw
    const dx = Math.round(-Math.sin(yaw))
    const dz = Math.round(Math.cos(yaw))
    const p = bot.entity.position.floored()
    log('[stuck] moved=' + moved.toFixed(3) + ' forced=' + forced +
      ' yaw=' + yaw.toFixed(2) + ' facing=(' + dx + ',' + dz + ')' +
      ' pos=' + JSON.stringify({ x: +bot.entity.position.x.toFixed(2), y: +bot.entity.position.y.toFixed(2), z: +bot.entity.position.z.toFixed(2) }))
    log('[front] feet=' + name(bot.blockAt(p.offset(dx, 0, dz))) + ' head=' + name(bot.blockAt(p.offset(dx, 1, dz))))
    log('[self ] feet=' + name(bot.blockAt(p)) + ' head=' + name(bot.blockAt(p.offset(0, 1, 0))) + ' under=' + name(bot.blockAt(p.offset(0, -1, 0))))
    const two = p.offset(dx * 2, 0, dz * 2)
    log('[front2] feet=' + name(bot.blockAt(two)) + ' head=' + name(bot.blockAt(two.offset(0, 1, 0))))
    await sleep(300)
    process.exit(0)
  })
}
run().catch(e => { log('FATAL', e && e.message); process.exit(1) })
