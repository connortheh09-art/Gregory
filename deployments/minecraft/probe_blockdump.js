'use strict'
// Dump the client's decoded blocks around both stall spots. Same client, same coordinates, two servers:
// any line that differs is a chunk the live server sent differently (stale/desynced), which no op or
// console access is needed to see.
const fs = require('fs')
const mineflayer = require('mineflayer')
const { loadToken, profileKeysFor, authFor } = require('./body')

const sleep = ms => new Promise(r => setTimeout(r, ms))
function log() { console.log(new Date().toISOString(), ...arguments) }
const PORT = Number(process.env.PORT || 25566)
const SPOTS = [[-10, 65, 8], [-3, 66, -7]]

async function run() {
  let opts
  if (PORT === 25565) {
    const { accessToken, profile } = loadToken()
    const profileKeys = await profileKeysFor(accessToken)
    opts = { host: '127.0.0.1', port: PORT, username: profile.name, version: '1.21.11',
      auth: authFor(accessToken, profile, profileKeys), checkTimeoutInterval: 60000 }
  } else {
    opts = { host: '127.0.0.1', port: PORT, username: 'GregoryAI', auth: 'offline',
      version: '1.21.11', checkTimeoutInterval: 60000 }
  }
  const bot = mineflayer.createBot(opts)
  bot.on('kicked', r => log('KICKED', JSON.stringify(r).slice(0, 200)))
  bot.on('error', e => log('ERR', e && e.message))

  bot.once('spawn', async () => {
    await sleep(2500)
    if (bot.waitForChunksToLoad) { try { await bot.waitForChunksToLoad() } catch (e) {} }
    await sleep(1500)
    const lines = []
    for (const [sx, sy, sz] of SPOTS) {
      for (let dy = -1; dy <= 2; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          for (let dz = -1; dz <= 1; dz += 1) {
            const x = sx + dx, y = sy + dy, z = sz + dz
            const b = bot.blockAt(new (require('vec3'))(x, y, z))
            lines.push(x + ',' + y + ',' + z + ' ' + ((b && b.name) || 'unknown'))
          }
        }
      }
    }
    fs.writeFileSync('dump_' + PORT + '.txt', lines.sort().join('\n') + '\n')
    log('[dump] lines=' + lines.length + ' -> dump_' + PORT + '.txt')
    process.exit(0)
  })
}
run().catch(e => { log('FATAL', e && e.message); process.exit(1) })
