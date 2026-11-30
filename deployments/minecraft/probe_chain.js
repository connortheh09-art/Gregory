'use strict'
// Skill-chain proof on the loopback copy: chop -> planks -> crafting table, every step through the
// registry (skillpack registers into skills.js), each step gated on evidence.verified === true.
// This is a crafting/skill-layer result. It is NOT a navigation result and NOT a live-server result.
const mineflayer = require('mineflayer')
const { invoke } = require('./skills')
require('./skillpack')

const sleep = ms => new Promise(r => setTimeout(r, ms))
function log() { console.log(new Date().toISOString(), ...arguments) }

async function run() {
  const bot = mineflayer.createBot({ host: '127.0.0.1', port: 25566, username: 'GregoryAI',
    auth: 'offline', version: '1.21.11', checkTimeoutInterval: 60000 })
  bot.loadPlugin(require('mineflayer-pathfinder').pathfinder)
  bot.on('kicked', r => log('KICKED', JSON.stringify(r).slice(0, 200)))
  bot.on('error', e => log('ERR', e && e.message))

  bot.once('spawn', async () => {
    await sleep(2500)
    if (bot.waitForChunksToLoad) { try { await bot.waitForChunksToLoad() } catch (e) {} }
    // Start from a confirmed-empty bag: the bot is op here, so /clear answers with a system line and
    // the server pushes the new slots. Log both, or a leftover stack makes the craft counts unreadable.
    const clearLines = []
    const onClear = msg => { const s = msg.toString(); if (/\bclear/i.test(s)) clearLines.push(s) }
    bot.on('message', onClear)
    bot.chat('/clear GregoryAI')
    await sleep(2000)
    bot.removeListener('message', onClear)
    const bagAfterClear = bot.inventory.items().map(i => i.name + 'x' + i.count)
    log('[clear] server=' + JSON.stringify(clearLines))
    log('[clear] bag=' + JSON.stringify(bagAfterClear))
    if (bagAfterClear.length) log('[clear] WARNING bag not empty; counts below are not from zero')
    // Grady's workaround: never let the pathfinder plan a dig. Travel by walking/jumping around
    // obstacles; only the skill's own target block is ever dug.
    if (process.env.NODIG === '1') {
      const { Movements } = require('mineflayer-pathfinder')
      const m = new Movements(bot)
      m.canDig = false
      bot.pathfinder.setMovements(m)
      log('[movements] canDig=false')
    }
    bot.chat('/gamemode survival GregoryAI')
    bot.chat('/time set day')
    bot.chat('/difficulty peaceful')

    const spots = [[200, 80, 200], [-200, 80, -200], [300, 80, -300], [0, 80, 300], [-150, 80, 150]]
    let found = null
    for (const [x, y, z] of spots) {
      bot.chat('/tp GregoryAI ' + x + ' ' + y + ' ' + z)
      await sleep(2500)
      if (bot.waitForChunksToLoad) { try { await bot.waitForChunksToLoad() } catch (e) {} }
      const id = bot.registry.blocksByName.oak_log ? bot.registry.blocksByName.oak_log.id : null
      const hits = id === null ? [] : bot.findBlocks({ matching: [id], maxDistance: 48, count: 4 })
      log('[survey] ' + x + ',' + y + ',' + z + ' logs=' + hits.length)
      if (hits.length) {
        // The full candidate list, not just the nearest: two runs picked different blocks in the
        // same column, so which blocks matched has to be visible.
        log('[survey] candidates=' + JSON.stringify(hits.map(h => [h.x, h.y, h.z])))
        found = hits[0]; break
      }
    }
    if (!found) { log('[chain] FAILED no_logs_found'); process.exit(1) }
    // Stand beside the trunk unless DISTANT=1, which is the travel question, not the craft question.
    if (process.env.DISTANT !== '1') {
      bot.chat('/tp GregoryAI ' + (found.x + 1) + ' ' + (found.y + 1) + ' ' + (found.z + 1))
    }
    await sleep(2500)
    const p = bot.entity.position
    log('[chain] start pos=' + [p.x, p.y, p.z].map(v => +v.toFixed(1)).join(',') + ' nearest=' + found.x + ',' + found.y + ',' + found.z)

    // CRAFT_ONLY=1 isolates the craft question: a log is handed over by /give so the chop bug
    // cannot block the receipt. Labelled in the log so nobody reads it as a chop result.
    const craftOnly = process.env.CRAFT_ONLY === '1'
    let steps
    if (craftOnly) {
      bot.chat('/give GregoryAI oak_log 1')
      await sleep(1500)
      log('[give] log_via_give bag=' + JSON.stringify(bot.inventory.items().map(i => i.name + 'x' + i.count)))
      steps = [
        ['craft', { item: 'oak_planks', count: 4 }],
        ['craft', { item: 'crafting_table', count: 1 }],
        ['inventory', {}],
      ]
    } else {
      steps = [
        ['chop', { log: 'oak_log', wanted: 1, radius: 32 }],
        ['craft', { item: 'oak_planks', count: 4 }],
        ['craft', { item: 'crafting_table', count: 1 }],
        ['inventory', {}],
      ]
    }
    // Server-side truth about the chop target: what the block is called before and after the dig,
    // and whether an item entity exists near the bot. `execute if` answers arrive as chat lines.
    const chatLines = []
    bot.on('message', msg => { const s = msg.toString(); if (s) chatLines.push(s) })
    const ask = async cmd => {
      const from = chatLines.length
      bot.chat(cmd)
      await sleep(700)
      return chatLines.slice(from)
    }
    const coords = found.x + ' ' + found.y + ' ' + found.z
    // A hang must never leave an empty log. Skills go through the registry, but the registry has no
    // deadline of its own and chop calls bot.dig directly, so the probe caps every step and writes
    // what it knows when one stalls.
    const withDeadline = (promise, id, ms) => {
      let timer
      const deadline = new Promise(resolve => {
        timer = setTimeout(() => resolve({
          status: 'timeout',
          evidence: { verified: false, reason: 'probe_deadline', step: id, ms },
        }), ms)
        if (timer.unref) timer.unref()
      })
      return Promise.race([promise, deadline]).finally(() => clearTimeout(timer))
    }
    for (const [id, args] of steps) {
      const started = Date.now()
      if (id === 'chop') log('[diag] before ' + JSON.stringify(await ask('/execute if block ' + coords + ' oak_log')))
      const out = await withDeadline(invoke(bot, id, args, {}), id, 30000)
      const ok = out && out.evidence && out.evidence.verified === true
      log('[step] ' + id + ' ' + JSON.stringify(args) + ' -> status=' + (out && out.status) +
        ' verified=' + ok + ' ms=' + (Date.now() - started))
      const ev = (out && out.evidence) || {}
      if (id === 'chop') {
        log('[diag] after ' + JSON.stringify(await ask('/execute if block ' + coords + ' oak_log')))
        log('[diag] items ' + JSON.stringify(await ask('/execute if entity @e[type=item,distance=..3]')))
      }
      if (id === 'craft') {
        // Printed on their own lines so nothing truncates away the trace Gordon asked for.
        log('  delta=' + JSON.stringify(ev.recipeDelta) + ' upd=' + JSON.stringify(ev.inventoryUpdate))
        log('  slotsBefore=' + JSON.stringify(ev.slotsBefore))
        log('  slotsAfter =' + JSON.stringify(ev.slotsAfter))
        log('  slotsSettled=' + JSON.stringify(ev.slotsSettled))
        log('  cursor=' + JSON.stringify([ev.cursorBefore, ev.cursorAfter, ev.cursorSettled]))
        log('  bag=' + JSON.stringify([ev.bagBeforeById, ev.bagAfterById]))
        // The raw server packet sequence and what the shadow made of it: without these a failed
        // receipt cannot be diagnosed from the log.
        log('  serverCounts=' + JSON.stringify([ev.serverCountsBefore, ev.serverCountsAfter]))
        log('  cursorState=' + JSON.stringify([ev.cursorSource, ev.cursorHeld, ev.cursorServer, ev.cursorUnproven, ev.cursorPutAway]))
        log('  trace=' + JSON.stringify(ev.packetTrace))
        log('  clicks=' + JSON.stringify(ev.clickTrace))
      } else {
        log('  evidence=' + JSON.stringify(ev).slice(0, 300))
      }
      // A failed step ends the chain: the next steps would be measuring a world that already
      // disagrees with the plan, and a "craft failed" after a failed chop says nothing new.
      if (!ok && id !== 'inventory') {
        log('[chain] STOP first failed step=' + id)
        break
      }
    }
    process.exit(0)
  })
}
run().catch(e => { log('FATAL', e && e.message); process.exit(1) })
