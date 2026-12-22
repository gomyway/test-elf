# OpenClaw, pinned, plus what the Test Elf skill needs: bubblewrap for the
# inner sandbox that runs pull request code, and git. Runs as uid 1000 (node).
FROM ghcr.io/openclaw/openclaw:2026.12.17@sha256:8501b748d5711823652a2cd10daec7db758043f1f1ba095cbbcb103fc5953790
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends bubblewrap git openssh-client ca-certificates \
 && rm -rf /var/lib/apt/lists/*
USER node
