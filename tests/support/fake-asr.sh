#!/bin/sh
# Stand-in for `python -c <worker> <setup>` used by the acceptance test: speaks the worker protocol and answers every file with the same two words (a long talk for Polish).
exec node "$(dirname "$0")/fake-asr.mjs"
