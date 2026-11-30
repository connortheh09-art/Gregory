'use strict'
// Grady's decisive test, loopback only: face the one-block ledge and walk into it, then jump into it.
// Baseline with moved-wrongly-threshold 0.0625 was moved=0.000, forced=26. Large threshold = no snap-back.
const mineflayer = require('mineflayer')
const Vec3 = require('vec3')
const sleep = ms => new Promise(r => setTimeout(r, ms))
function log() { console.log(new Date().toISOString(), ...arguments) }

const SPOT = (process.env.SPOT || '-9.7,65,5.5').split(',').map(Number)

async function run() {
  const bot = mineflayer.createBot({ host: '127.0.0.1', port: 25566, username: 'GregoryAI',
    auth: 'offline', version: '1.21.11', checkTimeoutInterval: 60000 })
  let forced = 0
  bot.on('kicked', r => log('KICKED', JSON.stringify(r).slice(0, 200)))
  bot.on('error', e => log('ERR', e && e.message))
  bot.on('forcedMove', () => { forced += 1 })

  bot.once('spawn', async () => {
    await sleep(2500)
    if (bot.waitForChunksToLoad) { try { await bot.waitForChunksToLoad() } catch (e) {} }
    bot.chat('/gamemode survival GregoryAI')
    bot.chat('/tp GregoryAI ' + SPOT[0] + ' ' + SPOT[1] + ' ' + SPOT[2])
    await sleep(2000)
    // face west: forward = (-sin(yaw), -cos(yaw)), so yaw = +90deg points at -x
    await bot.look(Math.PI / 2, 0, true)
    await sleep(400)
    const p = bot.entity.position.clone()
    const ahead0 = bot.blockAt(new Vec3(Math.floor(p.x - 1), Math.floor(p.y), Math.floor(p.z)))
    const ahead1 = bot.blockAt(new Vec3(Math.floor(p.x - 1), Math.floor(p.y) + 1, Math.floor(p.z)))
    log('[site] at=' + [p.x, p.y, p.z].map(v => +v.toFixed(2)).join(',') +
      ' yaw=' + (bot.entity.yaw * 180 / Math.PI).toFixed(0) +
      ' ahead=' + (ahead0 && ahead0.name) + '/' + (ahead1 && ahead1.name))

    forced = 0
    let p0 = bot.entity.position.clone()
    bot.setControlState('forward', true)
    await sleep(1500)
    bot.setControlState('forward', false)
    log('[walk] moved=' + Math.hypot(bot.entity.position.x - p0.x, bot.entity.position.z - p0.z).toFixed(3) +
      ' forced=' + forced + ' end=' + [bot.entity.position.x, bot.entity.position.y, bot.entity.position.z].map(v => +v.toFixed(2)).join(','))

    await sleep(500)
    forced = 0
    p0 = bot.entity.position.clone()
    const y0 = p0.y
    let peak = y0
    bot.setControlState('forward', true)
    bot.setControlState('jump', true)
    for (let i = 0; i < 30; i += 1) { await sleep(50); if (bot.entity.position.y > peak) peak = bot.entity.position.y }
    bot.setControlState('jump', false)
    bot.setControlState('forward', false)
    await sleep(600)
    log('[jumpwalk] moved=' + Math.hypot(bot.entity.position.x - p0.x, bot.entity.position.z - p0.z).toFixed(3) +
      ' rise=' + (peak - y0).toFixed(3) + ' forced=' + forced +
      ' end=' + [bot.entity.position.x, bot.entity.position.y, bot.entity.position.z].map(v => +v.toFixed(2)).join(','))
    process.exit(0)
  })
}
run().catch(e => { log('FATAL', e && e.message); process.exit(1) })
