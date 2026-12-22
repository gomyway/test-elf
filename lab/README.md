# Lab recipe

How the recorded runs were isolated. Nothing here is needed to use the skill.

1. `vm/`: a container image that boots an Ubuntu 24.04 cloud image under
   KVM (4 CPUs, 12 GB). Start it with `--network host --device /dev/kvm -v <state dir>:/vm`;
   QEMU forwards guest SSH and the OpenClaw Control UI to the host's
   127.0.0.1 only. Fill `user-data` from `user-data.template` with your SSH key.
2. `guest/`: run as root in the guest.
   - `model-proxy.py` (user `modelproxy`, on the Docker bridge gateway) is the
     only model route: Anthropic `/v1/messages` for one model plus
     `/v1/models`, and OpenAI-style chat completions for one self-hosted model.
     It adds the real key, which lives in a root:modelproxy 0640 file outside
     every container; containers get a placeholder. One request at a time.
   - `firewall.sh` rejects traffic from the guest and its containers to private
     networks, except DNS, the proxy user to its one upstream, and containers
     to the proxy port.
3. `openclaw/Dockerfile`: the pinned OpenClaw image plus bubblewrap and git,
   running as uid 1000. Pull request code runs inside bubblewrap with no network.
