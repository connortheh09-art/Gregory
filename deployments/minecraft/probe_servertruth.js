'use strict'
// Ask the server, not the client: on the op'd test bot, `/execute if block <x y z> <what our client
// thinks>` — a missing OK line means the server disagrees with our decode at that cell.
const mineflayer = require('mineflayer')
const Vec3 = require('vec3')

const sleep = ms => new Promise(r => setTimeout(r, ms))
function log() { console.log(new Date().toISOString(), ...arguments) }

const SPOTS = [[-10, 65, 8], [-3, 66, -7]]
const OK = new Set()

async function run() {
  const bot = mineflayer.createBot({
    host: '127.0.0.1', port: 25566, username: 'GregoryAI', auth: 'offline',
    version: '1.21.11', checkTimeoutInterval: 60000,
  })
  bot.on('kicked', r => log('KICKED', JSON.stringify(r).slice(0, 160)))
  bot.on('error', e => log('ERR', e && e.message))
  bot.on('messagestr', m => { const t = String(m); if (t.includes('OK-')) OK.add(t.trim()) })

  bot.once('spawn', async () => {
    log('SPAWN', JSON.stringify(bot.entity.position))
    await sleep(3000)
    if (bot.waitForChunksToLoad) { try { await bot.waitForChunksToLoad() } catch (e) {} }

    const cells = []
    for (const [sx, sy, sz] of SPOTS) {
      for (let dy = 0; dy <= 2; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          for (let dz = -1; dz <= 1; dz += 1) {
            const x = sx + dx, y = sy + dy, z = sz + dz
            const b = bot.blockAt(new Vec3(x, y, z))
            cells.push({ x, y, z, name: (b && b.name) || 'unknown', i: cells.length })
          }
        }
      }
    }
    log('[cells] ' + cells.length)
    for (const c of cells) {
      bot.chat('/execute if block ' + c.x + ' ' + c.y + ' ' + c.z + ' minecraft:' + c.name + ' run say OK-' + c.i)
      await sleep(120)
    }
    await sleep(4000)

    let bad = 0
    for (const c of cells) {
      if (![...OK].some(s => s.includes('OK-' + c.i))) {
        bad += 1
        log('[MISMATCH] ' + c.x + ',' + c.y + ',' + c.z + ' client=' + c.name)
      }
    }
    log('[summary] cells=' + cells.length + ' mismatches=' + bad + ' confirmed=' + OK.size)
    process.exit(0)
  })
}
run().catch(e => { log('FATAL', e && e.message); process.exit(1) })
