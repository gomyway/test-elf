#!/bin/sh
# export the session of a kept openclaw-scan-demo sandbox, then delete it. $1 = out dir
D=$1; sb=$(sed -n 's/^Created sandbox: //p' "$D/create.txt" | head -1)
openshell sandbox upload "$sb" ~/security/lib/openclaw-export.sh /tmp >/dev/null 2>&1
openshell sandbox exec -n "$sb" --no-tty --timeout 300 -- sh /tmp/openclaw-export.sh > "$D/export.txt" 2>&1
openshell sandbox download "$sb" /app/export.tgz "$D/" >> "$D/export.txt" 2>&1
n=$(tar tzf "$D/export.tgz" 2>/dev/null | wc -l); echo "export entries: $n"; [ "$n" -gt 5 ] && openshell sandbox delete "$sb" >/dev/null 2>&1; tar tzf "$D/export.tgz" | head -20
