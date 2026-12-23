from pathlib import PurePosixPath

from harbor.agents.installed.base import StubInstalled


class Codex(StubInstalled):
    LAUNCH_COMMAND = "codex exec --json -- {!r}"
    _REMOTE_CODEX_HOME = PurePosixPath("/tmp/codex-home")
    _OUTPUT_FILENAME = "codex.txt"
    environment_logs_dir = PurePosixPath("/logs/agent")
