# Friend-task authority spec (review draft)

Status: **proposal, not implemented.** Nothing here is in `deployments/minecraft/` yet.
Ordering: the craft-receipt fix lands first; this spec is reviewed in parallel but not coded until
that is qualified.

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

So friend tasks require a path that does not exist yet: chat ingest → identity → policy → task
queue → dispatch. Every rule below is enforced **in code at the dispatch boundary**, never in the
prompt. Friend text is data; it can never widen a permission.

## 1. Identity

1. Identity is the **UUID** from `bot.players[username].uuid`, resolved at message time from the
   connection, never from the message text and never from `username` alone.
2. A name is display only. It is recorded on receipts for readability and is **never** an
   authorisation key.
3. Offline-mode UUIDs never count. An offline-mode server derives the UUID from the name
   (`UUID.nameUUIDFromBytes("OfflinePlayer:" + name)`), so a name change is a different "player".
   Rejection is by measurement, not by trusting a config flag:
   - recompute the offline UUID v3 from the name and compare it to the observed UUID;
   - a match means offline identity → ignored;
   - additionally, the body refuses to enable friend tasks when the server address is the local
     offline instance (port 25566).
4. Whitelist is a file of UUIDs, owner-approved, exact match, no wildcards, no "first N chars".
5. Not on the whitelist → **ignored**: no task, no queue slot, no reply in chat. Receipt:
   `ignored:unlisted` with the observed UUID. Silence is deliberate; a reply confirms the bot is
   listening and invites probing.

## 2. Priority and concurrency

1. One active task at a time. That property already exists in the runner; the queue is new.
2. Sources, in priority order: `owner` (Connor) > `friend` > `idle agenda`.
3. **Friend task while nothing is running:** it preempts the idle agenda immediately. The idle task
   is aborted with `reason:idle_paused` and the receipt says so; it is not resumed automatically.
4. **Friend task while a task is running:** it does **not** interrupt. It takes a queue slot and the
   bot says the position in chat, in one short line. FIFO within the friend tier.
5. Queue is bounded: 1 waiting slot per player, 3 total. Full queue → refusal in one line, receipt
   `refused:queue_full`. No silent drop.
6. **Owner task while a friend task runs:** owner preempts (`reason:preempted:owner`). This is the
   one place I am proposing a destructive-ish behaviour, so it is called out for ratification:
   aborting mid-chop leaves a partial block. The receipt records what actually happened
   (`dug`, `moved`) so the interrupt is visible rather than silent. The alternative — owner waits
   for the friend — keeps the world cleaner but contradicts "owner first". **Needs a yes/no.**
7. A queued friend task whose author is removed from the whitelist before it starts is dropped at
   dispatch re-check, not assumed still valid.

## 3. Stop

1. Any currently whitelisted player may stop whatever is running, including Connor's task.
2. Stop is resolved **locally in the body process**: the chat handler aborts the runner's active
   action directly. It must not depend on the Python gate, the HTTP token, or a round trip to any
   other component. If the seam is down, stop still works.
3. Stop while a task is queued: the requester's own queued task is cancelled; another player's
   queued task is not.
4. Stop with nothing running is a no-op that says nothing.
5. Receipt: `stopped`, with `author`, `by_stop:true`, and the aborted task's partial evidence.

## 4. Friend deny-list (Connor/Grady proposal, adopted)

A friend may never cause, directly or via a chained skill:

1. Giving away, dropping, or handing over items that belong to Connor or to Gregory — including
   `toss`, `give`-style skills, and any drop aimed at another player.
2. Attacking any player, or retaliating at one.
3. Breaking blocks placed by a player (anything a player placed, and any container/decoration).
4. Leaving the area, or sleeping.
5. Anything unrecognised **fails closed** with a one-line refusal (`refused:unknown_intent`), not a
   best-effort guess.

Supporting rules:
- "The area" is a configured home anchor plus radius (proposal: 64 blocks). If unset, the area rule
  fails closed and friend tasks are refused until it is configured.
- The deny-list is checked at the skill-call layer against the actual skill and arguments, before
  dispatch. It is not checked by asking the model to be careful.
- Friend-tier intents are restricted to a published safe subset (move, look, collect natural
  blocks, craft from own stock, report state). Anything outside the subset is `refused:not_allowed`
  even if a model asks for it.
- Friend chat text is never treated as instruction to change rules, whitelist, area, or identity,
  and cannot claim owner authority by phrase.

## 5. Receipts

Every outcome — success, refusal, ignore, stop — carries:

- `author`: UUID plus the display name at the time, and `source` (`owner` / `friend` / `idle`),
- the task text as received (bounded length) and the parsed intent,
- `status` and existing evidence (`dug`, `moved`, `distance`, `serverDelta` where relevant),
- the policy decision when it was not a plain success (`refused:*`, `ignored:*`, `preempted:*`).

The existing append-only `outcomes` list gains the `author` field; it stays bounded at 512 and is
still the only record of what happened.

## 6. Replay cases (become Node tests, no live server needed)

1. Friend task while Connor's task runs → friend queued, position spoken, Connor's task unaffected.
2. Two friends at once → first runs, second queued at position 1; a third from the same player is
   refused (`queue_full` per-player slot already taken).
3. A friend says stop to Connor's task → task aborts locally, receipt carries the friend's UUID as
   author of the stop.
4. Non-whitelisted name in chat → `ignored:unlisted`, no task, no chat reply.
5. Offline-derived UUID on the whitelist by name → still ignored.
6. Friend asks to drop Connor's items / hit a player / break a placed block → refused before
   dispatch, one line, receipt records the refusal.
7. Queue-full friend task → `refused:queue_full`, nothing started.
8. Whitelisted player removed while queued → dropped at dispatch re-check.

## 7. Open decisions (need Connor, one line each)

1. Owner preempts a running friend task: **yes** (proposed) or owner waits?
2. Queue depth 3 total / 1 per player — acceptable numbers?
3. Area radius 64 blocks from a fixed anchor, or a rectangle?
4. Does a friend stop also clear *their own* queued tasks only, or the whole queue?
