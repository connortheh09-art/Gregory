'use strict'
// Grady's quick check: does the forest goto run once scaffolding and 1x1 towers are off?
// SC=0 leaves stock movements; SC=1 clears scafoldingBlocks and allow1by1towers.
const mineflayer = require('mineflayer')
const { pathfinder, goals, Movements } = require('mineflayer-pathfinder')
const sleep = ms => new Promise(r => setTimeout(r, ms))
function log() { console.log(new Date().toISOString(), ...arguments) }

const FROM = (process.env.FROM || '200.5,56,200.5').split(',').map(Number)
const TO = (process.env.TO || '208,63,216').split(',').map(Number)
const TMO = Number(process.env.TMO || 30000)

async function run() {
  const bot = mineflayer.createBot({ host: '127.0.0.1', port: 25566, username: 'GregoryAI',
    auth: 'offline', version: '1.21.11', checkTimeoutInterval: 60000 })
  bot.loadPlugin(pathfinder)
  let forced = 0
  bot.on('forcedMove', () => { forced += 1 })
  bot.on('kicked', r => log('KICKED', JSON.stringify(r).slice(0, 200)))
  bot.on('error', e => log('ERR', e && e.message))
  let paths = 0
  bot.on('path_update', r => { paths += 1; if (paths <= 3) log('[path_update] ' + r.status + ' nodes=' + (r.path && r.path.length)) })

  bot.once('spawn', async () => {
    await sleep(2500)
    if (bot.waitForChunksToLoad) { try { await bot.waitForChunksToLoad() } catch (e) {} }
    bot.chat('/gamemode survival GregoryAI')
    bot.chat('/tp GregoryAI ' + FROM[0] + ' ' + FROM[1] + ' ' + FROM[2])
    await sleep(2000)

    const m = new Movements(bot)
    if (process.env.SC === '1') {
      m.scafoldingBlocks = []
      m.allow1by1towers = false
      if (process.env.LC) m.liquidCost = Number(process.env.LC)
      log('[movements] scaffold=off tower=off')
    } else {
      log('[movements] stock canDig=' + m.canDig + ' scaffold=' + (m.scafoldingBlocks || []).length + ' tower=' + m.allow1by1towers + ' liquidCost=' + m.liquidCost)
    }
    bot.pathfinder.setMovements(m)

    const p0 = bot.entity.position.clone()
    const t0 = Date.now()
    let status = 'timeout'
    try {
      await Promise.race([
        bot.pathfinder.goto(new goals.GoalNear(TO[0], TO[1], TO[2], 1)).then(() => { status = 'arrived' }),
        sleep(TMO).then(() => { status = 'timeout' }),
      ])
      if (status === 'timeout') { try { bot.pathfinder.stop() } catch (e) {} }
    } catch (e) { status = 'error ' + (e && e.message) }
    const p = bot.entity.position
    log('[goto] ' + status + ' ms=' + (Date.now() - t0) + ' pathUpdates=' + paths +
      ' forced=' + forced + ' moved=' + Math.hypot(p.x - p0.x, p.z - p0.z).toFixed(2) +
      ' end=' + [p.x, p.y, p.z].map(v => +v.toFixed(1)).join(','))
    process.exit(0)
  })
}
run().catch(e => { log('FATAL', e && e.message); process.exit(1) })
