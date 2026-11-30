'use strict'
// Exact live position, exact heading, on the copied world. Same blocks in, same control state out.
const mineflayer = require('mineflayer')
const sleep = ms => new Promise(r => setTimeout(r, ms))
function log() { console.log(new Date().toISOString(), ...arguments) }

const TARGET = process.env.TARGET || '-9.7 65 5.5'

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
    bot.chat('/tp GregoryAI ' + TARGET)
    await sleep(2500)
    const p = bot.entity.position
    log('[at] ' + JSON.stringify({ x: +p.x.toFixed(2), y: +p.y.toFixed(2), z: +p.z.toFixed(2) }) +
      ' yaw=' + (bot.entity.yaw * 180 / Math.PI).toFixed(1))
    const fwd = bot.blockAt(p.offset(-1, 0, 0))
    const fwdUp = bot.blockAt(p.offset(-1, 1, 0))
    log('[ahead-west] foot=' + (fwd && fwd.name) + ' foot+1=' + (fwdUp && fwdUp.name))
    forced = 0
    const p0 = p.clone()
    bot.setControlState('forward', true)
    await sleep(1500)
    bot.setControlState('forward', false)
    const moved = Math.hypot(p.x - p0.x, p.z - p0.z)
    log('[forward] moved=' + moved.toFixed(3) + ' forced=' + forced +
      ' end=' + JSON.stringify({ x: +bot.entity.position.x.toFixed(2), y: +bot.entity.position.y.toFixed(2), z: +bot.entity.position.z.toFixed(2) }))
    process.exit(0)
  })
}
run().catch(e => { log('FATAL', e && e.message); process.exit(1) })
