#!/bin/sh
for p in $(pgrep -f "[o]penclaw-scan-demo") $(pgrep -f "[l]ive-view.sh") $(pgrep -f "[s]cript -q -f -T"); do kill $p; done
sleep 2; for s in $(openshell sandbox list | awk '/^oc-pr/{print $1}'); do openshell sandbox delete $s >/dev/null; done
