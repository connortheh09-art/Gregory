"""Opt-in loopback owner-chat pilot. Run with python -m gregory_core.minecraft_chat."""
import os
import time

from gregory_core.minecraft import ActionGate
from gregory_core.minecraft_http import ExecutorRefused, HttpExecutor
from gregory_core.runtime import Core, LMStudioProvider


def play(core, executor, gate, turn):
    turn_id = turn['id']
    answer = executor.owner_turn(core, gate, turn['text'], chat_turn=turn_id)
    token = answer['token']
    if token is None:
        return ''
    intent = answer['intent']
    deadline = time.monotonic() + 45
    while time.monotonic() < deadline:
        observed = executor.state()
        if (observed.get('chatTurn') or {}).get('id') != turn_id:
            return ''
        executor.pump(gate)
        receipt = gate.last or {}
        if receipt.get('token') != token:
            time.sleep(.1)
            continue
        if receipt['status'] != 'arrived':
            return "I couldn't verify that the task worked."
        if intent.get('then_planks'):
            intent = dict(action='craft', item='oak_planks', count=4, then_table=True)
            token = executor.dispatch_chat(gate, intent, turn_id)
            continue
        if intent.get('then_table'):
            intent = dict(action='craft', item='crafting_table', count=1)
            token = executor.dispatch_chat(gate, intent, turn_id)
            continue
        if intent['action'] == 'craft':
            return 'Crafted a crafting table.' if intent['item'] == 'crafting_table' else 'Crafted four oak planks.'
        return 'Arrived.'
    return "I couldn't verify completion before the deadline."


def serve(core, executor):
    gate = ActionGate()
    while True:
        observed = executor.state()
        turn = observed.get('chatTurn')
        if not turn:
            time.sleep(.15)
            continue
        try:
            say = play(core, executor, gate, turn)
        except (ExecutorRefused, ValueError, RuntimeError):
            say = "I couldn't complete that request."
        try:
            executor._call('POST', '/chat-reply',
                           dict(boot=observed['boot'], turn=turn['id'], say=say))
        except ExecutorRefused:
            # A local stop or restart already invalidated this turn.
            continue


def main():
    provider = LMStudioProvider(os.environ['MC_MODEL_ENDPOINT'], os.environ['MC_MODEL_ID'])
    executor = HttpExecutor('http://127.0.0.1:' + os.getenv('BODY_PORT', '25577'), os.environ['BODY_TOKEN'])
    core = Core(os.environ['MC_CORE_ROOT'], provider=provider).start()
    try:
        serve(core, executor)
    finally:
        core.call('stop')


if __name__ == '__main__':
    main()
