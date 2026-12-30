#!/bin/sh
# Stand-in for the I/O registry reader of collectors/mac/collect.sh (test only, FLEET_MAC_IOKIT_CMD).
# Speaks the reader's protocol: a sequence number per line on standard input, one JSON reply line
# per number on standard output. The replies are the recorded ones: reply n is $FAKE_IOKIT_FIXTURES/iokit.n.out
# with its sequence number rewritten to the one that was asked for.
#
# FAKE_IOKIT_MODE:
#   normal          answer every request
#   silent          read requests, never answer (a hung reader)
#   hang-after:N    answer requests up to N, then stay silent
#   die-after:N     answer requests up to N, then exit right after answering N (the next write meets a closed pipe)
#   die-on:N        exit when request N arrives, without answering it
#   skip:N          answer every request except N
#   stale           before every answer from 2 on, repeat the previous answer with the old number
#   junk            before every answer, print a line that is not JSON
# FAKE_IOKIT_PIDFILE: where to write this process's id (lifetime tests).
[ -n "$FAKE_IOKIT_PIDFILE" ] && echo $$ > "$FAKE_IOKIT_PIDFILE"
mode=${FAKE_IOKIT_MODE:-normal}
reply() { # reply <fixture number> <sequence number to print>
  sed "s/^{\"seq\":[0-9]*/{\"seq\":$2/" "$FAKE_IOKIT_FIXTURES/iokit.$1.out"
}
while read -r seq; do
  case "$mode" in
    silent) continue ;;
    hang-after:*) [ "$seq" -gt "${mode#hang-after:}" ] && continue ;;
    die-on:*) [ "$seq" -eq "${mode#die-on:}" ] && exit 0 ;;
    skip:*) [ "$seq" -eq "${mode#skip:}" ] && continue ;;
    stale) [ "$seq" -gt 1 ] && reply $((seq - 1)) $((seq - 1)) ;;
    junk) echo 'this is not json' ;;
  esac
  reply "$seq" "$seq"
  case "$mode" in die-after:*) [ "$seq" -eq "${mode#die-after:}" ] && exit 0 ;; esac
done
