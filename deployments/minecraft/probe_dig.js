'use strict'
// Grady's decisive dig test: call bot.dig on a real block, time it, log diggingCompleted/aborted,
// then ask the server whether the block is actually gone. No pathfinder involved.
const mineflayer = require('mineflayer')
const Vec3 = require('vec3')
const sleep = ms => new Promise(r => setTimeout(r, ms))
function log() { console.log(new Date().toISOString(), ...arguments) }

async function run() {
  const bot = mineflayer.createBot({ host: '127.0.0.1', port: 25566, username: 'GregoryAI',
    auth: 'offline', version: '1.21.11', checkTimeoutInterval: 60000 })
  const okSet = new Set()
  bot.on('kicked', r => log('KICKED', JSON.stringify(r).slice(0, 200)))
  bot.on('error', e => log('ERR', e && e.message))
  bot.on('messagestr', m => { const t = String(m); if (t.includes('GONE-')) okSet.add(t.trim()) })

  bot.once('spawn', async () => {
    await sleep(2500)
    if (bot.waitForChunksToLoad) { try { await bot.waitForChunksToLoad() } catch (e) {} }
    bot.chat('/gamemode survival GregoryAI')
    await sleep(800)

    const p = bot.entity.position
    // nearest replaceable-looking ground block within 4, not the one under our feet
    let target = null
    for (let dx = -4; dx <= 4 && !target; dx += 1) {
      for (let dz = -4; dz <= 4 && !target; dz += 1) {
        for (const dy of [0, -1]) {
          const pos = new Vec3(Math.floor(p.x) + dx, Math.floor(p.y) + dy, Math.floor(p.z) + dz)
          const b = bot.blockAt(pos)
          if (b && (b.name === 'grass_block' || b.name === 'dirt') && Math.hypot(dx, dz) > 0.5) { target = b; break }
        }
      }
    }
    if (!target) { log('[dig] no_target'); process.exit(1) }
    log('[dig] target=' + target.name + ' at ' + target.position.x + ',' + target.position.y + ',' + target.position.z +
      ' from ' + [p.x, p.y, p.z].map(v => +v.toFixed(2)).join(','))

    await bot.lookAt(target.position.offset(0.5, 0.5, 0.5), true)
    await sleep(400)

    let completedAt = null, abortedAt = null
    const onDone = () => { completedAt = Date.now() - t0 }
    const onAbort = () => { abortedAt = Date.now() - t0 }
    bot.once('diggingCompleted', onDone)
    bot.once('diggingAborted', onAbort)
    const t0 = Date.now()
    let err = null
    try { await bot.dig(target, true) } catch (e) { err = e && e.message }
    const waited = Date.now() - t0
    log('[dig] await=' + waited + 'ms completed=' + completedAt + ' aborted=' + abortedAt + ' err=' + err)
    await sleep(600)

    const after = bot.blockAt(target.position)
    log('[dig] clientAfter=' + (after && after.name))
    bot.chat('/execute if block ' + target.position.x + ' ' + target.position.y + ' ' + target.position.z + ' minecraft:air run say GONE-1')
    await sleep(1500)
    const gone = [...okSet].some(s => s.includes('GONE-1'))
    log('[dig] serverSaysAir=' + gone)
    process.exit(0)
  })
}
run().catch(e => { log('FATAL', e && e.message); process.exit(1) })
