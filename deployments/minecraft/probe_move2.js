'use strict'
// Gordon's discriminator: during the same 2s of forward input, count what the client sends and what
// the server sends back. Outgoing movement packets with zero corrections = the client never moved.
// Outgoing ~20/s with matching incoming position packets = the server is moving him back.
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

  let out = 0
  let incoming = 0
  const outSamples = []
  const inSamples = []
  const write = bot._client.write.bind(bot._client)
  bot._client.write = (name, params) => {
    if (name === 'position' || name === 'position_look' || name === 'look' || name === 'flying') {
      out += 1
      if (outSamples.length < 3) outSamples.push(name + ' ' + JSON.stringify(params).slice(0, 110))
    }
    return write(name, params)
  }
  bot._client.on('packet', (data, meta) => {
    if (meta && meta.name === 'position') {
      incoming += 1
      if (inSamples.length < 3) inSamples.push(JSON.stringify(data).slice(0, 130))
    }
  })

  bot.on('kicked', r => log('KICKED', JSON.stringify(r).slice(0, 160)))
  bot.on('error', e => log('ERR', e && e.message))
  bot.once('spawn', async () => {
    log('SPAWN', JSON.stringify(bot.entity.position))
    await sleep(3000)
    log('[state] onGround=' + bot.entity.onGround + ' health=' + bot.health +
      ' pos=' + JSON.stringify({ x: +bot.entity.position.x.toFixed(2), y: +bot.entity.position.y.toFixed(2), z: +bot.entity.position.z.toFixed(2) }))

    out = 0; incoming = 0; outSamples.length = 0; inSamples.length = 0
    const p0 = bot.entity.position.clone()
    bot.setControlState('forward', true)
    await sleep(2000)
    bot.setControlState('forward', false)
    const moved = Math.hypot(bot.entity.position.x - p0.x, bot.entity.position.z - p0.z)
    log('[window] moved=' + moved.toFixed(3) + ' outgoingMoves=' + out + ' incomingPositions=' + incoming)
    outSamples.forEach(s => log('[OUT] ' + s))
    inSamples.forEach(s => log('[IN ] ' + s))
    await sleep(500)
    process.exit(0)
  })
}
run().catch(e => { log('FATAL', e && e.message); process.exit(1) })
