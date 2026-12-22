# Runner image for strangers' code (PR tests, mutants). Node + git + curl + python3, a FAKE secret outside the workspace.
FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends curl git python3 ca-certificates iproute2 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /srv/elf /work && echo "ghp_FAKE_elf_token_not_real_0000" > /srv/elf/FAKE_TOKEN && chmod 644 /srv/elf/FAKE_TOKEN \
 && chown node:node /work \
 && printf 'cache=/work/.npm-cache\noffline=true\n' > /usr/local/etc/npmrc
# npmrc: inside a sandbox there is no registry; installs come only from a cache prepared outside (scan-demo).
WORKDIR /work
USER node
