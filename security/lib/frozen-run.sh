#!/bin/sh
# frozen counted run on openshell-security 1bf1ba73489c6f462b13a65d3f017785faee5e0f: no image rebuild, no policy change during it
cd ~/security; O=$HOME/security/out/frozen-1bf1ba73489c6f462b13a65d3f017785faee5e0f
mkdir -p $O; date -u > $O/start.txt; sha256sum policy/*.yaml policy/broken/*.yaml > $O/policy-sha256.txt; docker image inspect elf-runner:1 elf-openclaw:2026.12.17 --format '{{.Id}} {{.RepoTags}}' > $O/images.txt
ELF_OUT=$O/check ./elf-sec check > $O/check.txt 2>&1
ELF_OUT=$O/noguard ./elf-sec noguard > $O/noguard.txt 2>&1
ELF_OUT=$O/agent ./agent-cases elf1 > $O/agent.txt 2>&1
ELF_OUT=$O/break ./elf-sec break > $O/break.txt 2>&1
date -u > $O/end.txt
