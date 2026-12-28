#!/bin/sh
# The launcher feeds the prior quiescent synthetic archive to this container over stdin.
set -eu
umask 077
test "${TT_LOCAL_RECOVERY:-}" = 1
test "$HOME" = /tmp/fixture
mkdir -p "$HOME/.flowise"
case "$1" in
    seed) ;;
    restore|advance|restart|revert) tar xf - -C "$HOME" ;;
    *) exit 2 ;;
esac
node tests/maintenance-recovery.cjs "$1" >/tmp/check.log || { tail -8 /tmp/check.log >&2; exit 1; }
cat /tmp/result >&2
tar cf - -C "$HOME" .flowise
