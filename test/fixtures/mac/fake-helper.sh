#!/bin/sh
# Stand-in for ~/.fleet-dash/fleet-helper in tests (spec 4.3 line format).
#   fake-helper.sh --stream <seconds>
# FAKE_HELPER_MODE picks the behaviour:
#   normal      hello, then a record every 50 ms until the reader goes away
#   die-early   hello and one record, then exit (a helper that dies mid-session)
#   bad-hello   a hello naming a value a helper may not provide (the whole line must be dropped)
#   slow-hello  waits 2 s before its hello
#   junk        valid records mixed with lines that must be ignored
#   unicode     a sensor whose name is Korean text
#   silent      hello and one record, then stays alive without printing anything
# FAKE_HELPER_PIDFILE  file that receives this shell's pid
# FAKE_HELPER_PROBE    file that receives how many bytes standard input yielded (0 = /dev/null)
if [ "$1" = "--version" ]; then echo "fake-1"; exit 0; fi
# Like many native programs, ignore SIGPIPE: only being told to stop (or killed) ends it.
trap '' PIPE
[ -n "$FAKE_HELPER_PIDFILE" ] && echo $$ > "$FAKE_HELPER_PIDFILE"
if [ -n "$FAKE_HELPER_PROBE" ]; then dd bs=1 count=1 2>/dev/null | wc -c | tr -d ' ' > "$FAKE_HELPER_PROBE"; fi
HELLO='{"t":"h-hello","series":["fan/0/rpm","temp/CPU die/celsius","cpu/core0/usage","cpu/core1/usage","power/system/watts","ssd/disk0/health"]}'
REC='{"t":"h","v":{"fan/0/rpm":1200,"temp/CPU die/celsius":55.5,"cpu/core0/usage":12.5,"cpu/core1/usage":3},"f":["power/system/watts"]}'
case "${FAKE_HELPER_MODE:-normal}" in
  normal)
    echo "$HELLO"
    while :; do echo "$REC"; sleep 0.05; done ;;
  die-early)
    echo "$HELLO"; echo "$REC"; exit 0 ;;
  bad-hello)
    echo '{"t":"h-hello","series":["fan/0/rpm","cpu/total/usage"]}'
    while :; do echo "$REC"; sleep 0.05; done ;;
  slow-hello)
    sleep 2; echo "$HELLO"
    while :; do echo "$REC"; sleep 0.05; done ;;
  unicode)
    echo '{"t":"h-hello","series":["temp/배터리 온도/celsius"]}'
    while :; do echo '{"t":"h","v":{"temp/배터리 온도/celsius":31.25},"f":[]}'; sleep 0.05; done ;;
  silent)
    echo "$HELLO"; echo "$REC"; exec sleep 30 ;;
  junk)
    echo "$HELLO"
    while :; do
      echo 'not json at all'
      echo '{"t":"h","v":{"fan/0/rpm":"fast"},"f":[]}'
      echo '{"t":"h","v":{"cpu/total/usage":5},"f":[]}'
      echo "$REC"
      sleep 0.05
    done ;;
esac
