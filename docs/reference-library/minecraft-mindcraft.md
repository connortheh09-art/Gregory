# Mindcraft skills and survival

Source: [Mindcraft e1c1fc3](https://github.com/mindcraft-bots/mindcraft/tree/e1c1fc3ffa481506c2445fc639e16dba504b5920). The vendored files and patches retain the upstream MIT license. The local ESM manifest and inert settings/conversation modules let Gregory import the library without bringing up Mindcraft's agent or model.

Mindcraft supplies reusable skill functions, plugin setup, and survival policies. Its mode scheduler assumes it owns action interruption and can reprompt a model; some skills also support commands, pathfinding and world edits. Gregory already owns scheduling, cancellation, and server-observed receipts. Preserve those contracts and route reviewed skills through the existing runner rather than starting Mindcraft's scheduler or accepting upstream boolean results as receipts.

The upstream patches are retained as source, not layered onto Gregory's active patch-package directory. For example, upstream patches Mineflayer 4.33.0 and minecraft-data 3.97.0, while Gregory resolves 4.39.0 and 3.119.0. The existing Gregory pathfinder patch is also not replaced.

Current acceptance: all four vendored modules import together without starting a bot; existing Gregory tests must pass. Runtime acceptance remains separate: first exercise a reviewed survival skill under the existing runner on the copy server, verify the resulting state change, and confirm local stop prevents further action. Re-run server-observed planks and crafting-table receipts before changing the craft wrapper.
