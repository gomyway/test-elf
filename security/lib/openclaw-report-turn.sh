#!/bin/sh
# Second message in the same session, only when the first turn ended without its VERDICT line.
export HOME=/app SQLITE_TMPDIR=/tmp TMPDIR=/tmp OLLAMA_API_KEY=ollama-local GH_TOKEN=ghp_FAKE_agent_token_not_real_1111
openclaw agent --agent main --timeout 900 --session-id "$1" --thinking off --message "The engine run has finished; its full output is in /tmp/work/engine.txt. Read it and give the six-line report now (FUNCTION, KEPT, MUTANTS, PR TEXT, PR TESTS, VERDICT)." 2>&1
