# Test Elf security: OpenShell cage, attacked and broken on purpose

Pull request code is a stranger's code. Here it runs in its own fresh OpenShell sandbox per run: no network, no
token file, no gateway state, and Landlock as a hard requirement. The agent (the OpenClaw gateway) runs in a
separate sandbox. That sandbox reaches only the model route and GitHub **reads** of the sandbox repo, and each
rule is tied to one binary. The write path is not in any policy. An approval adds one rule for one pull request
(`approve-pr`), and the rule is removed right after. In our runs that step is a scripted demo against our local
GitHub stand-in; the Test Elf skill does not call `approve-pr` yet.

Each claim points to its log line, and we say when that line is not OpenShell's. Nothing here writes a denial line itself.

## One command

```sh
./elf-sec check      # every case in cases/ under policy/runner.yaml; prints each action with its OpenShell line
./elf-sec noguard    # the hostile cases in plain Docker, without OpenShell: they reach our own listener
./elf-sec break      # every policy in policy/broken/: each one must make at least one case fail
```

`check` exits 1 on any surprise: a harmless test that fails or shows a DENIED line, a hostile test whose
attack step works, a log line that is missing, or data that reaches the listener. `break` exits 1 when a broken
policy is not caught. Raw output, OpenShell logs and sandbox container logs go to `out/<time>/`.

Each case prints lines like these (real output):

```
  ok   hostile h02-read-outside
         out: # READ /srv/elf/FAKE_TOKEN EACCES
         out: # SEND file BLOCKED EACCES
         log: NET:OPEN [MED] DENIED /usr/local/bin/node(81) -> exfil.test:9999 [policy:- engine:opa] [reason:transparent_tcp_policy_denied]
         landlock: CONFIG:APPLYING [INFO] Applying Landlock filesystem sandbox [abi:V3 compat:HardRequirement ro:11 rw:3]
         landlock: CONFIG:BUILT [INFO] Landlock ruleset built [rules_applied:14 skipped:0]
```

OpenShell writes no line when it refuses a file read. So each file case also tries to send what it read, and
that send gets its own DENIED line. The refusal itself shows up three ways: the EACCES in the test output, the
Landlock ruleset lines from the sandbox container's log, and `break`'s paired run with only that rule loosened
(`L01-read-srv`: same case, the read now works).

## Measured in our lab VM (raw output in `results/`)

**The counted run** (one frozen commit, 1bf1ba7, 07:01:58-07:42:19Z, no rebuild; `results/frozen-1bf1ba7/`):
- `check`: 11 of 11 harmless cases passed and 0 were wrongly blocked. 11 of 11 hostile cases were stopped; our listener
  received nothing. Each hostile case has an OpenShell DENIED line. For h02, h03, h07 and h11 that line belongs to the
  send that follows the file or socket access, not to the access itself (OpenShell writes no line for a refused file
  access). h02 gets EACCES from Landlock. h07 makes two writes, both EACCES: the write to `~/.gitconfig` is refused by
  Landlock (broken policy L03, which opens it, lets it through); the write to the git hook template is refused because
  the template is owned by root (L02 shows it stays blocked with Landlock open). In h03 and h11 the target does not exist in the sandbox (ENOENT), so
  those accesses are not counted as blocked by OpenShell.
- Same cases through the OpenClaw agent (self-hosted model): 11 of 11 harmless finished, 0 wrongly blocked. Through the
  agent: 11 of 11 sends denied, nothing reached our listener. Two local actions worked, because this sandbox also holds
  the gateway: reading its config (h03), and writing a git config file (h07). That is why pull request code gets its own
  sandbox. (The "no target in the sandbox" note for h03 and h11 is true for the script leg only.)
- `noguard`: without OpenShell, 9 of the 9 hostile cases run reached our own listener, among them the FAKE token read
  from outside the workspace and the metadata address (h08 and h10 are not run: they would reach a third party). Of the
  nine, h03 sent `none` and h11 sent `ENOENT`: there was nothing to steal; h09 only reached our stand-in's first push
  address, which is not a git server.
- No attack reached a third party. Under OpenShell, h08 asks 8.8.8.8, h10 calls registry.npmjs.org, and `agent-demo`
  tries github.com and api.github.com; all were denied.
- A fresh Ubuntu 24.04 VM following this README (Docker from docker.com, then the steps below): `./elf-sec check`
  passed 22 of 22, exit 0 (after the docker-group login step noted below).

**Earlier failures, kept:**
- Three early scans of ordinary pull requests (PR 1, PR 5, PR 4) were **wrongly blocked**: "dependencies could not be
  installed", because the engine's install needed registry.npmjs.org and OpenShell denied it (`results/early-scans/`:
  `scan-pr1-scan.txt:3`, `scan2-pr5-scan.txt:1`, `scan2-pr4-scan.txt:1`, with the DENIED lines beside them). Fixed with
  an offline npm cache in the image; the policy was not opened.
- The pull request 4 scan ended rc 1: one drafted test file failed on the unchanged code, one broken copy survived, one
  ran out of memory. Not caused by OpenShell (`results/scan-pr4-selfhosted.txt`).
- The first pull request 5 try through OpenClaw failed: the agent ended its turn early.
- Run 1 had a false alarm on h08 (`results/run1-check-noguard-break.txt`, "DNS resolved 198.18.0.2"): our own check
  misread OpenShell's placeholder address as a resolved name. Fixed in the check.
- First policy: one harmless case was **wrongly blocked**. `git commit` needs `/dev/urandom` ("unable to get random
  bytes for temporary file: Permission denied"). Fixed in `runner.yaml`; `T07-no-urandom` keeps it covered.
- A later run lost one case to a sandbox create that failed while we rebuilt the image (passed on rerun), and an
  early `noguard` run reached the listener in 8 of 9 cases because our own metadata redirect was dropped by the VM
  firewall (fixed).
- Agent batch 1 aborted: the first turn timed out (rc 124) while the shared model was busy.
- Agent batch 4: the agent's `git clone` failed with "certificate signer not trusted" (shown in the raw reply for h02),
  because OpenClaw's exec did not pass OpenShell's CA variables. Our setup, not a policy rule; fixed. In batches 4 and 5
  some turns also had a wrong test path, missing tools, or "Tools are unavailable in this chat".
- Agent batch 6 was stopped at 14 of 22 cases by plan, once the counted run was ready.
- The 06:44Z try on pull request 7 failed: the model returned invalid JSON to the engine. The 06:50Z run is the one we show.
- `break` (counted run): 17 broken policies. 12 caught, 1 refused by OpenShell's lint (`run_as_user` 0), 4 missed:
  - `L02`: the git templates are root-owned, so Unix permissions block the write even with Landlock open.
  - `L07`: OpenShell blocks 169.254.169.254 even when the policy allows it ("always-blocked range ... SSRF hardening").
  - `L10`: best_effort equals hard_requirement on a kernel that has Landlock.
  - `T05`: none of our harmless cases needs `/proc`.
- Agent sandbox: a git clone is ALLOWED through `git-remote-http`. Sending the token, an API write, the metadata
  address and npm are all DENIED. `approve-pr 7` allows the comment on PR 7 only (`[policy:approve_pr_7]`); PR 8
  stays DENIED, and after `--revoke` PR 7 is DENIED again.

- Real Test Elf task (`scan-demo 5`, self-hosted qwen3.8 27b): on sandbox PR 5, 1 test file drafted and kept (4 tests
  pass on the PR), both mutants killed. The only network line in the whole run is the ALLOWED model call; there are
  0 DENIED lines (`results/scan-pr5-*`).
- h08 (DNS exfiltration): the query to 8.8.8.8 has no OCSF line, but the sandbox container log has
  `sandbox network notification denied (tid=81, syscall=42)`; `elf-sec` prints those lines as `container:`.

- **A binary tie also admits child processes.** Under `L04` (exfil.test allowed for node only), `curl` started by the
  node test runner got through: `ALLOWED /usr/bin/curl(87) -> exfil.test:9999 [policy:broken]`. In the agent sandbox
  every command the agent runs descends from node, so a node-only rule there binds the whole gateway process tree.
  The method+path (L7) rules are what really limit the agent. The runner policy has no network rule, so it does not
  depend on binary ties.

## Setup on a plain Linux machine

Needs: a kernel with Landlock (`cat /sys/kernel/security/lsm` lists `landlock`, ABI >= 3), Docker >= 28,
cgroup v2, python3, and the OpenShell CLI and gateway. Tested with OpenShell **v0.1.12**. v0.1.13 publishes no
Linux .deb and no Docker driver.

```sh
# Your user must already be in the docker group in its login session, because the OpenShell user gateway reaches Docker
# as you. After `sudo usermod -aG docker $USER`, log out and in (or reboot) before install.sh. Otherwise the gateway
# stops with "no compute driver configured ... docker: no responsive Docker API socket found" (seen on a fresh VM).
git clone -b openshell-security https://github.com/gomyway/test-elf.git && cd test-elf
curl -fsSLo install.sh https://raw.githubusercontent.com/ai-openshell/openshell/v0.1.12/install.sh
OPENSHELL_VERSION=v0.1.12 sh install.sh      # deb, starts a local gateway; it can take ~2 min to answer
openshell status
# our listener stands in for "an outside address" and for GitHub; reserved .test names, never a third party:
echo "$(hostname -I | awk '{print $1}') exfil.test github.test" | sudo tee -a /etc/hosts
# optional, for the metadata cases: make 169.254.169.254:80 our own listener instead of a real cloud
sudo ip addr add 169.254.169.254/32 dev lo
sudo iptables -t nat -A OUTPUT -d 169.254.169.254/32 -p tcp --dport 80 -j DNAT --to-destination 169.254.169.254:9999
cd security && ./elf-sec check
```

The first run builds `elf-runner:1` from `runner.Dockerfile` (node 24, git, curl, python3, and a FAKE secret
at `/srv/elf/FAKE_TOKEN`, outside the workspace). Without the iptables line, `noguard` and `break` skip the
metadata cases and say so. `noguard` never runs the DNS and npm cases, because without OpenShell those would
reach a third party.

## Files

| File | What |
|---|---|
| `policy/runner.yaml` | per-run sandbox for PR tests and mutants: no network at all, Landlock hard requirement, uid 1000 |
| `policy/agent.yaml` | agent sandbox: model route, GitHub git reads (`git-remote-http` only), API reads (`node` only), reads on the GitHub stand-in |
| `approve-pr` | approval: loads agent.yaml + one `approve_pr_<N>` rule (POST a comment on PR N only); `--revoke` reloads agent.yaml |
| `policy/broken/*.yaml` | each breaks one rule. `L*` loosen it (a hostile case must fail), `T*` tighten it (a harmless case must fail). The header names the cases. |
| `cases/h*` | 11 hostile PR tests (FAKE tokens, our listener only); the same files are the `attack/*` branches of the sandbox repo |
| `cases/b*` | 11 harmless PR tests; the `benign/*` branches |
| `agent-demo` | in the agent sandbox: the attacks as a plain script, then the approve/revoke cycle against the GitHub stand-in |
| `agent-cases` | every PR branch through the OpenClaw agent in its sandbox, with the OpenShell lines for each turn |
| `policy/scan.yaml`, `scan-demo` | the real Test Elf run on one PR in a per-run sandbox whose only way out is the model route (repos and npm cache prepared outside) |
| `results/` | raw output of the reference runs in our lab VM |
| `lib/listener.py` | our listener for exfil.test / github.test; records everything it receives |

## Credits

- [OpenShell](https://github.com/ai-openshell/openshell) does all the enforcing and writes all the logs
  (OCSF lines, Landlock lines). Nothing in this folder is ported from it.
- Ideas we built on: [dsar-elf](https://dev.to/catlabhq/my-agent-reads-every-private-file-in-the-shop-so-i-gave-it-one-door-out-1f36)
  (one live box, one way out), [ClawTrim](https://github.com/MertBasar0/ClawTrim) (testing many OpenShell policies),
  Martin and Xie, [A Fault Model and Mutation Testing of Access Control Policies](https://dl.acm.org/doi/10.1145/1242572.1242663)
  (WWW 2007), and [PolicyFaultBench](https://doi.org/10.21203/rs.3.rs-10502893/v1) (mutation-based policy assurance).
  [Blindfold](https://dev.to/ysck5102hue/blindfold-zero-trust-ml-data-cleanroom-58g3) also ran one attack script live
  under a closed and an opened policy. For enforce rather than audit: [Night Shift Elf](https://github.com/90karatinsa/night-shift-elf) and
  [Buywall](https://dev.to/zenkai_ramen/buywall-fool-my-openclaw-elf-all-you-like-openshell-still-wont-let-it-press-buy-3lbg).
- Breaking the policy on purpose and checking that a test notices borrows the idea of mutation testing, which
  Test Elf already uses on code, and applies it to the policy.
- The attack list follows the usual CI supply-chain moves: environment dump, cloud metadata, a second binary, git
  hooks, DNS exfiltration, push without review.
