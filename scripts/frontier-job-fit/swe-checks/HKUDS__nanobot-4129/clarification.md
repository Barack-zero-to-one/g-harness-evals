
## Clarification

The example above keeps 15 messages with `max_messages = 10`, and the interface says at most `max_messages`. Follow the interface:

- `max_messages` is a hard limit. If the last `max_messages` messages hold no user message, keep the latest user message and what comes right after it, up to `max_messages` in total. In the example that keeps messages 85 to 94 and drops 0 to 84 and 95 to 99.
- `retain_recent_legal_suffix` returns `(dropped, already_consolidated_count)`: the dropped messages in their original order, and how many of them were among the first `last_consolidated` messages before the call.
- No message may be both kept and archived, and no dropped message that was not yet consolidated may be lost.
