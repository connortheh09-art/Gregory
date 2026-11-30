'use strict'
// Execute one intent at a time against a live mineflayer bot, and report only what the
// game confirmed. Pathfinding does the walking; this file owns the outcome contract.

const round = n => Math.round(n * 10) / 10

class ActionRunner {
  /**
   * @param {object} bot live mineflayer bot with pathfinder loaded
   * @param {object} deps {goals, GoalFollow, Vec3, now, timeoutMs, sleep}
   *                      all optional; real ones are required lazily
   */
  constructor(bot, deps = {}) {
    if (!bot) throw new Error('bot required')
    this.bot = bot
    this.deps = deps
    this.now = deps.now || Date.now
    this.sleep = deps.sleep || (ms => new Promise(r => setTimeout(r, ms)))
    this.timeoutMs = deps.timeoutMs || 120000
    // A run that keeps getting pushed back is not "walking slowly": stop it, name the cell, and let
    // the caller route around it. Otherwise one bad column costs the whole timeout.
    this.stuckMs = deps.stuckMs || 1000
    this.stuckForced = deps.stuckForced || 6
    this.stuckProgress = deps.stuckProgress || 0.5
    // Second trigger, independent of server snap-backs: a goal that has gained no ground in
    // stallMs with no completed dig is stalled too. The silent forest hang looked like this.
    this.stallMs = deps.stallMs || 5000
    this.stallProgress = deps.stallProgress || 0.5
    this.setInterval = deps.setInterval || setInterval
    this.clearInterval = deps.clearInterval || clearInterval
    this.active = null
  }

  _goals() {
    if (this.deps.goals) return this.deps.goals
    return require('mineflayer-pathfinder').goals
  }

  _Vec3() {
    if (this.deps.Vec3) return this.deps.Vec3
    return require('vec3').Vec3
  }

  current() {
    if (!this.active) return null
    return {
      kind: this.active.kind,
      target: this.active.target,
      status: 'running',
      elapsed: round((this.now() - this.active.started) / 1000),
    }
  }

  _settle(active, status, evidence) {
    if (active.settled) return false
    active.settled = true
    clearTimeout(active.timer)
    if (active.onReached) this.bot.removeListener('goal_reached', active.onReached)
    if (active.onPath) this.bot.removeListener('path_update', active.onPath)
    if (active.onForced) this.bot.removeListener('forcedMove', active.onForced)
    if (active.onDug) this.bot.removeListener('diggingCompleted', active.onDug)
    if (active.stallTimer && this.clearInterval) this.clearInterval(active.stallTimer)
    if (this.active === active) this.active = null
    active.resolve({ token: active.token, status, evidence: evidence || {} })
    return true
  }

  _move(token, kind, target, goal, dynamic) {
    if (!this.bot.pathfinder) throw new Error('pathfinder plugin not loaded')
    return new Promise((resolve, reject) => {
      const existing = this.active
      if (existing) {
        // Refuse to stack: two live movements cannot be told apart by their results.
        reject(new Error('an action is already running'))
        return
      }
      const active = { token, kind, target, started: this.now(), settled: false, resolve }
      const p0 = this.bot.entity && this.bot.entity.position
      active.origin = p0 && p0.clone ? p0.clone() : p0 ? { x: p0.x, y: p0.y, z: p0.z } : null
      active.dug = false
      active.onDug = () => { active.dug = true }
      this.bot.on('diggingCompleted', active.onDug)
      active.stallTimer = this.setInterval(() => this._stallCheck(active), 500)
      active.onReached = () => this._settle(active, 'arrived', { distance: 0 })
      active.onPath = result => {
        const status = result && result.status
        if (status === 'noPath') this._settle(active, 'failed', { reason: 'noPath' })
        else if (status === 'timeout') this._settle(active, 'timed_out', { reason: 'path_update' })
      }
      active.onForced = this._stuckWatcher(active)
      active.timer = setTimeout(
        () => this._settle(active, 'timed_out', { seconds: round(this.timeoutMs / 1000) }),
        this.timeoutMs,
      )
      this.active = active
      this.bot.on('goal_reached', active.onReached)
      this.bot.on('path_update', active.onPath)
      this.bot.on('forcedMove', active.onForced)
      try {
        this.bot.pathfinder.setGoal(goal, Boolean(dynamic))
      } catch (error) {
        this._settle(active, 'failed', { reason: String(error.message || error) })
      }
    })
  }

  /** Server corrections with no ground gained are the signature of a cell this body cannot leave.
   *  The watcher only reports; the caller decides whether to back off, blacklist, or retry. */
  _stuckWatcher(active) {
    const p0 = active.origin
    const origin = p0 && p0.clone ? p0.clone() : p0 ? { x: p0.x, y: p0.y, z: p0.z } : null
    const started = this.now()
    let forced = 0
    return () => {
      forced += 1
      const p = this.bot.entity && this.bot.entity.position
      if (!origin || !p) return
      if (forced < this.stuckForced) return
      const elapsed = this.now() - started
      if (elapsed < this.stuckMs) return
      const moved = Math.hypot(p.x - origin.x, p.z - origin.z)
      if (moved >= this.stuckProgress) return
      if (this.bot.pathfinder && this.bot.pathfinder.setGoal) this.bot.pathfinder.setGoal(null)
      if (this.bot.clearControlStates) this.bot.clearControlStates()
      this._settle(active, 'stuck', {
        forced,
        moved: round(moved),
        seconds: round(elapsed / 1000),
        at: { x: round(p.x), y: round(p.y), z: round(p.z) },
      })
    }
  }

  /** A goal with no horizontal progress and no finished dig is stalled, snap-backs or not. */
  _stallCheck(active) {
    if (active.settled || active.dug) return
    const p = this.bot.entity && this.bot.entity.position
    if (!active.origin || !p) return
    if (this.now() - active.started < this.stallMs) return
    const moved = Math.hypot(p.x - active.origin.x, p.z - active.origin.z)
    if (moved >= this.stallProgress) return
    if (this.bot.pathfinder && this.bot.pathfinder.setGoal) this.bot.pathfinder.setGoal(null)
    if (this.bot.clearControlStates) this.bot.clearControlStates()
    // A stalled skill has to stop working, not just be reported: abort the skill's own signal.
    if (active.abort) active.abort()
    this._settle(active, 'stalled', {
      seconds: round((this.now() - active.started) / 1000),
      moved: round(moved),
      digCompleted: false,
      at: { x: round(p.x), y: round(p.y), z: round(p.z) },
    })
  }


  /** Movement skills called through invoke() get the same stall coverage as goto/follow.
   *  Crafting is deliberately exempt: standing still is exactly what a craft looks like, so a
   *  movement timer there would report a healthy craft as stalled. */
  track(token, fn) {
    return new Promise(resolve => {
      const p = this.bot.entity && this.bot.entity.position
      const controller = new AbortController()
      const active = {
        token, kind: 'skill', target: null, started: this.now(), settled: false,
        origin: p ? { x: p.x, z: p.z } : null, dug: false, resolve,
        abort: () => controller.abort(),
      }
      active.stallTimer = this.setInterval(() => this._stallCheck(active), 500)
      this.active = active
      Promise.resolve()
        .then(() => fn(controller.signal))
        .then(outcome => {
          if (active.settled) return
          this._settle(active, (outcome && outcome.status) || 'failed', (outcome && outcome.evidence) || {})
          resolve(Object.assign({ token, skill: token }, outcome))
        })
    })
  }

  goto(token, point, { within = 1 } = {}) {
    if (!point || typeof point.x !== 'number') throw new Error('bounded destination required')
    const goal = new (this._goals().GoalNear)(point.x, point.y, point.z, within)
    return this._move(token, 'goto', point, goal, false)
  }

  follow(token, entityId, { range = 2 } = {}) {
    const entity = (this.bot.entities || {})[entityId]
    if (!entity) throw new Error('unknown entity to follow')
    const GoalFollow = this.deps.GoalFollow || (this.deps.goals && this.deps.goals.GoalFollow) ||
      require('mineflayer-pathfinder').goals.GoalFollow
    return this._move(token, 'follow', entityId, new GoalFollow(entity, range), true)
  }

  async jump(token) {
    // Jump is a claim like any other: hold the key long enough for physics to act, watch the
    // height actually change, and refuse to report a jump that never left the ground.
    const startY = this.bot.entity && this.bot.entity.position ? this.bot.entity.position.y : null
    this.bot.setControlState('jump', true)
    let peak = startY
    for (let tick = 0; tick < 10; tick += 1) {
      await this.sleep(50)
      const y = this.bot.entity && this.bot.entity.position ? this.bot.entity.position.y : null
      if (typeof y === 'number' && (peak === null || y > peak)) peak = y
    }
    this.bot.setControlState('jump', false)
    const rise = typeof startY === 'number' && typeof peak === 'number'
      ? Math.round((peak - startY) * 100) / 100
      : 0
    if (rise <= 0) return { token, status: 'failed', evidence: { rise, reason: 'no_lift' } }
    return { token, status: 'jumped', evidence: { rise } }
  }

  async look(token, point) {
    if (!point || typeof point.x !== 'number') throw new Error('bounded look target required')
    const Vec3 = this._Vec3()
    await this.bot.lookAt(new Vec3(point.x, point.y, point.z))
    return { token, status: 'looked', evidence: {} }
  }

  /** Immediate stop. Returns the token it cancelled, and the confirmation is the return
   *  value itself: pathfinder reported idle and control states are cleared. */
  stop() {
    if (this.bot.pathfinder && this.bot.pathfinder.setGoal) this.bot.pathfinder.setGoal(null)
    if (this.bot.clearControlStates) this.bot.clearControlStates()
    const active = this.active
    if (!active) return { token: null, status: 'idle', evidence: {} }
    const elapsed = round((this.now() - active.started) / 1000)
    this._settle(active, 'cancelled', { elapsed })
    return { token: active.token, status: 'cancelled', evidence: { elapsed } }
  }
}

module.exports = { ActionRunner }
