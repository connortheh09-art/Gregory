'use strict'
// A/B on the loopback test world: offline auth, fresh spawn, no extra teleport confirms. Logs the
// actual XYZ the client sends each movement packet, so a freeze can be read as "we never advanced"
// versus "we advanced and got pulled back".
const mineflayer = require('mineflayer')
const { pathfinder } = require('mineflayer-pathfinder')

const PORT = Number(process.env.PROBE_PORT || 25566)
const sleep = ms => new Promise(r => setTimeout(r, ms))
function log() { console.log(new Date().toISOString(), ...arguments) }

async function run() {
  const bot = mineflayer.createBot({
    host: '127.0.0.1', port: PORT, username: 'ProbeBot', auth: 'offline',
    version: process.env.PROBE_VERSION || '1.21.11', checkTimeoutInterval: 60000,
  })
  bot.loadPlugin(pathfinder)

  let forced = 0
  let incoming = 0
  let prev = null
  const samples = []
  const write = bot._client.write.bind(bot._client)
  bot._client.write = (name, params) => {
    if (name === 'position' || name === 'position_look') {
      const cur = { x: params.x, y: params.y, z: params.z }
      const dx = prev ? +(cur.x - prev.x).toFixed(4) : 0
      const dz = prev ? +(cur.z - prev.z).toFixed(4) : 0
      if (samples.length < 6) samples.push(name + ' x=' + cur.x.toFixed(3) + ' z=' + cur.z.toFixed(3) + ' dx=' + dx + ' dz=' + dz)
      prev = cur
    }
    return write(name, params)
  }
  bot.on('forcedMove', () => { forced += 1 })
  bot._client.on('packet', (data, meta) => { if (meta && meta.name === 'position') incoming += 1 })
  bot.on('kicked', r => log('KICKED', JSON.stringify(r).slice(0, 160)))
  bot.on('error', e => log('ERR', e && e.message))

  bot.once('spawn', async () => {
    log('SPAWN port=' + PORT + ' ' + JSON.stringify(bot.entity.position))
    await sleep(3000)
    if (bot.waitForChunksToLoad) { try { await bot.waitForChunksToLoad() } catch (e) {} }
    const p = bot.entity.position.floored()
    const nm = (dx, dy, dz) => { const b = bot.blockAt(p.offset(dx, dy, dz)); return (b && b.name) || 'air' }
    log('[around] feet=' + nm(0, 0, 0) + ' head=' + nm(0, 1, 0) + ' under=' + nm(0, -1, 0) +
      ' n=' + nm(0, 0, -1) + ' s=' + nm(0, 0, 1) + ' e=' + nm(1, 0, 0) + ' w=' + nm(-1, 0, 0))

    forced = 0; incoming = 0; prev = null; samples.length = 0
    const p0 = bot.entity.position.clone()
    bot.setControlState('forward', true)
    await sleep(2000)
    bot.setControlState('forward', false)
    const moved = Math.hypot(bot.entity.position.x - p0.x, bot.entity.position.z - p0.z)
    log('[window] moved=' + moved.toFixed(3) + ' forcedMove=' + forced + ' incomingPositions=' + incoming +
      ' end=' + JSON.stringify({ x: +bot.entity.position.x.toFixed(2), y: +bot.entity.position.y.toFixed(2), z: +bot.entity.position.z.toFixed(2) }))
    samples.forEach(s => log('[OUT] ' + s))

    const y0 = bot.entity.position.y
    bot.setControlState('jump', true)
    await sleep(700)
    bot.setControlState('jump', false)
    log('[jump] dy=' + (bot.entity.position.y - y0).toFixed(2))
    await sleep(300)
    process.exit(0)
  })
}
run().catch(e => { log('FATAL', e && e.message); process.exit(1) })
