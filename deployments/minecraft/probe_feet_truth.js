'use strict'
// Gordon's ask: client blockAt vs server /execute if block, at the cells under him and along the
// rejected move. Same coordinates, op'd copy. Also log the full correction delta (x AND y AND z) and
// retest the jump one block higher to see whether the rejection follows the lift.
const mineflayer = require('mineflayer')
const Vec3 = require('vec3')
const sleep = ms => new Promise(r => setTimeout(r, ms))
function log() { console.log(new Date().toISOString(), ...arguments) }

async function run() {
  const bot = mineflayer.createBot({ host: '127.0.0.1', port: 25566, username: 'GregoryAI',
    auth: 'offline', version: '1.21.11', checkTimeoutInterval: 60000 })
  let forced = 0, lastSent = null
  const corr = []
  const okSet = new Set()
  bot.on('kicked', r => log('KICKED', JSON.stringify(r).slice(0, 200)))
  bot.on('error', e => log('ERR', e && e.message))
  bot.on('forcedMove', () => { forced += 1 })
  bot.on('messagestr', m => { const t = String(m); if (t.includes('OK-')) okSet.add(t.trim()) })

  bot.once('spawn', async () => {
    await sleep(2500)
    if (bot.waitForChunksToLoad) { try { await bot.waitForChunksToLoad() } catch (e) {} }
    await sleep(800)
    bot._client.on('packet', (d, m) => {
      if (m.name === 'position' && lastSent) corr.push({ sx: lastSent.x, sy: lastSent.y, sz: lastSent.z, vx: d.x, vy: d.y, vz: d.z })
    })
    const w = bot._client.write.bind(bot._client)
    bot._client.write = (n, d) => { if (n === 'position' || n === 'position_look') lastSent = d; return w(n, d) }

    const p = bot.entity.position.clone()
    const yaw = bot.entity.yaw
    const fx = -Math.sin(yaw), fz = -Math.cos(yaw)
    log('[at] ' + JSON.stringify({ x: +p.x.toFixed(2), y: +p.y.toFixed(2), z: +p.z.toFixed(2) }) +
      ' yawDeg=' + (yaw * 180 / Math.PI).toFixed(0) + ' fwd=' + JSON.stringify({ fx: +fx.toFixed(2), fz: +fz.toFixed(2) }))

    const bx = Math.floor(p.x), by = Math.floor(p.y), bz = Math.floor(p.z)
    const cells = []
    for (const dy of [-2, -1, 0, 1, 2]) cells.push([bx, by + dy, bz, 'vertical' + (dy >= 0 ? '+' : '') + dy])
    for (let n = 1; n <= 2; n += 1) {
      const ax = Math.floor(p.x + fx * n), az = Math.floor(p.z + fz * n)
      cells.push([ax, by, az, 'ahead' + n + '-foot'])
      cells.push([ax, by + 1, az, 'ahead' + n + '+1'])
    }
    const checked = []
    for (const [x, y, z, label] of cells) {
      const b = bot.blockAt(new Vec3(x, y, z))
      checked.push({ x, y, z, label, name: (b && b.name) || 'unknown', i: checked.length })
    }
    for (const c of checked) {
      bot.chat('/execute if block ' + c.x + ' ' + c.y + ' ' + c.z + ' minecraft:' + c.name + ' run say OK-' + c.i)
      await sleep(120)
    }
    await sleep(2500)
    for (const c of checked) {
      const hit = [...okSet].some(s => s.includes('OK-' + c.i))
      log((hit ? '[match] ' : '[MISMATCH] ') + c.label + ' ' + c.x + ',' + c.y + ',' + c.z + ' client=' + c.name)
    }

    // jump where he stands, with full x/y/z deltas
    forced = 0
    const mark = corr.length
    const y0 = bot.entity.position.y
    let peak = y0
    bot.setControlState('jump', true)
    for (let i = 0; i < 12; i += 1) { await sleep(50); if (bot.entity.position.y > peak) peak = bot.entity.position.y }
    bot.setControlState('jump', false)
    await sleep(900)
    log('[jump@feet] rise=' + (peak - y0).toFixed(3) + ' forced=' + forced + ' corrections=' + (corr.length - mark))
    for (const c of corr.slice(mark, mark + 3)) {
      log('[delta] sent=' + [c.sx, c.sy, c.sz].map(v => +v.toFixed(3)).join(',') +
        ' server=' + [c.vx, c.vy, c.vz].map(v => +v.toFixed(3)).join(','))
    }

    // lift one block and repeat the identical jump
    bot.chat('/tp GregoryAI ' + p.x.toFixed(2) + ' ' + (p.y + 1).toFixed(2) + ' ' + p.z.toFixed(2))
    await sleep(1500)
    const q = bot.entity.position.clone()
    log('[lifted] ' + JSON.stringify({ x: +q.x.toFixed(2), y: +q.y.toFixed(2), z: +q.z.toFixed(2) }))
    forced = 0
    const mark2 = corr.length
    const q0 = q.y
    let peak2 = q0
    bot.setControlState('jump', true)
    for (let i = 0; i < 12; i += 1) { await sleep(50); if (bot.entity.position.y > peak2) peak2 = bot.entity.position.y }
    bot.setControlState('jump', false)
    await sleep(900)
    log('[jump@lifted] rise=' + (peak2 - q0).toFixed(3) + ' forced=' + forced + ' corrections=' + (corr.length - mark2))
    process.exit(0)
  })
}
run().catch(e => { log('FATAL', e && e.message); process.exit(1) })
