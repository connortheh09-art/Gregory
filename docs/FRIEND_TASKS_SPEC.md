# Friend-task authority spec (review draft, rev 4)

Status: **proposal, not implemented.** Nothing here is in `deployments/minecraft/` yet.
Ordering: the craft-receipt fix lands first; this spec is reviewed in parallel but not coded until
that is qualified.

Rev 2 changes, all from Grady's review: identity comes from the `player_chat` packet, not from the
parsed name; owner queue is separate from the friend queue; preemption happens at a safe yield
point; the area is enforced on the bot's position during the route, not only on the target;
protected regions replace the unenforceable "no breaking player builds" rule; friend stop clears
Connor's task and holds the queue.

Rev 3 changes: friends may place **utility blocks only** (`crafting_table`, `furnace`) outside
protected regions, and Gregory picks them back up when the task ends — a blanket no-placing rule
would have refused every 3×3 craft and every smelt, i.e. a pickaxe request. Stop semantics settled:
the stopper's own queued tasks are dropped, everyone else's stay paused, the queue resumes only on
Connor's word, and paused entries expire after 5 minutes.

Rev 4 changes: pickup is scoped to the block Gregory placed. The `placed` receipt records the exact
cell (dimension + x/y/z + block id), and the pickup breaks **only that cell** — never "a nearby
crafting table", so a friend's table sitting next to Gregory's is untouched. A pickup whose recorded
cell no longer holds the block Gregory placed is recorded as `pickup_mismatch` and does nothing.

Scope: who may give the Minecraft body a task, in what order tasks run, how any of them is stopped,
what a friend may never make Gregory do, and what a receipt must carry.

## 0. What exists today (measured, not assumed)

- `server.js:60-63` — the only entry point is a loopback HTTP seam behind one bearer token
  (`authorised()`). There is no player-facing task path at all.
- `server.js:141-145` — `/stop` calls `server.interrupt('stopped')` then `runner.stop()`. It is an
  operator control that depends on the Python side making the call. This is **not** a player stop.
- `runner.js:70-74` — `_move` refuses to stack: if `this.active` is set it rejects with
  `an action is already running`. One active action already exists; it is a refusal, not a queue.
- `body.js:107` — `bot.on('chat', ...)` **only logs**. No chat text reaches any planner.
- `server.js:52-58` — outcomes are an append-only list, capped at 512, recorded with `record()`.
- mineflayer is pinned at **4.39.0** in `deployments/minecraft/node_modules`.

So friend tasks require a path that does not exist yet: chat ingest → identity → policy → task
queue → dispatch. Every rule below is enforced **in code at the dispatch boundary**, never in the
prompt. Friend text is data; it can never widen a permission.

## 1. Identity

1. The sender UUID is taken from the **`player_chat` packet**, never from a name.
   In mineflayer 4.39.0 the raw packet is available as `bot._client.on('playerChat', data)`
   (`node_modules/mineflayer/lib/plugins/chat.js:111`), and minecraft-protocol sets
   `sender: packet.senderUuid` (`minecraft-protocol/src/client/chat.js:206`, `:254`, `:296`).
   The schema field is `senderUuid` (`UUID`) in both `1.21.1` and `1.21.11` protocol definitions.
   So `data.sender` is the authoritative UUID, and `data.senderName` is display text only.
2. Do **not** use `bot.players[username].uuid`: that resolves a name that mineflayer parsed out of
   the message, which is exactly the trust problem the packet avoids.
3. `systemChat` never authorises anything — no tasks, no stops, no whitelist changes. Only the
   `player_chat` path can carry a request.
4. Whispers: **not counted in v1.** `/msg` arrives on a different packet path, and adding a second
   untested provenance channel at the same time as the first is how a gate gets a hole. Whispers are
   logged and ignored; revisit once public chat is qualified.
5. Offline-mode UUIDs never count. Rejection is by measurement, not by trusting a config flag:
   recompute the offline UUID v3 from the name (`UUID.nameUUIDFromBytes("OfflinePlayer:" + name)`)
   and compare it to the packet UUID; a match means offline identity → ignored. Additionally the
   body refuses to enable friend tasks when the server address is the local offline instance
   (port 25566).
6. Whitelist is a file of UUIDs, owner-approved, exact match, no wildcards, no prefix matching.
7. Not on the whitelist → **ignored**: no task, no queue slot, no chat reply. Receipt:
   `ignored:unlisted` with the observed UUID. Silence is deliberate; a reply confirms the bot is
   listening and invites probing.

## 2. Priority and concurrency

1. One active task at a time. That property already exists in the runner; the queue is new.
2. Sources, in priority order: `owner` (Connor) > `friend` > `idle agenda`.
3. **Friend task while nothing is running:** it preempts the idle agenda immediately. The idle task
   is aborted with `reason:idle_paused`; the receipt says so; it is not resumed automatically.
4. **Friend task while a task is running:** it does **not** interrupt. It takes a queue slot and the
   bot says the position in one short chat line. FIFO within the friend tier.
5. Two separate queues. The friend queue is 1 slot per player, 3 total; a full queue is a one-line
   refusal, receipt `refused:queue_full`. The owner queue is Connor-only and never shares capacity
   with the friend queue, so friends cannot lock him out by filling slots.
6. **Owner task while a friend task runs:** owner preempts, at a **safe yield point** and through
   the same path as stop: abort → the body confirms it has actually stopped → receipt
   `preempted_by_owner` with the partial state (`dug`, `moved`, position) → one-line notice to the
   friend. No auto-resume for the interrupted friend task; they may ask again.
   This is a deliberate conflict with Gordon's spec (tasks never preempt another player's task).
   **Connor picks one.**
7. A queued friend task is re-checked at dispatch (still whitelisted, policy still allows it) rather
   than assumed valid because it was valid when queued.

## 3. Stop

1. Any currently whitelisted player may stop whatever is running, **including Connor's task**.
   Safety outranks ownership of the task.
2. Stop is resolved **locally in the body process**: the chat handler aborts the runner's active
   action directly. It must not depend on the Python gate, the HTTP token, or any round trip. If the
   seam is down, stop still works.
3. Any stop aborts the active task and **pauses the whole queue**. There is never an auto-resume
   immediately after a stop: a stop usually means something went wrong, so the next task must not
   start on its own.
4. The stopper's **own** queued tasks are dropped (`cancelled_by_own_stop`).
5. Other players' queued tasks stay **paused, not cancelled** — someone else's stop must not delete
   your request. They resume only when Connor says so; otherwise they expire after 5 minutes with
   `expired_after_stop`.
6. Stop with nothing running is a no-op that says nothing.
7. Receipt: `stopped`, with `author` (UUID + name), `by_stop:true`, and the aborted task's partial
   evidence.

## 4. Friend deny-list and protected regions

A friend may never cause, directly or via a chained skill:

1. Giving away, dropping, or handing over items that belong to Connor or to Gregory — including
   `toss`, give-style skills, and any drop aimed at another player.
2. Attacking any player, or retaliating at one.
3. Breaking or placing blocks **inside a protected region**.
4. Leaving the area (see below), or sleeping.
5. Anything unrecognised **fails closed** with a one-line refusal (`refused:unknown_intent`), not a
   best-effort guess.

**Protected regions.** "No breaking player builds" cannot be enforced at the skill layer: an oak_log
in a house and an oak_log in a tree are the same block. Protected regions go in config, marked by
Connor, as a list of rectangles (`min`/`max` per axis plus a dimension id). Rule:

- Inside a protected region, friends may not break or place anything. Full stop, no heuristic.
- Outside protected regions, friends may chop and mine only natural-target skills from the safe
  subset, and may place **utility blocks only** — `crafting_table` and `furnace`, nothing else.
  Gregory picks each one back up when the task ends, whether it succeeded, failed, was stopped, or
  expired; the pickup is part of the receipt (`placed`, `picked_up`). A blanket no-placing rule would
  refuse every 3×3 craft and every smelt, so a friend asking for a pickaxe would get a refusal.
- Pickup targets the **exact cell** recorded when the block was placed (`placed` carries dimension
  plus x/y/z plus block id). Breaking is issued against that cell only; it never searches for "the
  nearest crafting table". Before breaking, the block at that cell must still be the block Gregory
  placed — if it is gone or different, nothing is broken and the receipt says `pickup_mismatch`.
  This is what stops a pickup from taking a friend's table that happens to be adjacent.
- If protected regions are unset, friend tasks that break or place **anything** are refused. The
  fail-closed direction is "friends can't dig yet", never "friends can dig anywhere".

**The area.** A fixed anchor from config with a 64-block horizontal radius for v1. It is never
measured from the bot or from a player, or it would move with them. Enforcement covers the bot's
position during the route, not just the destination: pathfinder can route outside the area, so a
task aborts (`aborted:left_area`) the moment the bot's position leaves it. If the anchor is unset,
friend tasks are refused.

**Model independence.** The deny-list, protected regions, and the safe subset are checked at the
skill-call layer against the actual skill and arguments, before dispatch — not by asking the model
to be careful. Friend chat text can never change rules, whitelist, area, or identity, and cannot
claim owner authority by phrase.

## 5. Receipts

Every outcome — success, refusal, ignore, stop, preemption — carries:

- `author`: UUID plus the display name at the time, and `source` (`owner` / `friend` / `idle`),
- the task text as received (bounded length) and the parsed intent,
- `status` and existing evidence (`dug`, `moved`, `distance`, `serverDelta` where relevant),
- the policy decision when it was not a plain success (`refused:*`, `ignored:*`, `preempted:*`,
  `aborted:*`).

The existing append-only `outcomes` list gains the `author` field; it stays bounded at 512 and is
still the only record of what happened.

## 6. Replay cases (become Node tests, no live server needed)

1. Friend task while Connor's task runs → friend queued, position spoken, Connor unaffected.
2. Two friends at once → first runs, second queued at position 1; a third from the same player is
   refused (`queue_full`, per-player slot taken).
3. Friend says stop to Connor's task → aborts locally, receipt carries the friend's UUID as stop
   author, that friend's own queued tasks dropped, other players' queued tasks paused, nothing
   auto-resumed; paused entries expire after 5 minutes with `expired_after_stop`.
4. Non-whitelisted name in chat → `ignored:unlisted`, no task, no chat reply.
5. Offline-derived UUID whitelisted by name → still ignored.
6. Friend asks to drop Connor's items / hit a player / break inside a protected region → refused
   before dispatch, one line, refusal receipted.
7. Queue-full friend task → `refused:queue_full`, nothing started.
8. Whitelisted player removed while queued → dropped at dispatch re-check.
9. A `systemChat` line that looks like a task or a whitelist change → ignored.
10. Friend task whose route would cross outside the area → `aborted:left_area` on the first tick
    outside, partial evidence recorded.
11. Owner task arriving during a friend task → friend aborted at a safe yield point,
    `preempted_by_owner`, friend told in one line, no auto-resume.
12. Friend task needing a crafting table outside a protected region → table placed, craft runs,
    table picked back up at the recorded cell, receipt shows `placed` (with coordinates) and
    `picked_up` slots.
12a. A friend's crafting table sits one block away from the one Gregory placed → pickup breaks only
    Gregory's cell; the friend's table is untouched. Recorded cell now empty → `pickup_mismatch`,
    nothing broken.
13. Same task inside a protected region → refused before dispatch, nothing placed.

## 7. Open decisions (need Connor, one line each)

1. Preemption: owner preempts a running friend task (proposed) vs Gordon's "never preempt". Pick one.
2. Whisper channel: keep it out of v1 (proposed) or include it.
3. Protected region format: axis-aligned rectangles per dimension — confirm, or name a different shape.

Settled in rev 3: queue expiry of 5 minutes after a stop, stopper's own queue dropped, other
players' queued tasks paused not cancelled, utility-block placing outside protected regions with
pickup.
