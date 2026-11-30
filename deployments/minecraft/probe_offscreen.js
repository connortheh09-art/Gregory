'use strict'
// 25566 only: (1) clean open-sky jump at spawn for the 25565/25566 comparison, (2) where the nearest
// logs actually are, so test A can be run next to a tree instead of at the stall spot.
const mineflayer = require('mineflayer')
const Vec3 = require('vec3')
const sleep = ms => new Promise(r => setTimeout(r, ms))
function log() { console.log(new Date().toISOString(), ...arguments) }

async function run() {
  const bot = mineflayer.createBot({ host: '127.0.0.1', port: 25566, username: 'GregoryAI',
    auth: 'offline', version: '1.21.11', checkTimeoutInterval: 60000 })
  let forced = 0, sent = 0, lastSentY = null
  const corr = []
  bot.on('kicked', r => log('KICKED', JSON.stringify(r).slice(0, 200)))
  bot.on('error', e => log('ERR', e && e.message))
  bot.on('forcedMove', () => { forced += 1 })

  bot.once('spawn', async () => {
    await sleep(2500)
    if (bot.waitForChunksToLoad) { try { await bot.waitForChunksToLoad() } catch (e) {} }
    await sleep(800)
    bot._client.on('packet', (d, m) => { if (m.name === 'position') corr.push({ sentY: lastSentY, serverY: d.y }) })
    const w = bot._client.write.bind(bot._client)
    bot._client.write = (n, d) => { if (n === 'position' || n === 'position_look') { lastSentY = d.y; sent += 1 } return w(n, d) }

    const p = bot.entity.position
    const feet = bot.blockAt(p), h1 = bot.blockAt(p.offset(0, 1, 0)), h2 = bot.blockAt(p.offset(0, 2, 0))
    log('[site] pos=' + JSON.stringify({ x: +p.x.toFixed(2), y: +p.y.toFixed(2), z: +p.z.toFixed(2) }) +
      ' feet=' + (feet && feet.name) + ' feet+1=' + (h1 && h1.name) + ' feet+2=' + (h2 && h2.name))
    await sleep(1200)
    forced = 0; sent = 0
    const y0 = p.y
    let peak = y0
    const mark = corr.length
    bot.setControlState('jump', true)
    for (let i = 0; i < 12; i += 1) { await sleep(50); if (bot.entity.position.y > peak) peak = bot.entity.position.y }
    bot.setControlState('jump', false)
    await sleep(1000)
    log('[jump] rise=' + (peak - y0).toFixed(3) + ' sentPackets=' + sent + ' forced=' + forced + ' corrections=' + (corr.length - mark))

    const p2 = bot.entity.position
    for (const name of ['oak_log', 'birch_log', 'spruce_log', 'dark_oak_log', 'acacia_log', 'jungle_log']) {
      const ids = bot.registry.blocksByName[name] ? [bot.registry.blocksByName[name].id] : []
      if (!ids.length) continue
      const found = bot.findBlocks({ matching: ids, maxDistance: 96, count: 3 })
      if (found.length) {
        const d = found.map(v => { const dx = v.x - p2.x, dz = v.z - p2.z; return Math.round(Math.hypot(dx, dz)) })
        log('[tree] ' + name + ' ' + found.map((v, i) => v.x + ',' + v.y + ',' + v.z + ' d=' + d[i]).join(' | '))
      }
    }
    process.exit(0)
  })
}
run().catch(e => { log('FATAL', e && e.message); process.exit(1) })
