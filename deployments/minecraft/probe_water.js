'use strict'
// Grady's hypothesis: y=62.6 at the repeatable stop is a body floating at water surface.
// Ask the world what is at and around that cell instead of guessing from coordinates.
const mineflayer = require('mineflayer')
const sleep = ms => new Promise(r => setTimeout(r, ms))
function log() { console.log(new Date().toISOString(), ...arguments) }

const AT = process.env.AT || '209.6 62.6 210.7'

function name(b) { return b ? b.name : 'null' }

async function run() {
  const bot = mineflayer.createBot({ host: '127.0.0.1', port: 25566, username: 'GregoryAI',
    auth: 'offline', version: '1.21.11', checkTimeoutInterval: 60000 })
  bot.on('kicked', r => log('KICKED', JSON.stringify(r).slice(0, 200)))
  bot.on('error', e => log('ERR', e && e.message))

  bot.once('spawn', async () => {
    await sleep(2500)
    if (bot.waitForChunksToLoad) { try { await bot.waitForChunksToLoad() } catch (e) {} }
    bot.chat('/gamemode survival GregoryAI')
    bot.chat('/tp GregoryAI ' + AT)
    await sleep(3000)

    const p = bot.entity.position
    const at = p.floored()
    log('[pos] ' + JSON.stringify({ x: +p.x.toFixed(2), y: +p.y.toFixed(2), z: +p.z.toFixed(2) }) +
      ' isInWater=' + bot.entity.isInWater + ' onGround=' + bot.entity.onGround)
    log('[body] feet=' + name(bot.blockAt(p)) + ' feet-0.5=' + name(bot.blockAt(p.offset(0, -0.5, 0))) +
      ' below=' + name(bot.blockAt(p.offset(0, -1, 0))) + ' head=' + name(bot.blockAt(p.offset(0, 1.6, 0))))

    const dirs = [['north', 0, -1], ['south', 0, 1], ['west', -1, 0], ['east', 1, 0]]
    for (const [d, dx, dz] of dirs) {
      log('[dir ' + d + '] foot=' + name(bot.blockAt(at.offset(dx, 0, dz))) +
        ' foot+1=' + name(bot.blockAt(at.offset(dx, 1, dz))) +
        ' below=' + name(bot.blockAt(at.offset(dx, -1, dz))))
    }

    const counts = {}
    const waters = []
    for (let dx = -3; dx <= 3; dx += 1) {
      for (let dz = -3; dz <= 3; dz += 1) {
        for (let dy = -2; dy <= 2; dy += 1) {
          const b = bot.blockAt(at.offset(dx, dy, dz))
          if (!b) continue
          counts[b.name] = (counts[b.name] || 0) + 1
          if (b.name === 'water' && waters.length < 12) {
            waters.push([at.x + dx, at.y + dy, at.z + dz].join(','))
          }
        }
      }
    }
    log('[box 7x7x5] ' + JSON.stringify(counts))
    log('[water samples] ' + JSON.stringify(waters))
    await sleep(500)
    bot.quit()
    process.exit(0)
  })
}

run().catch(e => { log('FATAL', e && e.stack || e); process.exit(1) })
