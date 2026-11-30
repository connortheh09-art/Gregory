'use strict'
// Does the stall reproduce on the copied world? /tp the op bot to a known stuck spot on the loopback
// server and run the same 2s forward test. Freeze here = debuggable offline forever. No freeze = the
// cause is live server state, not the terrain we just proved identical.
const mineflayer = require('mineflayer')

const sleep = ms => new Promise(r => setTimeout(r, ms))
function log() { console.log(new Date().toISOString(), ...arguments) }

async function run() {
  const bot = mineflayer.createBot({
    host: '127.0.0.1', port: 25566, username: 'GregoryAI', auth: 'offline',
    version: '1.21.11', checkTimeoutInterval: 60000,
  })
  bot.on('kicked', r => log('KICKED', JSON.stringify(r).slice(0, 160)))
  bot.on('error', e => log('ERR', e && e.message))
  let forced = 0
  bot.on('forcedMove', () => { forced += 1 })

  bot.once('spawn', async () => {
    log('SPAWN', JSON.stringify(bot.entity.position))
    await sleep(2500)
    bot.chat('/tp GregoryAI -10 66 8')
    await sleep(2500)
    log('[afterTp] ' + JSON.stringify(bot.entity.position))
    // Reproduce the live server's player state: he sits at health 2 there, every login.
    bot.chat('/damage GregoryAI 18')
    await sleep(1500)
    log('[health] ' + bot.health + ' food=' + bot.food)
    if (bot.waitForChunksToLoad) { try { await bot.waitForChunksToLoad() } catch (e) {} }
    await sleep(1000)

    for (const dir of ['forward', 'back', 'left', 'right']) {
      forced = 0
      const p0 = bot.entity.position.clone()
      bot.setControlState(dir, true)
      await sleep(1500)
      bot.setControlState(dir, false)
      const moved = Math.hypot(bot.entity.position.x - p0.x, bot.entity.position.z - p0.z)
      log('[dir ' + dir + '] moved=' + moved.toFixed(3) + ' forced=' + forced +
        ' end=' + JSON.stringify({ x: +bot.entity.position.x.toFixed(2), y: +bot.entity.position.y.toFixed(2), z: +bot.entity.position.z.toFixed(2) }))
      await sleep(300)
    }
    process.exit(0)
  })
}
run().catch(e => { log('FATAL', e && e.message); process.exit(1) })
