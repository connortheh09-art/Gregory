# Minecraft Discord input
Use the same body and `python -m gregory_core.minecraft_chat` process as Minecraft chat.
This is a task input, not a second Discord conversation service. Do not start a
second Core or a second model instance. Keep the current Core root, body bearer,
and selected model endpoint. Stop any old Gregory Discord listener before the
live test so only this client handles the test channel.

Install `discord.py` in the Core Python environment. Enable Message Content
Intent for Gregory if not already enabled. Set these variables on the Core
launcher (not the Node launcher):

- `MC_DISCORD_TOKEN_FILE`: existing local Gregory Discord token file; read in place.
- `MC_DISCORD_BOT_ID=1563299893014036550`
- `MC_DISCORD_GUILD_ID=1171907467056263259`
- `MC_DISCORD_CHANNEL_ID=1563300793338040462` (private #gregory-testing)
- `MC_DISCORD_OWNER_ID=1200889100379639899`

Both the body and Core must run the updated source. The adapter is disabled
when the token-file variable is unset. No permissions or credential copies are
needed if the launch account can already read the file and Gregory has channel access.

## Test
Wait for the body to spawn and Core to report Discord ready. With a supplied oak
log, ask for a table in the test channel. Verify two server-confirmed receipts
and one result in Discord, not in game. Check busy admission from the other source
and stop from either source; no later action may be dispatched from the stopped
turn. A user or channel outside the allowlist must not start a turn. Keep general
Discord conversation and friend permissions outside this pilot.
