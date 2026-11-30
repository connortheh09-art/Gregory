'use strict'
// The window probe showed 35 incoming server position packets in 2s, each with an incrementing
// teleportId, while the client sent 75 movement packets and moved 0.000. That is a server waiting
// for teleport confirmations. This probe confirms every one and re-runs the same 2s forward test.
const mineflayer = require('mineflayer')
const { pathfinder } = require('mineflayer-pathfinder')
const { loadToken, profileKeysFor, authFor } = require('./body')

const sleep = ms => new Promise(r => setTimeout(r, ms))
function log() { console.log(new Date().toISOString(), ...arguments) }

async function run() {
  const { accessToken, profile } = loadToken()
  const profileKeys = await profileKeysFor(accessToken)
  const bot = mineflayer.createBot({
    host: '127.0.0.1', port: 25565, username: profile.name, version: '1.21.11',
    auth: authFor(accessToken, profile, profileKeys), profileKeys, checkTimeoutInterval: 60000,
  })
  bot.loadPlugin(pathfinder)

  let confirms = 0
  let incoming = 0
  let confirmName = null
  bot._client.on('packet', (data, meta) => {
    if (!meta || meta.name !== 'position') return
    incoming += 1
    for (const name of ['teleport_confirm', 'accept_teleportation']) {
      try {
        bot._client.write(name, { teleportId: data.teleportId })
        confirms += 1
        if (!confirmName) { confirmName = name; log('[confirm] using packet name ' + name) }
        break
      } catch (error) {
        if (!confirmName) log('[confirm] ' + name + ' rejected: ' + (error && error.message))
      }
    }
  })

  bot.on('kicked', r => log('KICKED', JSON.stringify(r).slice(0, 160)))
  bot.on('error', e => log('ERR', e && e.message))
  bot.once('spawn', async () => {
    log('SPAWN', JSON.stringify(bot.entity.position))
    await sleep(3000)
    incoming = 0; confirms = 0
    const p0 = bot.entity.position.clone()
    bot.setControlState('forward', true)
    await sleep(2000)
    bot.setControlState('forward', false)
    const moved = Math.hypot(bot.entity.position.x - p0.x, bot.entity.position.z - p0.z)
    log('[window] moved=' + moved.toFixed(2) + ' incomingPositions=' + incoming + ' confirmsSent=' + confirms +
      ' pos=' + JSON.stringify({ x: +bot.entity.position.x.toFixed(2), y: +bot.entity.position.y.toFixed(2), z: +bot.entity.position.z.toFixed(2) }))
    await sleep(500)
    process.exit(0)
  })
}
run().catch(e => { log('FATAL', e && e.message); process.exit(1) })
