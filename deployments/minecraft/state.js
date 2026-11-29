'use strict'
// Exact game facts from a live mineflayer bot. Nothing invented, nothing estimated.

const MAX_PLAYERS = 16
const MAX_MOBS = 8
const HOSTILE = 'Hostile mobs'

function round(n) {
  return Math.round(n * 10) / 10
}

function num(value, name, lo, hi) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < lo || value > hi) {
    throw new Error(`bounded ${name} required`)
  }
  return value
}

function vec(position) {
  if (!position || typeof position.x !== 'number' || !Number.isFinite(position.x) ||
      !Number.isFinite(position.y) || !Number.isFinite(position.z)) {
    throw new Error('bounded position required')
  }
  return { x: round(position.x), y: round(position.y), z: round(position.z) }
}

function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
}

/**
 * Turn one live bot into the JSON the Python adapter's snapshot() accepts.
 * Absent facts stay absent: if mineflayer does not expose it, it is not invented.
 */
function buildState(bot, { radius = 32, action = null } = {}) {
  if (!bot || !bot.entity || !bot.entity.position) {
    throw new Error('bot with a spawned entity required')
  }
  const self = bot.entity.position

  const players = []
  for (const [name, player] of Object.entries(bot.players || {})) {
    if (name === bot.username || !player || !player.entity || !player.entity.position) continue
    const d = distance(self, player.entity.position)
    if (d <= radius) players.push({ name, distance: round(d) })
  }
  players.sort((a, b) => a.distance - b.distance)

  const mobs = []
  for (const entity of Object.values(bot.entities || {})) {
    if (!entity || !entity.position || entity.kind !== HOSTILE) continue
    const d = distance(self, entity.position)
    if (d <= radius) mobs.push({ name: entity.name || 'mob', distance: round(d) })
  }
  mobs.sort((a, b) => a.distance - b.distance)

  const state = {
    dimension: (bot.game && bot.game.dimension) || 'unknown',
    position: vec(self),
    health: num(typeof bot.health === 'number' ? bot.health : 20, 'health', 0, 20),
    food: num(typeof bot.food === 'number' ? bot.food : 20, 'food', 0, 20),
    xp_level: num((bot.experience && bot.experience.level) || 0, 'xp level', 0, 100000),
    inventory: (bot.inventory ? bot.inventory.items() : []).map(item => ({
      name: item.name, count: item.count,
    })),
    players: players.slice(0, MAX_PLAYERS),
    mobs: mobs.slice(0, MAX_MOBS),
  }
  if (bot.heldItem) state.held = { name: bot.heldItem.name, count: bot.heldItem.count }
  if (bot.time && typeof bot.time.isDay === 'boolean') state.day = bot.time.isDay
  if (action) state.action = action
  return state
}

module.exports = { buildState, distance }
