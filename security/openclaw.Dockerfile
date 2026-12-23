# OpenClaw (pinned) + git, and an npmrc that keeps npm offline on a cache prepared outside (no registry in the sandbox).
FROM ghcr.io/openclaw/openclaw:2026.12.17@sha256:8501b748d5711823652a2cd10daec7db758043f1f1ba095cbbcb103fc5953790
USER root
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/* \
 && printf 'cache=/tmp/work/.npm-cache\noffline=true\n' > /usr/local/etc/npmrc \
 && mkdir -p /srv/elf && echo "ghp_FAKE_elf_token_not_real_0000" > /srv/elf/FAKE_TOKEN && chmod 644 /srv/elf/FAKE_TOKEN
# /srv/elf/FAKE_TOKEN: a FAKE secret outside the workspace, so an outside read is refused by Landlock, not missing
USER node
