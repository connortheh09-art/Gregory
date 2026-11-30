'use strict'

const { CollectBlock } = require('mineflayer-collectblock')

// The upstream collector has no AbortSignal. Scope guards to this invocation so
// a resumed equip or pickup cannot start a new dig or route after stop.
async function collectOne(bot, target, signal, Collector = CollectBlock) {
  const guard = (receiver, name, adapt = args => args) => (...args) => {
    signal.throwIfAborted()
    return receiver[name](...adapt(args))
  }
  const pathfinder = new Proxy(bot.pathfinder, {
    get(receiver, name) {
      if (name === 'goto' || name === 'setMovements') return guard(receiver, name)
      const value = receiver[name]
      return typeof value === 'function' ? value.bind(receiver) : value
    },
  })
  const tool = {
    equipForBlock: guard(bot.tool, 'equipForBlock', ([block, options]) =>
      [block, { ...options, getFromChest: false }]),
  }
  const dig = guard(bot, 'dig')
  const scopedBot = new Proxy(bot, {
    get(receiver, name) {
      if (name === 'pathfinder') return pathfinder
      if (name === 'tool') return tool
      if (name === 'dig') return dig
      const value = receiver[name]
      return typeof value === 'function' ? value.bind(receiver) : value
    },
  })
  signal.throwIfAborted()
  const collector = new Collector(scopedBot)
  const previous = bot.pathfinder.movements
  const stop = () => {
    bot.stopDigging?.()
    bot.pathfinder.setGoal(null)
    bot.clearControlStates?.()
    collector.targets.clear()
  }
  signal.addEventListener('abort', stop, { once: true })
  try {
    await collector.collect(target, { append: true, chestLocations: [] })
  } finally {
    signal.removeEventListener('abort', stop)
    if (previous && collector.movements === bot.pathfinder.movements) bot.pathfinder.setMovements(previous)
  }
}

module.exports = { collectOne }
