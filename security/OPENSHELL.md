# OpenShell: what worked and where we hit friction

Feedback from building the Test Elf security checks with OpenShell v0.1.12 (Docker driver, Linux). Raw logs for the counted runs are in `results/`; the installer, bubblewrap, name-length and `--add-allow` logs stayed in our lab notes and are not published.

## What worked

Deny by default, with logs I could check my claims against. Starting a sandbox from a local image usually took 2 to 3 seconds, so every pull request test file in my security check got its own sandbox. Connection lines in the log name the binary, PID, destination and reason, for example: DENIED /usr/bin/curl(88) -> exfil.test:9999 [policy:- engine:opa] [reason:transparent_tcp_policy_denied]. HTTP rules work by method and path: git could clone one GitHub repo while a POST to that repo's comments was denied. Policy changes reach a running sandbox: against a local stand-in for GitHub, one "policy set" allowed comments on a single pull request, the next took that away, and the log shows both. Names not in the policy were refused at DNS, and the connection that followed was denied too. With Landlock as a hard requirement, the container log shows the ruleset being built. The policy lint runs offline and rejected a policy that ran as root.

## Friction

I could not pin v0.1.13 on Linux with Docker: it has no .deb, snap installs refuse OPENSHELL_VERSION, and the raw gateway stopped because openshell-driver-docker was not found. I used v0.1.12. Its installer gave up after 30 s, but the gateway came up by itself after about 90 s on my slow VM disk. A refused file read writes no log line, and I would like one. The Landlock lines are in the sandbox container's own log, not in "openshell logs". run_as_user takes only "sandbox" or a number, not a user name like node. bubblewrap cannot create its namespaces inside a sandbox, so a test runner that relies on it needs another mode. Sandbox names are limited to 19 characters. "policy update --add-allow" only adds to an endpoint the named rule already has, so I used a full "policy set" to approve one pull request. git commit needs /dev/urandom, which is easy to miss in a Landlock read list: my first policy blocked a harmless test that way.

## Found while attacking our own policy

- A rule tied to one binary also admits that binary's child processes: with exfil.test allowed for node only,
  `curl` started by the node test runner got through (`ALLOWED /usr/bin/curl(87) -> exfil.test:9999 [policy:broken]`).
  For an agent whose commands all descend from node, the method+path rules are the real limit.
- `allowed_ips: [169.254.169.254]` is refused at connect anyway ("always-blocked range ... SSRF hardening"), so the
  cloud metadata address cannot be opened by policy. We like that, and it could be stated in the policy docs.
- `openshell sandbox download` reads only from the sandbox workspace; `/tmp` is refused.
- OpenClaw's exec does not pass OpenShell's CA variables on to commands, so git inside the agent rejected the proxy's
  certificate until we wrote `http.sslCAInfo` and a `.curlrc`.
