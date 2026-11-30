'use strict'
// Live body: an authenticated player in, verified skills out. Nothing here thinks.
// The gate sends {skill, args}; a skill either returns verified evidence or a failure, and
// this process never upgrades one into the other.

const fs = require('node:fs')
const path = require('node:path')
const mineflayer = require('mineflayer')
const { pathfinder, Movements } = require('mineflayer-pathfinder')
// This module exports the class itself, not a named property.
const MinecraftJavaTokenManager = require('prismarine-auth/src/TokenManagers/MinecraftJavaTokenManager')
const { buildState, logSurvey } = require('./state')
const { ActionRunner } = require('./runner')
const { createServer } = require('./server')
require('./skillpack')

const HERE = __dirname
const TOKEN_FILE = process.env.MC_TOKEN_FILE || path.join(HERE, 'mc-token.json')
const HOST = process.env.MC_HOST || '127.0.0.1'
const PORT = Number(process.env.MC_PORT || 25565)
const VERSION = process.env.MC_VERSION || '1.21.11'
const BIND_PORT = Number(process.env.BODY_PORT || 25577)
const SECRET = process.env.BODY_TOKEN || ''
const RADIUS = Number(process.env.BODY_RADIUS || 32)

const log = (...args) => console.log(new Date().toISOString(), ...args)

// Only a process that serves HTTP needs the token. Probes import these helpers just to log in,
// so the check belongs in main() rather than at module load.
function requireSecret() {
  if (SECRET.length < 16) {
    log('FATAL BODY_TOKEN of at least 16 characters required')
    process.exit(2)
  }
}

// The token file is live credentials: read it, never print it.
function loadToken() {
  const raw = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'))
  if (!raw || !raw.token || !raw.profile || !raw.profile.id || !raw.profile.name) {
    throw new Error('token file needs token and profile{id,name}')
  }
  return { accessToken: raw.token, profile: raw.profile }
}

async function profileKeysFor(accessToken) {
  const manager = new MinecraftJavaTokenManager({ getCached: async () => ({}) })
  const { profileKeys } = await manager.fetchCertificates(accessToken)
  if (!profileKeys || !profileKeys.private || !profileKeys.public) {
    throw new Error('certificates returned without key pair')
  }
  return profileKeys
}

// Mineflayer's function-form auth must do all three jobs itself: set the session, declare that
// we have credentials (without it the sessionserver join is skipped and the server calls a valid
// token an invalid session), and start the connection.
function authFor(accessToken, profile, profileKeys) {
  return (client, options) => {
    const session = { accessToken, selectedProfile: { id: profile.id, name: profile.name } }
    client.session = session
    client.username = profile.name
    client.uuid = profile.id
    client.profileKeys = profileKeys
    options.profileKeys = profileKeys
    options.accessToken = accessToken
    options.haveCredentials = true
    client.emit('session', session)
    options.connect(client)
  }
}

async function main() {
  requireSecret()
  const { accessToken, profile } = loadToken()
  const profileKeys = await profileKeysFor(accessToken)
  log('certs exp=' + profileKeys.expiresOn.toISOString() + ' pk=yes sigV2len=' +
    String(profileKeys.signatureV2 && profileKeys.signatureV2.length))

  const trial = PORT === 25566 && process.env.MC_MINDCRAFT_TRIAL === '1'
  const world = trial ? await import('./vendor/mindcraft/src/agent/library/world.js') : null
  const bot = mineflayer.createBot({
    host: HOST,
    port: PORT,
    username: profile.name,
    version: VERSION,
    auth: authFor(accessToken, profile, profileKeys),
    profileKeys,
    checkTimeoutInterval: 60000,
  })
  // 4.x loads plugins per bot, not on the module.
  bot.loadPlugin(pathfinder)
  bot.loadPlugin(require('mineflayer-collectblock').plugin)
  bot.on('path_update', (r) => {
    const n = r && r.path ? r.path.length : 0
    console.log('[path]', r && r.status, 'nodes=' + n, 'time=' + (r && r.time) + 'ms')
  })

  bot.on('error', error => log('ERR ' + (error && error.message)))
  bot.on('kicked', reason => log('KICKED ' + JSON.stringify(reason).slice(0, 300)))
  bot.on('end', reason => log('END ' + reason))
  let interrupt = null
  bot.on('death', () => {
    log('DEATH at ' + JSON.stringify(bot.entity && bot.entity.position))
    // Dying ends the action. The items are on the ground where he fell, so whatever runs next
    // re-reads the bag rather than trusting the count it had a moment ago.
    if (interrupt) log('INTERRUPT ' + JSON.stringify(interrupt('died')))
  })
  // Chat is observed, never answered here: replies belong to the Core, not the body.
  bot.on('chat', (username, message) => log('CHAT ' + username + ': ' + String(message).slice(0, 200)))

  bot.once('spawn', () => {
    log('SPAWN ' + JSON.stringify(bot.entity.position))
    // Stock pathfinder 2.4.5 can wedge its placing flag when a step wants a scaffold block and the
    // bag is empty: searches keep reporting success and the movement loop never moves. Travel
    // without placing; anything that must be placed is placed explicitly by a skill.
    if (bot.pathfinder && Movements) {
      const travel = new Movements(bot)
      travel.scafoldingBlocks = []
      travel.allow1by1towers = false
      // Stock is 1 and stays 1. Measured: 100 produced `partial nodes=7` and no movement at all, so
      // making water expensive breaks every route that must cross it — which this map requires. The
      // real fix is the prismarine-physics water-box patch; LIQUID_COST is only for a bisect.
      travel.liquidCost = Number(process.env.LIQUID_COST || 1)
      bot.pathfinder.setMovements(travel)
      console.log('[movements] applied scaffold=0 tower=false')
    }
    const mv = bot.pathfinder && bot.pathfinder.movements
    if (mv) console.log('[movements] canDig=' + mv.canDig + ' allowParkour=' + mv.allowParkour + ' scafolding=' + mv.scafoldingBlocks.length + ' digCost=' + mv.digCost + ' liquidCost=' + mv.liquidCost)
    const runner = new ActionRunner(bot)
    const scan = world && logSurvey(bot, world.getNearestBlocksWhere)
    if (scan) bot.logCollectionRadius = 96
    const server = createServer({
      runner,
      stateOf: () => {
        const state = buildState(bot, { radius: RADIUS, action: runner.current() })
        return scan ? Object.assign(state, scan()) : state
      },
      token: SECRET,
      chat: line => bot.chat(line),
      host: '127.0.0.1',
    })
    const owner = String(process.env.MC_OWNER_UUID || '').toLowerCase().replaceAll('-', '')
    if (PORT !== 25566 && /^[0-9a-f]{32}$/.test(owner)) {
      let trusted = false
      const normalize = uuid => String(uuid || '').toLowerCase().replaceAll('-', '')
      bot._client.on('player_remove', packet => {
        if (packet.players?.some(uuid => normalize(uuid) === owner)) trusted = false
      })
      bot.on('end', () => { trusted = false })
      bot._client.on('playerChat', packet => {
        if (normalize(packet.sender) !== owner || packet.targetName != null) return
        if (packet.verified === true) trusted = true
        if (!trusted) {
          log('OWNER_CHAT_DROP signature not verified')
          return
        }
        server.ownerChat(packet.plainMessage)
      })
    }
    bot.once('end', () => server.close())
    interrupt = server.interrupt
    server.on('error', error => log('HTTP_ERR ' + (error && error.message)))
    server.listen(BIND_PORT, '127.0.0.1', () => log('BODY listening 127.0.0.1:' + BIND_PORT))
  })
}

// The auth helpers are the only part of the body worth reusing: any second client (a probe, a
// skill port, Core's own wiring) must log in through this exact path or it risks the invalid-session
// trap that haveCredentials fixes.
module.exports = { loadToken, profileKeysFor, authFor }

if (require.main === module) {
  main().catch(error => {
    log('FATAL ' + (error && error.message))
    process.exit(1)
  })
}
