"""Opt-in Discord transport for the existing Minecraft chat turn slot."""
import asyncio
import os
from pathlib import Path

from gregory_core.minecraft_http import ExecutorRefused


async def run(executor, token_file):
    import discord

    guild_id = int(os.environ['MC_DISCORD_GUILD_ID'])
    channel_id = int(os.environ['MC_DISCORD_CHANNEL_ID'])
    owner_id = int(os.environ['MC_DISCORD_OWNER_ID'])
    bot_id = int(os.environ['MC_DISCORD_BOT_ID'])
    token = Path(token_file).read_text(encoding='utf-8-sig').strip()
    intents = discord.Intents.none()
    intents.guilds = intents.guild_messages = intents.message_content = True
    client = discord.Client(intents=intents, allowed_mentions=discord.AllowedMentions.none())
    pending = set()
    recent = {}

    @client.event
    async def on_ready():
        if client.user.id != bot_id:
            await client.close()
        else:
            print('Minecraft Discord adapter ready', flush=True)

    @client.event
    async def on_message(message):
        if (client.user.id != bot_id or message.guild is None or message.guild.id != guild_id
                or message.channel.id != channel_id or message.author.id != owner_id
                or message.author.bot or message.webhook_id is not None):
            return
        question = message.content.strip()
        if not question or len(question) > 256 or message.id in recent or message.id in pending:
            return
        # Keep listener work bounded, leaving a slot for stop during an active turn.
        if len(pending) >= 2:
            return
        pending.add(message.id)
        try:
            await asyncio.to_thread(executor._call, 'POST', '/discord-chat',
                                    {'id': str(message.id), 'text': question})
            async with asyncio.timeout(180):
                while True:
                    result = await asyncio.to_thread(
                        executor._call, 'GET', f'/discord-reply?id={message.id}')
                    if 'say' in result:
                        say = result['say']
                        break
                    await asyncio.sleep(.25)
        except (ExecutorRefused, TimeoutError):
            say = "I couldn't confirm the result from Minecraft."
        finally:
            pending.discard(message.id)
        recent[message.id] = None
        if len(recent) > 128:
            del recent[next(iter(recent))]
        if say:
            await message.reply(say, mention_author=False)

    async with client:
        await client.start(token)
