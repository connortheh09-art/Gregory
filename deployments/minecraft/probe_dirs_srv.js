'use strict'
// All four headings from wherever the bot actually is, no teleport. PORT env picks the server.
const mineflayer = require('mineflayer')
const { loadToken, profileKeysFor, authFor } = require('./body')

const sleep = ms => new Promise(r => setTimeout(r, ms))
function log() { console.log(new Date().toISOString(), ...arguments) }
const PORT = Number(process.env.PORT || 25565)

async function run() {
  let opts
  if (PORT === 25565) {
    const { accessToken, profile } = loadToken()
    const profileKeys = await profileKeysFor(accessToken)
    opts = { host: '127.0.0.1', port: PORT, username: profile.name, version: '1.21.11',
      auth: authFor(accessToken, profile, profileKeys), checkTimeoutInterval: 60000 }
  } else {
    opts = { host: '127.0.0.1', port: PORT, username: 'GregoryAI', auth: 'offline',
      version: '1.21.11', checkTimeoutInterval: 60000 }
  }
  const bot = mineflayer.createBot(opts)
  let forced = 0
  bot.on('kicked', r => log('KICKED', JSON.stringify(r).slice(0, 200)))
  bot.on('error', e => log('ERR', e && e.message))
  bot.on('forcedMove', () => { forced += 1 })

  bot.once('spawn', async () => {
    await sleep(2500)
    if (bot.waitForChunksToLoad) { try { await bot.waitForChunksToLoad() } catch (e) {} }
    await sleep(1000)
    const p = bot.entity.position
    log('[start] ' + JSON.stringify({ x: +p.x.toFixed(2), y: +p.y.toFixed(2), z: +p.z.toFixed(2) }))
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
