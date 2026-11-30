'use strict'
// Grady's cheap check: can the body move at all? Hold forward for two seconds on open ground and
// measure ground distance, then jump. No pathfinder involved, so a flat result means physics or the
// server, not search.
const mineflayer = require('mineflayer')
const { pathfinder } = require('mineflayer-pathfinder')
const { loadToken, profileKeysFor, authFor } = require('./body')

const sleep = ms => new Promise(r => setTimeout(r, ms))
function log() { console.log(new Date().toISOString(), ...arguments) }
const flat = (a, b) => Math.hypot(b.x - a.x, b.z - a.z)

async function run() {
  const { accessToken, profile } = loadToken()
  const profileKeys = await profileKeysFor(accessToken)
  const bot = mineflayer.createBot({
    host: '127.0.0.1', port: 25565, username: profile.name, version: '1.21.11',
    auth: authFor(accessToken, profile, profileKeys), profileKeys, checkTimeoutInterval: 60000,
  })
  bot.loadPlugin(pathfinder)
  bot.on('kicked', r => log('KICKED', JSON.stringify(r).slice(0, 160)))
  bot.on('error', e => log('ERR', e && e.message))
  bot.once('spawn', async () => {
    log('SPAWN', JSON.stringify(bot.entity.position))
    await sleep(3000)
    const pos = bot.entity.position.floored()
    const at = bot.blockAt(pos)
    const under = bot.blockAt(pos.offset(0, -1, 0))
    log('[state] physicsEnabled=' + bot.physicsEnabled + ' health=' + bot.health + ' food=' + bot.food +
      ' gameMode=' + (bot.game && bot.game.gameMode) + ' onGround=' + bot.entity.onGround +
      ' feet=' + (at && at.name) + ' under=' + (under && under.name))

    const p0 = bot.entity.position.clone()
    bot.setControlState('forward', true)
    await sleep(500); const p1 = bot.entity.position.clone()
    await sleep(500); const p2 = bot.entity.position.clone()
    await sleep(1000); bot.setControlState('forward', false)
    const p3 = bot.entity.position.clone()
    log('[forward] t=0.5s ' + flat(p0, p1).toFixed(2) + '  t=1.0s ' + flat(p0, p2).toFixed(2) +
      '  t=2.0s ' + flat(p0, p3).toFixed(2) + '  pos=' + JSON.stringify({ x: +p3.x.toFixed(2), y: +p3.y.toFixed(2), z: +p3.z.toFixed(2) }))

    const y0 = bot.entity.position.y
    bot.setControlState('jump', true)
    await sleep(600)
    bot.setControlState('jump', false)
    log('[jump] dy=' + (bot.entity.position.y - y0).toFixed(2))
    process.exit(0)
  })
}
run().catch(e => { log('FATAL', e && e.message); process.exit(1) })
