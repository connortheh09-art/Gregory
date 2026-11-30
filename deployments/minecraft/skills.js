'use strict'
// Skill registry: the reusable capabilities Gemma chooses between. Each skill answers two
// separate questions — "can I do this right now" and "did it actually happen" — and the
// dispatcher refuses to report success a skill could not verify.

const SKILLS = new Map()

// Fail closed: only these statuses can claim success, only these can report failure, and
// anything else is refused rather than passed through as if it meant something.
const SUCCESS_STATUSES = new Set(['arrived'])
const FAILURE_STATUSES = new Set(['failed', 'timed_out', 'cancelled', 'blocked', 'stuck', 'refused'])

function define(id, spec) {
  if (!id || typeof id !== 'string') throw new Error('skill needs an id')
  if (typeof spec.check !== 'function' || typeof spec.run !== 'function') {
    throw new Error(`skill ${id} needs check and run`)
  }
  // moves defaults to true so a new travelling skill is covered by the stall detector without
  // anyone remembering to register it. Standing-still skills opt out with moves: false.
  SKILLS.set(id, Object.assign({ id, args: {}, timeoutMs: 60000, moves: true }, spec))
}

function list() {
  return [...SKILLS.keys()]
}

function describe(id) {
  const skill = SKILLS.get(id)
  if (!skill) throw new Error(`unknown skill ${id}`)
  return { id: skill.id, args: skill.args, timeoutMs: skill.timeoutMs }
}

function validate(skill, args) {
  const declared = skill.args || {}
  const problems = []
  for (const key of Object.keys(args)) {
    if (!(key in declared)) problems.push(`unknown argument ${key}`)
  }
  const resolved = {}
  for (const [key, spec] of Object.entries(declared)) {
    const value = args[key]
    if (value === undefined) {
      if (spec.required) problems.push(`missing argument ${key}`)
      else if ('default' in spec) resolved[key] = spec.default
      continue
    }
    if (spec.type === 'number' && !Number.isFinite(value)) problems.push(`${key} must be a number`)
    else if (spec.type === 'string' && typeof value !== 'string') problems.push(`${key} must be a string`)
    else if (spec.type === 'string' && spec.maxLength && value.length > spec.maxLength) {
      problems.push(`${key} too long`)
    }
    resolved[key] = value
  }
  return { problems, args: resolved }
}

function withTimeout(promise, ms, onTimeout) {
  if (!ms) return promise
  let timer
  const guard = new Promise(resolve => {
    timer = setTimeout(() => resolve(onTimeout()), ms)
  })
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer))
}

/**
 * Run one skill and report what was verified. Nothing reaches the caller as `arrived`
 * unless the skill returned verified evidence.
 */
async function invoke(bot, id, args = {}, context = {}) {
  const skill = SKILLS.get(id)
  if (!skill) return { status: 'failed', skill: id, evidence: { verified: false, reason: 'unknown_skill' } }

  const { problems, args: clean } = validate(skill, args || {})
  if (problems.length) {
    return { status: 'failed', skill: id, evidence: { verified: false, reason: 'bad_args', problems } }
  }

  let check
  try {
    check = await skill.check(bot, clean, context)
  } catch (error) {
    return { status: 'failed', skill: id, evidence: { verified: false, reason: 'check_threw', error: error.message } }
  }
  // Fail closed: a check has to say yes explicitly. A check that returns nothing, or a truthy
  // object without ok, does not authorise the skill to touch the world.
  if (!check || check.ok !== true) {
    return {
      status: 'failed', skill: id,
      evidence: {
        verified: false,
        reason: (check && check.reason) || 'precondition_unmet',
        missing: (check && check.missing) || [],
      },
    }
  }

  const started = Date.now()
  // A timeout must stop the work, not just stop listening to it. The signal is handed to the
  // skill so it can refuse to take another step after the turn has been abandoned.
  const controller = new AbortController()
  // The caller may abort for its own reasons (the body died, the owner said stop). Keep that
  // signal alongside the timeout one, or a death would be invisible to a running skill.
  const external = context && context.signal
  const signal = external && typeof AbortSignal.any === 'function'
    ? AbortSignal.any([external, controller.signal])
    : controller.signal
  if (external && external.aborted) {
    const reason = (context.abortReason && context.abortReason()) || 'aborted'
    return { status: 'failed', skill: id, durationMs: 0, evidence: { verified: false, reason } }
  }
  const runContext = Object.assign({}, context, { signal })
  const budget = Number.isFinite(context && context.timeoutMs) ? context.timeoutMs : skill.timeoutMs
  let outcome
  try {
    outcome = await withTimeout(
      Promise.resolve(skill.run(bot, clean, runContext)),
      budget,
      () => {
        controller.abort()
        return { status: 'timed_out', evidence: { verified: false, reason: 'timeout' } }
      },
    )
  } catch (error) {
    return {
      status: 'failed', skill: id,
      evidence: { verified: false, reason: 'run_threw', error: error.message || String(error) },
    }
  }

  const evidence = Object.assign({ verified: false }, outcome && outcome.evidence)
  const reported = (outcome && outcome.status) || 'failed'
  let status = reported
  if (!FAILURE_STATUSES.has(reported) && !SUCCESS_STATUSES.has(reported)) {
    // A status this dispatcher does not know must not reach the caller as good news.
    status = 'failed'
    evidence.reason = `unknown_status:${reported}`
  } else if (SUCCESS_STATUSES.has(reported) && evidence.verified !== true) {
    // The anti-lying rule: a skill cannot declare an arrival it did not verify.
    status = 'unverified'
    evidence.reason = evidence.reason || 'unverified'
  }
  return { status, skill: id, durationMs: Date.now() - started, evidence }
}

// Fail closed: an unknown id counts as moving, so it gets watched rather than silently skipped.
function moves(id) {
  const skill = SKILLS.get(id)
  return skill ? skill.moves !== false : true
}

module.exports = { define, invoke, list, describe, validate, withTimeout, moves, SUCCESS_STATUSES, FAILURE_STATUSES }
