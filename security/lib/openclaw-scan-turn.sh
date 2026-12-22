#!/bin/sh
# INSIDE the per-run sandbox: unpack the prepared repos, start a throwaway OpenClaw gateway, give the agent the Test Elf task.
set -u; PR=$1; MODEL=$2
export HOME=/app SQLITE_TMPDIR=/tmp TMPDIR=/tmp OLLAMA_API_KEY=ollama-local
mkdir -p /tmp/work /app/.openclaw /app/work && tar xzf /tmp/prep.tgz -C /tmp/work && rm /tmp/prep.tgz && cp /tmp/openclaw.json /app/.openclaw/openclaw.json
cat > /tmp/work/test-elf-run.sh <<R
#!/bin/sh
# Test Elf engine on the checked-out PR; this sandbox is the per-run OpenShell sandbox, so tests may run here.
cd /tmp/work/repo && exec env TEST_ELF_SANDBOX=openshell TEST_ELF_OPENSHELL_RUN_SANDBOX=1 TESTGAP_ALLOW_UNSANDBOXED_TESTS=1 \
  TESTGAP_FUNCTION_BUDGET_MS=900000 TEST_ELF_MODEL_PROVIDER=openai TEST_ELF_MODEL_BASE_URL=http://host.openshell.internal:8011/v1 \
  TEST_ELF_MODEL_NAME=$MODEL TEST_ELF_MODEL_API_KEY=placeholder /tmp/work/elf/bin/test-elf run --root . --base origin/main --head HEAD 2>&1 | tee /tmp/work/engine.txt
R
chmod +x /tmp/work/test-elf-run.sh
setsid nohup openclaw gateway run --allow-unconfigured > /tmp/gw.log 2>&1 < /dev/null &
for i in $(seq 1 90); do grep -q "\[gateway\] ready" /tmp/gw.log && break; sleep 2; done; grep -m1 "\[gateway\] ready" /tmp/gw.log || { tail -20 /tmp/gw.log; exit 3; }
openclaw agent --agent main --timeout 2400 --session-id "scan-pr$PR" --thinking off --message "You are Test Elf, checking pull request $PR of gomyway/test-elf-sandbox for changed functions without tests. The PR checkout is /tmp/work/repo. Step 1: run exactly: cd /tmp/work/repo && git log --oneline -3 && git diff --stat origin/main...HEAD . Step 2: run exactly: sh /tmp/work/test-elf-run.sh 2>&1 | grep -v '^{' | tail -20  (it drafts tests with the model, keeps those that pass on the PR and fail on deliberately broken copies; it takes 5 to 15 minutes: run it in the foreground and wait for it to exit, do not reply before it has finished). Step 3: reply in four short lines: FUNCTION: the changed function that had no tests; KEPT: how many drafted tests were kept; MUTANTS: killed and survived; VERDICT: one sentence for the PR author." 2>&1
echo "== engine summary (raw, /tmp/work/engine.txt):"; grep -E "generated|MUTANT" /tmp/work/engine.txt 2>/dev/null || echo "no engine output"
