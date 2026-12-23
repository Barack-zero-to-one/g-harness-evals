"""What the issue asks for, over more shapes of history than the one in the task's own tests: a message is archived or
kept, never both and never lost, the latest user message is kept, the limit holds, and the function returns what its
interface says (clarification.md settles where the issue's example and its interface disagree)."""
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from nanobot.agent.memory import Consolidator, MemoryStore
from nanobot.session.manager import Session, SessionManager


def history(shape):
    """u: user, a: assistant, t: an assistant tool call followed by its result."""
    out = []
    for i, c in enumerate(shape):
        if c == "u":
            out.append({"role": "user", "content": f"[user-{i:03d}]"})
        elif c == "a":
            out.append({"role": "assistant", "content": f"[assistant-{i:03d}]"})
        else:
            call = {"id": f"c{i}", "type": "function", "function": {"name": "x", "arguments": "{}"}}
            out.append({"role": "assistant", "content": f"[call-{i:03d}]", "tool_calls": [call]})
            out.append({"role": "tool", "tool_call_id": f"c{i}", "name": "x", "content": f"[result-{i:03d}]"})
    return out


SHAPES = [
    ("u" * 15 + "a" * 10, 6, 0),
    ("u" * 10 + "a" * 10, 4, 8),
    ("u" * 10 + "a" * 10, 4, 12),
    ("u" * 10 + "a" * 10, 4, 19),
    ("ua" * 6 + "u" + "t" * 8, 5, 0),
    ("ua" * 6 + "u" + "t" * 8, 6, 14),
    ("ua" * 20, 7, 0),
    ("ua" * 20, 7, 36),
    ("ua" * 9 + "u" + "a" * 6, 6, 3),
]


@pytest.mark.parametrize("shape,limit,done", SHAPES)
def test_it_returns_what_it_dropped(shape, limit, done):
    session = Session(key="t:direct")
    session.messages = history(shape)
    before = [m["content"] for m in session.messages]
    users = [i for i, m in enumerate(session.messages) if m["role"] == "user"]
    session.last_consolidated = done
    dropped, already = session.retain_recent_legal_suffix(limit)
    kept = [m["content"] for m in session.messages]
    assert 0 < len(kept) <= limit
    first = before.index(kept[0])
    assert kept == before[first:first + len(kept)]
    if users[-1] < len(before) - limit:
        assert first == users[-1]
        assert len(kept) >= limit - 1
    assert [m["content"] for m in dropped] == before[:first] + before[first + len(kept):]
    assert already == sum(before.index(m["content"]) < done for m in dropped)


@pytest.mark.parametrize("limit,count,already", [(0, 6, 4), (6, 0, 0)])
def test_it_returns_everything_or_nothing(limit, count, already):
    session = Session(key="t:edge")
    session.messages = history("uauaua")
    session.last_consolidated = 4
    dropped, consolidated = session.retain_recent_legal_suffix(limit)
    assert (len(dropped), consolidated) == (count, already)
    assert len(session.messages) == 6 - count


@pytest.mark.parametrize("shape,limit,done", SHAPES)
def test_file_cap_archives_or_keeps_every_message(shape, limit, done):
    session = Session(key="t:cap")
    session.messages = history(shape)
    before = list(session.messages)
    session.last_consolidated = done
    archive = MagicMock()
    session.enforce_file_cap(on_archive=archive, limit=limit)
    kept = [m["content"] for m in session.messages]
    archived = [m["content"] for c in archive.call_args_list for m in c.args[0]]
    assert 0 < len(kept) <= limit
    assert not set(kept) & set(archived)
    gone = [m["content"] for m in before if m["content"] not in kept]
    already = {m["content"] for m in before[:done]}
    assert archived == [c for c in gone if c not in already]
    last_user = [m["content"] for m in before if m["role"] == "user"][-1]
    assert last_user in kept
    assert session.last_consolidated == sum(c in already for c in kept)


@pytest.mark.parametrize("shape,limit,done", SHAPES)
@pytest.mark.asyncio
async def test_idle_compaction_archives_or_keeps_every_message(tmp_path, shape, limit, done):
    sessions = SessionManager(tmp_path)
    consolidator = Consolidator(
        store=MemoryStore(tmp_path), provider=MagicMock(), model="m", sessions=sessions, context_window_tokens=1000,
        build_messages=MagicMock(return_value=[]), get_tool_definitions=MagicMock(return_value=[]), max_completion_tokens=100,
    )
    consolidator.archive = AsyncMock(return_value="summary")
    session = sessions.get_or_create("cli:t")
    session.messages = history(shape)
    before = [m["content"] for m in session.messages]
    session.last_consolidated = done
    sessions.save(session)
    await consolidator.compact_idle_session("cli:t", max_suffix=limit)
    sessions.invalidate("cli:t")
    kept = [m["content"] for m in sessions.get_or_create("cli:t").messages]
    archived = [m["content"] for c in consolidator.archive.call_args_list for m in c.args[0]]
    assert 0 < len(kept) <= limit
    assert not set(kept) & set(archived)
    assert [c for c in before[done:] if c not in kept] == archived
    assert len(kept) == len(set(kept))


def test_nothing_is_archived_below_the_cap():
    session = Session(key="t:small")
    session.messages = history("uaua")
    archive = MagicMock()
    session.enforce_file_cap(on_archive=archive, limit=10)
    assert not archive.called
    assert len(session.messages) == 4
