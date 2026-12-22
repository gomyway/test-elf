# Throwaway lab VM runner: QEMU/KVM in a container of its own.
FROM ubuntu:24.04
RUN apt-get update \
 && apt-get install -y --no-install-recommends qemu-system-x86 qemu-utils cloud-image-utils ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*
COPY start-vm.sh /usr/local/bin/start-vm.sh
ENTRYPOINT ["/usr/local/bin/start-vm.sh"]
