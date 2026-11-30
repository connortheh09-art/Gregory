'use strict'
// Jump in place under open sky and record whether the *server* accepts it.
// Grady's discriminator: every stuck spot had a step up, flat ground never did. If the server rejects
// the +0.42 first tick even with nothing above him, the problem is the jump itself, not terrain.
// Usage: PORT=25565 node probe_jump_sky.js   (online, cached token)  |  PORT=25566 ... (offline)
const mineflayer = require('mineflayer')
const { loadToken, profileKeysFor, authFor } = require('./body')

const sleep = ms => new Promise(r => setTimeout(r, ms))
function log() { console.log(new Date().toISOString(), ...arguments) }

const PORT = Number(process.env.PORT || 25566)
const ONLINE = PORT === 25565

async function run() {
  let opts
  if (ONLINE) {
    const { accessToken, profile } = loadToken()
    const profileKeys = await profileKeysFor(accessToken)
    opts = { host: '127.0.0.1', port: PORT, username: profile.name, version: '1.21.11',
      auth: authFor(accessToken, profile, profileKeys), checkTimeoutInterval: 60000 }
  } else {
    opts = { host: '127.0.0.1', port: PORT, username: 'GregoryAI', auth: 'offline',
      version: '1.21.11', checkTimeoutInterval: 60000 }
  }

  const bot = mineflayer.createBot(opts)
  let lastSentY = null
  let sent = 0
  const corrections = []
  let forced = 0

  bot.on('kicked', r => log('KICKED', JSON.stringify(r).slice(0, 200)))
  bot.on('error', e => log('ERR', e && e.message))
  bot.on('forcedMove', () => { forced += 1 })

  bot.once('spawn', async () => {
    await sleep(2500)
    if (bot.waitForChunksToLoad) { try { await bot.waitForChunksToLoad() } catch (e) {} }
    await sleep(500)

    bot._client.on('packet', (data, meta) => {
      if (meta.name === 'position') {
        corrections.push({ sentY: lastSentY, serverY: data.y })
      }
    })
    const write = bot._client.write.bind(bot._client)
    bot._client.write = (name, data) => {
      if (name === 'position' || name === 'position_look') { lastSentY = data.y; sent += 1 }
      return write(name, data)
    }

    const p = bot.entity.position
    const bx = Math.floor(p.x), by = Math.floor(p.y), bz = Math.floor(p.z)
    const feet = bot.blockAt(p.offset(0, 0, 0))
    const head = bot.blockAt(p.offset(0, 1, 0))
    const over = bot.blockAt(p.offset(0, 2, 0))
    log('[site] pos=' + JSON.stringify({ x: +p.x.toFixed(2), y: +p.y.toFixed(2), z: +p.z.toFixed(2) }) +
      ' feet=' + (feet && feet.name) + ' feet+1=' + (head && head.name) + ' feet+2=' + (over && over.name) +
      ' block=' + bx + ',' + by + ',' + bz)
    if (!(head && head.boundingBox === 'empty') || !(over && over.boundingBox === 'empty')) {
      log('[site] WARNING not open sky above — jump result is not comparable')
    }

    await sleep(1500)
    await sleep(2000)
    const y0 = bot.entity.position.y
    let peak = y0
    forced = 0
    sent = 0
    const mark = corrections.length
    bot.setControlState('jump', true)
    for (let i = 0; i < 12; i += 1) {
      await sleep(50)
      if (bot.entity.position.y > peak) peak = bot.entity.position.y
    }
    bot.setControlState('jump', false)
    await sleep(1200)

    const during = corrections.slice(mark)
    log('[jump] rise=' + (peak - y0).toFixed(3) + ' sentPackets=' + sent + ' forced=' + forced +
      ' corrections=' + during.length)
    for (const c of during.slice(0, 6)) {
      log('[corr] sentY=' + (c.sentY === null ? 'null' : c.sentY.toFixed(3)) + ' serverY=' + c.serverY.toFixed(3))
    }
    process.exit(0)
  })
}
run().catch(e => { log('FATAL', e && e.message); process.exit(1) })
