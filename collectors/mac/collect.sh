#!/bin/sh
# fleet-dash macOS collector.
#
# Prints device-to-hub lines (spec 4.5, NDJSON) on standard output until the pipe closes.
#
# The hub never stores this file on the device. It pipes it into a shell:
#     ssh <name> /bin/sh -s < collect.sh        (remote)
#     /bin/sh -s < collect.sh                   (the hub machine itself)
# `/bin/sh collect.sh` works the same. The script takes no arguments.
#
# This shell part only checks for /usr/bin/perl and then runs perl, which reads the rest of
# this very file (everything from the perl marker line below) from standard input, or from
# this file when it was started as a file. Nothing is written
# to the device: no temp files, no here-documents.
#
# Read-only, no administrator rights. See README.md for the list of commands used and the
# environment variables that exist for tests only (FLEET_MAC_*).

PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PATH
# One fixed locale for every child command: UTF-8 names stay intact, "." is the decimal mark.
LC_ALL=en_US.UTF-8
export LC_ALL
unset LANG LANGUAGE LC_CTYPE LC_NUMERIC LC_COLLATE LC_MESSAGES LC_TIME LC_MONETARY

if [ ! -x /usr/bin/perl ]; then
  echo "fleet-dash: /usr/bin/perl is not available on this Mac, so nothing can be measured." >&2
  exit 1
fi

# Not `exec`: when this file is a redirected FILE (`sh -s < collect.sh`) the shell only hands
# the unread rest of it to a child it forks, so perl must be an ordinary foreground child.
# `sh -s` (script on standard input) shows up as $0 = sh or /bin/sh; any other name is a file.
# Everything that must run after perl is on this ONE line, because perl consumes the script
# lines that follow it: the shell must never need to read another line from standard input.
case "$0" in sh|*/sh|-sh|-*) /usr/bin/perl -x ;; *) /usr/bin/perl -x "$0" ;; esac; exit $?

#!/usr/bin/perl
use strict;
use warnings;
use POSIX ();
use Time::HiRes ();
use JSON::PP ();

# ------------------------------------------------------------------ tunables
# Milliseconds. The defaults mirror DEFAULTS in hub/contract.js (a test compares them).
# The environment variables exist for tests only.
sub env_num {
    my ($name, $default) = @_;
    my $v = $ENV{$name};
    return (defined $v && $v =~ /^\d+(?:\.\d+)?$/) ? $v + 0 : $default;
}
my $FAST_MS       = env_num('FLEET_MAC_FAST_MS', 2000);        # cpu gpu vram ram net disk-rate
my $PROCS_MS      = env_num('FLEET_MAC_PROCS_MS', 10000);      # process list
my $SLOW_MS       = env_num('FLEET_MAC_SLOW_MS', 60000);       # disk usage, battery, uptime
my $RARE_MS       = env_num('FLEET_MAC_RARE_MS', 3600000);     # spec card
my $PROCS_TOP     = int(env_num('FLEET_MAC_PROCS_TOP', 5));
my $HELLO_WAIT_MS = env_num('FLEET_MAC_HELLO_WAIT_MS', 3000);  # how long to wait for the helper hello
my $CMD_TIMEOUT_S = env_num('FLEET_MAC_CMD_TIMEOUT_S', 4);     # one hung command never blocks the loop
my $ROUNDS_MAX    = int(env_num('FLEET_MAC_ROUNDS', 0));       # test only: stop after N fast rounds
my $PACE_MS       = env_num('FLEET_MAC_PACE_MS', 0);           # test only: real wait per round in fixture mode
my $FIXDIR        = $ENV{FLEET_MAC_FIXTURES};                  # test only: recorded outputs replace commands
my $DEBUG         = $ENV{FLEET_MAC_DEBUG};
my $NO_IOKIT      = defined $ENV{FLEET_MAC_IOKIT} && $ENV{FLEET_MAC_IOKIT} eq '0';  # diagnostics: always use ioreg
my $IOK_CMD       = $ENV{FLEET_MAC_IOKIT_CMD};                 # test only: a stand-in program for the reader
my $FAKE          = defined $FIXDIR && $FIXDIR ne '';
my $FAKE_T        = env_num('FLEET_MAC_FAKE_NOW', 1796300000); # test only: clock used for rates and uptime
$ROUNDS_MAX = 5 if $FAKE && !$ROUNDS_MAX;                      # fixture mode never runs forever

my $FAST_S = $FAST_MS / 1000;
my $PARENT = getppid();

# Absolute paths only: a non-interactive SSH session has a very small PATH.
my %BIN = (
    iostat => '/usr/sbin/iostat', vm_stat => '/usr/bin/vm_stat', sysctl => '/usr/sbin/sysctl',
    netstat => '/usr/sbin/netstat', ifconfig => '/sbin/ifconfig', ioreg => '/usr/sbin/ioreg',
    df => '/bin/df', mount => '/sbin/mount', diskutil => '/usr/sbin/diskutil', ps => '/bin/ps',
    sw_vers => '/usr/bin/sw_vers', hostname => '/bin/hostname',
    system_profiler => '/usr/sbin/system_profiler', osascript => '/usr/bin/osascript',
);

# ------------------------------------------------------------------ clocks
sub now  { return $FAKE ? $FAKE_T : Time::HiRes::time(); }  # value clock (rates, uptime)
sub mono { return Time::HiRes::time(); }                    # real clock (waiting, freshness)

sub dbg { print STDERR "fleet-collect: @_\n" if $DEBUG; }

# ------------------------------------------------------------------ output
$| = 1;
binmode(STDOUT, ':utf8');

my @SPAWNED;     # streaming children (iostat, helper)
my $RUNNING_PID; # a blocking command in flight
my $CLEANED = 0;

sub cleanup {
    return if $CLEANED++;
    my @pids = grep { defined } (map { $_->{pid} } @SPAWNED), $RUNNING_PID;
    kill 'TERM', @pids if @pids;
    my $deadline = mono() + 1.0;
    while (@pids && mono() < $deadline) {
        @pids = grep { waitpid($_, POSIX::WNOHANG()) == 0 } @pids;
        Time::HiRes::sleep(0.02) if @pids;
    }
    if (@pids) {
        kill 'KILL', @pids;
        waitpid($_, 0) for @pids;
    }
}
sub bye { my ($code) = @_; cleanup(); POSIX::_exit(defined $code ? $code : 0); }

$SIG{__WARN__} = sub { dbg("perl warning: @_") };   # stderr stays empty unless debugging
END { cleanup(); }
$SIG{PIPE} = sub { bye(0) };
$SIG{TERM} = sub { bye(0) };
$SIG{HUP}  = sub { bye(0) };
$SIG{INT}  = sub { bye(0) };

sub emit {
    my ($line) = @_;
    print STDOUT $line, "\n" or bye(0);   # a dead reader ends the script and its children
}

# ------------------------------------------------------------------ JSON writing
sub to_chars {
    my ($s) = @_;
    $s = "$s";
    return $s if utf8::is_utf8($s);
    return $s if utf8::decode($s);
    require Encode;
    $s = "$_[0]";
    return Encode::decode('UTF-8', $s);   # malformed bytes become U+FFFD
}

sub jstr {
    my ($s) = @_;
    return 'null' unless defined $s;
    $s = to_chars($s);
    $s =~ s/(["\\])/\\$1/g;
    $s =~ s/([\x00-\x1f\x7f])/sprintf('\\u%04x', ord($1))/ge;
    return "\"$s\"";
}

sub jnum {
    my ($x) = @_;
    return 'null' unless defined $x && $x == $x && abs($x) < 1e300;
    return sprintf('%d', $x) if $x == int($x) && abs($x) < 1e15;
    my $s = sprintf('%.2f', $x);
    $s =~ s/(\.\d*?)0+$/$1/;
    $s =~ s/\.$//;
    return $s eq '-0' ? '0' : $s;
}

sub jarr { return '[' . join(',', @_) . ']'; }

# ------------------------------------------------------------------ names (spec 11)
sub sanitize {
    my ($raw) = @_;
    my $s = to_chars($raw);
    $s =~ s/[\/\x00-\x1f\x7f]/_/g;
    $s =~ s/^\s+//;
    $s =~ s/\s+$//;
    return $s eq '' ? '_' : $s;
}
sub sname { my ($fam, $target, $field) = @_; return "$fam/" . sanitize($target) . "/$field"; }

# ------------------------------------------------------------------ running commands
sub slurp {
    my ($path) = @_;
    open(my $fh, '<:raw', $path) or return undef;
    local $/;
    my $d = <$fh>;
    close $fh;
    return defined $d ? $d : '';
}

# Fork a command. Standard input is /dev/null (a child must never read the rest of this script)
# unless the caller asks for a pipe to it (`$want_stdin`, only for the I/O registry reader);
# standard error is discarded. Returns ($pid, $read_handle, $write_handle_or_undef).
sub spawn_ex {
    my ($want_stdin, @argv) = @_;
    my ($r, $w, $ir, $iw);
    pipe($r, $w) or return;
    if ($want_stdin && !pipe($ir, $iw)) { close $r; close $w; return; }
    my $pid = fork();
    if (!defined $pid) { close $_ for grep { defined } ($r, $w, $ir, $iw); return; }
    if ($pid == 0) {
        close $r;
        close $iw if $iw;
        my $null = POSIX::open('/dev/null', POSIX::O_RDWR());
        POSIX::dup2($null, 0) if defined $null && !$ir;
        POSIX::dup2(fileno($ir), 0) if $ir;
        POSIX::dup2($null, 2) if defined $null;
        POSIX::dup2(fileno($w), 1);
        { no warnings 'exec'; exec { $argv[0] } @argv; }
        POSIX::_exit(127);
    }
    close $w;
    close $ir if $ir;
    return ($pid, $r, $iw);
}

sub spawn { return (spawn_ex(0, @_))[0, 1]; }

my %CALLS;

# Returns the command's output, or undef when it could not be run, timed out, or failed
# without printing anything. A non-zero exit WITH output still returns the output; each
# parser checks that the fields it needs are present.
sub run_cmd {
    my ($label, @argv) = @_;
    my $n = ++$CALLS{$label};
    return fixture_cmd($label, $n) if $FAKE;
    my ($pid, $fh) = spawn(@argv);
    return undef unless defined $pid;
    $RUNNING_PID = $pid;
    my $out = '';
    my $deadline = mono() + $CMD_TIMEOUT_S;
    my $timed_out = 0;
    while (1) {
        my $left = $deadline - mono();
        if ($left <= 0) { $timed_out = 1; last; }
        my $rin = '';
        vec($rin, fileno($fh), 1) = 1;
        my $ready = select(my $rout = $rin, undef, undef, $left);
        next if $ready < 0;
        next if $ready == 0;
        my $got = sysread($fh, my $buf, 65536);
        next unless defined $got;
        last if $got == 0;
        $out .= $buf;
    }
    close $fh;
    kill 'KILL', $pid if $timed_out;
    waitpid($pid, 0);
    my $status = $?;
    $RUNNING_PID = undef;
    return undef if $timed_out;
    return undef if $status != 0 && $out eq '';
    return $out;
}

# Fixture mode: the n-th call of a label reads <label>.<n>.out, else <label>.out.
# A matching .fail file means "the command failed".
sub fixture_cmd {
    my ($label, $n) = @_;
    for my $base ("$label.$n", $label) {
        return undef if -e "$FIXDIR/$base.fail";
        return slurp("$FIXDIR/$base.out") if -e "$FIXDIR/$base.out";
    }
    return undef;
}

# ------------------------------------------------------------------ streaming children
# A streaming child (iostat, helper) writes lines into a pipe. We collect complete lines.
sub stream_open { return stream_open_ex(0, @_); }

sub stream_open_ex {
    my ($want_stdin, @argv) = @_;
    my ($pid, $fh, $wfh) = spawn_ex($want_stdin, @argv);
    my $s = { pid => $pid, fh => $fh, wfh => $wfh, buf => '', lines => [], eof => 0 };
    if (!defined $pid) { $s->{eof} = 1; return $s; }
    push @SPAWNED, $s;
    return $s;
}

# Read whatever is available now into the line queue. Never blocks (call after select).
sub stream_pump {
    my ($s) = @_;
    return if $s->{eof};
    my $got = sysread($s->{fh}, my $buf, 65536);
    if (!defined $got) { return; }
    if ($got == 0) { stream_close($s); return; }
    $s->{buf} .= $buf;
    while ($s->{buf} =~ s/^([^\n]*)\n//) { push @{ $s->{lines} }, $1; }
}

sub stream_close {
    my ($s) = @_;
    $s->{eof} = 1;
    close $s->{fh} if $s->{fh};
    close $s->{wfh} if $s->{wfh};
    $s->{wfh} = undef;
    if ($s->{pid}) {
        kill 'TERM', $s->{pid};
        waitpid($s->{pid}, 0);
        $s->{pid} = undef;
    }
    @SPAWNED = grep { $_ != $s } @SPAWNED;
}

# Wait up to $timeout seconds for data on any open stream, then pump the ones that are ready.
sub streams_wait {
    my ($timeout, @streams) = @_;
    my @open = grep { !$_->{eof} } @streams;
    if (!@open) { Time::HiRes::sleep($timeout) if $timeout > 0; return; }
    my $rin = '';
    vec($rin, fileno($_->{fh}), 1) = 1 for @open;
    my $ready = select(my $rout = $rin, undef, undef, $timeout < 0 ? 0 : $timeout);
    return if $ready <= 0;
    for my $s (@open) { stream_pump($s) if vec($rout, fileno($s->{fh}), 1); }
}

# ------------------------------------------------------------------ system facts (spec 6.3)
my %SPEC;          # the spec card, refreshed hourly
my $GPU_INFO;      # accelerators seen at start (names do not change while we run)
my $MEMSIZE;       # bytes, undef when unknown

sub keyvals {      # "key: value" lines -> hash
    my ($out) = @_;
    my %h;
    return \%h unless defined $out;
    for my $l (split /\n/, $out) { $h{$1} = $2 if $l =~ /^([\w.]+):\s*(.*?)\s*$/; }
    return \%h;
}

sub read_spec {
    my %s = (model => undef, chip => undef, cores => undef, ramTotal => undef, gpus => undef,
             osName => undef, osVersion => undef, hostname => undef);
    my $hw = keyvals(run_cmd('sysctl_hw', $BIN{sysctl}, 'hw.model', 'machdep.cpu.brand_string', 'hw.ncpu', 'hw.memsize'));
    $s{model}    = $hw->{'hw.model'};
    $s{chip}     = $hw->{'machdep.cpu.brand_string'};
    $s{cores}    = $hw->{'hw.ncpu'} =~ /^\d+$/ ? $hw->{'hw.ncpu'} + 0 : undef if defined $hw->{'hw.ncpu'};
    if (defined $hw->{'hw.memsize'} && $hw->{'hw.memsize'} =~ /^\d+$/) {
        $s{ramTotal} = $hw->{'hw.memsize'} + 0;
        $MEMSIZE = $s{ramTotal};
    }
    # Friendly model name ("MacBook Pro (Mac17,11)") from the language-independent JSON form.
    my $sp = run_cmd('sysprof', $BIN{system_profiler}, 'SPHardwareDataType', '-json');
    if (defined $sp) {
        my $j = eval { JSON::PP->new->utf8->decode($sp) };
        my $row = $j && ref($j->{SPHardwareDataType}) eq 'ARRAY' ? $j->{SPHardwareDataType}[0] : undef;
        if ($row && defined $row->{machine_name} && $row->{machine_name} ne '') {
            my $id = defined $row->{machine_model} && $row->{machine_model} ne '' ? $row->{machine_model} : $s{model};
            $s{model} = defined $id ? "$row->{machine_name} ($id)" : $row->{machine_name};
        }
    }
    my $sw = keyvals(run_cmd('sw_vers', $BIN{sw_vers}));
    $s{osName}    = $sw->{ProductName};
    $s{osVersion} = $sw->{ProductVersion};
    my $host = run_cmd('hostname', $BIN{hostname});
    if (defined $host) { $host =~ s/\s+$//; $s{hostname} = $host if $host ne ''; }
    $s{gpus} = $GPU_INFO ? [ map { { name => $_->{model}, memory => undef } } @$GPU_INFO ] : undef;
    for my $k (keys %s) { $s{$k} = undef if defined $s{$k} && !ref($s{$k}) && $s{$k} eq ''; }
    %SPEC = %s;
}

sub spec_json {
    my $gpus = 'null';
    if (ref $SPEC{gpus}) {
        $gpus = jarr(map { '{"name":' . jstr($_->{name}) . ',"memory":null}' } @{ $SPEC{gpus} });
    }
    return '{"model":' . jstr($SPEC{model}) . ',"chip":' . jstr($SPEC{chip})
        . ',"cores":' . jnum($SPEC{cores}) . ',"ramTotal":' . jnum($SPEC{ramTotal})
        . ',"gpus":' . $gpus . ',"osName":' . jstr($SPEC{osName}) . ',"osVersion":' . jstr($SPEC{osVersion})
        . ',"hostname":' . jstr($SPEC{hostname}) . '}';
}

# ------------------------------------------------------------------ ioreg
# `-y` (skip DriverKit classes) halves the cost of a query; very old systems may not know it.
my $IOREG_Y = 1;
sub ioreg_run {
    my ($label, $class) = @_;
    my @base = ($BIN{ioreg}, '-r', '-d', '0', '-w', '0');
    my $out = run_cmd($label, @base, ($IOREG_Y ? ('-y') : ()), '-c', $class);
    if (!defined $out && $IOREG_Y && !$FAKE) {
        $IOREG_Y = 0;
        $out = run_cmd($label, @base, '-c', $class);
    }
    return $out;
}

sub ioreg_blocks {   # split a `ioreg -r` dump into one text block per top-level object
    my ($out) = @_;
    return () unless defined $out;
    return grep { /\S/ } split /^(?=\+-o )/m, $out;
}

# Apple GPUs: utilisation and memory in use come from the accelerator entry (no admin rights).
sub parse_gpu {
    my ($out) = @_;
    return undef unless defined $out;
    my @g;
    for my $b (ioreg_blocks($out)) {
        my %r = (usage => undef, mem => undef, model => undef);
        $r{usage} = $1 + 0 if $b =~ /"Device Utilization %"=(\d+)/;
        $r{mem}   = $1 + 0 if $b =~ /"In use system memory"=(\d+)/;
        $r{model} = $1 if $b =~ /"model" = "([^"]*)"/;
        $r{model} = $1 if !defined $r{model} && $b =~ /^\+-o (\S+)/;
        push @g, \%r;
    }
    return \@g;
}

sub parse_blk {      # registry id -> [read bytes, written bytes]
    my ($out) = @_;
    return undef unless defined $out;
    my %d;
    for my $b (ioreg_blocks($out)) {
        my ($id) = $b =~ /^\+-o .*?\bid (0x[0-9a-f]+)/;
        next unless defined $id;
        next unless $b =~ /"Bytes \(Read\)"=(\d+)/;
        my $rd = $1;
        next unless $b =~ /"Bytes \(Write\)"=(\d+)/;
        $d{$id} = [ $rd + 0, $1 + 0 ];
    }
    return \%d;
}

# ------------------------------------------------------------------ I/O registry reader
# GPU load and the disk byte counters live in the I/O registry. One `ioreg` call costs 10 to 15 ms
# of CPU and two are needed every round, which was most of this script's cost. So one long-lived
# `osascript -l JavaScript` process (ships with macOS, reads only) asks the registry through IOKit:
# perl writes a sequence number to its standard input, it answers with one JSON line holding both
# readings. The same process also makes the calls `vm_stat` and `sysctl` make for the memory values
# (host_statistics64, sysctlbyname) and hands back their raw bytes (base64), which saves two more
# process starts per round. A reading is taken per request, nothing is cached. If the reader cannot
# start, stops answering or dies, `ioreg`, `vm_stat` and `sysctl` are used as before (and for any part
# a reply leaves out).
my $IOK;           # reader state, undef when ioreg is used
my $IOK_JS = q{
ObjC.import("IOKit");
ObjC.import("Foundation");
var NL = String.fromCharCode(10);
var K_GPU = $.NSString.stringWithString("PerformanceStatistics");
var K_BLK = $.NSString.stringWithString("Statistics");
var K_MODEL = $.NSString.stringWithString("model");
var K_CLASS = $.NSString.stringWithString("IOClass");
var MODEL = {};
ObjC.bindFunction("sysctlbyname", ["int", ["char *", "void *", "void *", "void *", "unsigned long"]]);
ObjC.bindFunction("host_statistics64", ["int", ["unsigned int", "int", "void *", "void *"]]);
ObjC.bindFunction("mach_host_self", ["unsigned int", []]);
var LEN_32 = "IAAAAAAAAAA=";
var LEN_4 = "BAAAAAAAAAA=";
var COUNT_38 = "JgAAAA==";
function prop(entry, key) {
  var v = $.IORegistryEntryCreateCFProperty(entry, key, $.kCFAllocatorDefault, 0);
  if (v === null || v === undefined) return null;
  var o = ObjC.deepUnwrap(v);
  $.CFRelease(v);
  return o;
}
function each(cls, fn) {
  var it = Ref();
  if ($.IOServiceGetMatchingServices(0, $.IOServiceMatching(cls), it) !== 0) return false;
  var iter = it[0];
  var e;
  while ((e = $.IOIteratorNext(iter)) !== 0) {
    try { fn(e); } finally { $.IOObjectRelease(e); }
  }
  $.IOObjectRelease(iter);
  return true;
}
function cell(b64) { return $.NSData.alloc.initWithBase64EncodedStringOptions(b64, 0).mutableCopy; }
function b64(d) { return ObjC.unwrap(d.base64EncodedStringWithOptions(0)); }
function sysctlRaw(name, size, lenCell) {
  var buf = $.NSMutableData.dataWithLength(size);
  var len = cell(lenCell);
  return $.sysctlbyname(name, buf.mutableBytes, len.mutableBytes, null, 0) === 0 ? b64(buf) : null;
}
function vmRaw() {
  var buf = $.NSMutableData.dataWithLength(152);
  var count = cell(COUNT_38);
  return $.host_statistics64($.mach_host_self(), 4, buf.mutableBytes, count.mutableBytes) === 0 ? b64(buf) : null;
}
function num(x) { return typeof x === "number" ? x : null; }
function reading(seq) {
  var gpu = [];
  var blk = {};
  var gok = each("IOAccelerator", function (e) {
    var id = Ref();
    $.IORegistryEntryGetRegistryEntryID(e, id);
    var key = String(id[0]);
    if (!(key in MODEL)) {
      var m = prop(e, K_MODEL);
      MODEL[key] = typeof m === "string" ? m : prop(e, K_CLASS);
    }
    var ps = prop(e, K_GPU);
    var ok = ps !== null && typeof ps === "object";
    gpu.push({ model: MODEL[key], usage: ok ? num(ps["Device Utilization %"]) : null, mem: ok ? num(ps["In use system memory"]) : null });
  });
  var bok = each("IOBlockStorageDriver", function (e) {
    var id = Ref();
    $.IORegistryEntryGetRegistryEntryID(e, id);
    var st = prop(e, K_BLK);
    if (st === null || typeof st !== "object") return;
    var rd = num(st["Bytes (Read)"]);
    var wr = num(st["Bytes (Write)"]);
    if (rd !== null && wr !== null) blk[String(id[0])] = [rd, wr];
  });
  return JSON.stringify({
    seq: seq, gpu: gok ? gpu : null, blk: bok ? blk : null,
    vm: vmRaw(), pg: Number($.NSPageSize()),
    sw: sysctlRaw("vm.swapusage", 32, LEN_32), lv: sysctlRaw("kern.memorystatus_level", 4, LEN_4)
  });
}
var fin = $.NSFileHandle.fileHandleWithStandardInput;
var fout = $.NSFileHandle.fileHandleWithStandardOutput;
var pending = "";
for (;;) {
  var d = fin.availableData;
  if (Number(d.length) === 0) break;
  pending += ObjC.unwrap($.NSString.alloc.initWithDataEncoding(d, $.NSUTF8StringEncoding));
  var parts = pending.split(NL);
  pending = parts.pop();
  for (var i = 0; i < parts.length; i++) {
    var seq = parseInt(parts[i], 10);
    if (seq === seq) fout.writeData($(reading(seq) + NL).dataUsingEncoding($.NSUTF8StringEncoding));
  }
}
};

sub iokit_start {
    return if $NO_IOKIT;
    my @argv;
    if (defined $IOK_CMD && $IOK_CMD ne '') {
        @argv = ($IOK_CMD);
    } elsif ($FAKE) {
        $IOK = { fake => 1 } if -e "$FIXDIR/iokit.1.out";   # recorded replies stand in for the reader
        return;
    } else {
        @argv = ($BIN{osascript}, '-l', 'JavaScript', '-e', $IOK_JS);
    }
    return unless -x $argv[0];
    my $s = stream_open_ex(1, @argv);
    return if $s->{eof};
    $IOK = { s => $s, seq => 0 };
}

sub iokit_stop {
    stream_close($IOK->{s}) if $IOK && $IOK->{s};
    $IOK = undef;
}

sub raw_bytes {      # base64 text -> bytes, undef unless it is exactly (or at least) $want bytes
    my ($text, $want, $at_least) = @_;
    return undef unless defined $text && !ref($text) && $text =~ m{^[A-Za-z0-9+/]+={0,2}$};
    require MIME::Base64;
    my $raw = MIME::Base64::decode_base64($text);
    return undef unless $at_least ? length($raw) >= $want : length($raw) == $want;
    return $raw;
}

# One reply line -> { seq, gpu => [ {model, usage, mem} ] | undef, blk => { 0x<id> => [read, written] } | undef,
#                     vm => { size, pages } as parse_vm_stat | undef, swap => bytes | undef, level => number | undef }
sub iokit_parse {
    my ($line) = @_;
    return undef unless defined $line;
    my $o = eval { JSON::PP->new->utf8->decode($line) };
    return undef unless ref($o) eq 'HASH';
    my %r = (seq => $o->{seq}, gpu => undef, blk => undef, vm => undef, swap => undef, level => undef);
    # struct vm_statistics64: 4 x u32, 9 x u64, 2 x u32, 4 x u64, 4 x u32, 1 x u64 (152 bytes, host_statistics64)
    if (defined(my $raw = raw_bytes($o->{vm}, 152)) && is_num($o->{pg}) && $o->{pg} > 0) {
        my @f = unpack('L<4 Q<9 L<2 Q<4 L<4 Q<', $raw);
        $r{vm} = { size => $o->{pg} + 0, pages => {
            'Anonymous pages' => $f[22], 'Pages purgeable' => $f[13],
            'Pages wired down' => $f[3], 'Pages occupied by compressor' => $f[19],
        } };
    }
    # struct xsw_usage: total, available, used (u64 each, bytes), page size, encrypted flag.
    # `sysctl vm.swapusage` prints the used size in MiB with two decimals; the same rounding is kept.
    if (defined(my $raw = raw_bytes($o->{sw}, 32))) {
        my $used = (unpack('Q<3', $raw))[2];
        $r{swap} = int(sprintf('%.2f', $used / 1048576) * 1048576 + 0.5);
    }
    if (defined(my $raw = raw_bytes($o->{lv}, 4))) { $r{level} = unpack('l<', $raw); }
    if (ref($o->{gpu}) eq 'ARRAY') {
        my @g;
        for my $e (@{ $o->{gpu} }) {
            return undef unless ref($e) eq 'HASH';
            push @g, {
                model => (defined $e->{model} && !ref($e->{model}) ? "$e->{model}" : undef),
                usage => is_num($e->{usage}) ? $e->{usage} + 0 : undef,
                mem   => is_num($e->{mem}) ? $e->{mem} + 0 : undef,
            };
        }
        $r{gpu} = \@g;
    }
    if (ref($o->{blk}) eq 'HASH') {
        my %d;
        for my $id (keys %{ $o->{blk} }) {
            my $v = $o->{blk}{$id};
            next unless $id =~ /^\d+$/ && ref($v) eq 'ARRAY' && @$v == 2 && is_num($v->[0]) && is_num($v->[1]);
            $d{ sprintf('0x%x', $id) } = [ $v->[0] + 0, $v->[1] + 0 ];   # same key form as `ioreg` prints
        }
        $r{blk} = \%d;
    }
    return \%r;
}

# Ask the reader for a fresh reading. undef: no valid reply for this request in time.
sub iokit_read {
    my ($timeout) = @_;
    my $k = $IOK or return undef;
    return iokit_parse(fixture_cmd('iokit', ++$CALLS{iokit})) if $k->{fake};
    my $s = $k->{s};
    return undef if $s->{eof};
    my $seq = ++$k->{seq};
    {
        local $SIG{PIPE} = 'IGNORE';    # a dead reader must not end this script
        my $w = syswrite($s->{wfh}, "$seq\n");
        return undef unless defined $w && $w == length("$seq\n");
    }
    my $deadline = mono() + $timeout;
    while (1) {
        while (defined(my $l = shift @{ $s->{lines} })) {
            my $r = iokit_parse($l);
            return $r if $r && defined $r->{seq} && $r->{seq} == $seq;   # older replies are dropped
        }
        return undef if $s->{eof};
        my $left = $deadline - mono();
        return undef if $left <= 0;
        streams_wait($left, $s);
    }
}

# GPU and disk counters (and, in a round, the memory readings) for this moment: from the reader, else
# (or for a part it left out) from ioreg. `$want` is 'gpu', 'blk' or 'both': the parts of the registry
# the caller needs (the reader always answers with everything; vm and swap parts are completed by the round).
sub accel_disk {
    my ($want, $timeout) = @_;
    my %r = (gpu => undef, blk => undef, vm => undef, swap => undef, level => undef);
    if ($IOK) {
        my $k = iokit_read(defined $timeout ? $timeout : $CMD_TIMEOUT_S);
        if ($k) { %r = %$k; }
        else    { iokit_stop(); }          # silent, hung or dead: ioreg from now on
    }
    $r{gpu} = parse_gpu(ioreg_run('ioreg_gpu', 'IOAccelerator')) if !defined $r{gpu} && $want ne 'blk';
    $r{blk} = parse_blk(ioreg_run('ioreg_blk', 'IOBlockStorageDriver')) if !defined $r{blk} && $want ne 'gpu';
    return \%r;
}

# ------------------------------------------------------------------ discovery (once, at start)
my @GPU_IDX;        # accelerator indexes this Mac has
my @NET_IF;         # names the network values are reported under: up, not loopback; the Tailscale utun as `Tailscale`
my %NET_SRC;        # reported name -> interface the counters are read from (only for names that differ from the interface)
my $NET_RAW;        # the netstat output of the latest read, reused by the slow cycle (no command of its own)
my @VOLUMES;        # [mount point, series name]
my $HAS_BATTERY = 0;
my $HELPER;         # streaming helper state, undef when unavailable
my @HELPER_SERIES;

sub parse_netstat {
    my ($out) = @_;
    return undef unless defined $out;
    my %c;
    for my $l (split /\n/, $out) {
        next unless $l =~ /<Link#\d+>/;
        my @f = split ' ', $l;
        next if @f < 8;
        next if $f[0] =~ /\*$/;      # a trailing * marks an interface that is down
        next unless $f[-5] =~ /^\d+$/ && $f[-2] =~ /^\d+$/;
        $c{ $f[0] } = [ $f[-5] + 0, $f[-2] + 0 ];
    }
    return \%c;
}

my %NET_PREV;
my $NET_PREV_T;
my %BLK_PREV;
my $BLK_PREV_T;

# The utun interface that carries the Tailscale address: an IPv4 address inside 100.64.0.0/10 on a
# utun row of `netstat -inb` (columns: name, mtu, network, address, ...). Read from output that was
# fetched anyway, so it costs no command. Interfaces that are down are listed as `utun4*` and never match.
sub tailscale_if {
    my ($out) = @_;
    return undef unless defined $out;
    while ($out =~ /^(utun\d+)[ \t]+\d+[ \t]+\S+[ \t]+100\.(\d+)\.\d+\.\d+[ \t]/mg) {
        return $1 if $2 >= 64 && $2 <= 127;
    }
    return undef;
}

sub discover_network {
    $NET_RAW = run_cmd('netstat', $BIN{netstat}, '-inb');
    my $cur = parse_netstat($NET_RAW);
    my $up = run_cmd('ifconfig', $BIN{ifconfig}, '-lu');
    my @names;
    if (defined $up) { @names = split ' ', $up; }
    elsif ($cur) { @names = sort keys %$cur; }
    my %seen;
    for my $n (@names) {
        next if $n =~ /^lo\d*$/;
        next if $seen{$n}++;
        next if $cur && !$cur->{$n};   # no byte counters: cannot be measured
        push @NET_IF, $n;
    }
    # The Tailscale utun is reported under the stable name `Tailscale` (its number changes whenever the
    # tunnel is restarted); the other utun keep their names. The name list is fixed here, so a Tailscale
    # that starts later shows up at the next connection; `NET_SRC` only follows the interface's number.
    my $ts = tailscale_if($NET_RAW);
    if (defined $ts && grep { $_ eq $ts } @NET_IF) {
        @NET_IF = map { $_ eq $ts ? 'Tailscale' : $_ } @NET_IF;
        $NET_SRC{Tailscale} = $ts;
    }
    if ($cur) { %NET_PREV = %$cur; $NET_PREV_T = now(); }
}

sub discover_gpu {
    # the reader's first answer includes its start-up time
    my $g = accel_disk('gpu', $HELLO_WAIT_MS / 1000 > $CMD_TIMEOUT_S ? $HELLO_WAIT_MS / 1000 : $CMD_TIMEOUT_S)->{gpu};
    $GPU_INFO = $g;
    my $count = $g ? scalar(@$g) : 1;   # Apple silicon always has one GPU; keep it when ioreg fails
    @GPU_IDX = (0 .. $count - 1);
}

sub discover_battery {
    my $out = ioreg_run('ioreg_batt', 'AppleSmartBattery');
    $HAS_BATTERY = (defined $out && $out =~ /"BatteryInstalled" = Yes/) ? 1 : 0;
}

# User-visible internal volumes only: the data volume of the boot disk (once, under the name
# Finder shows) plus other internal volumes mounted under /Volumes.
sub discover_volumes {
    my $mount = run_cmd('mount', $BIN{mount});
    my $dutil = run_cmd('diskutil', $BIN{diskutil}, 'list', 'internal');
    my $df    = run_cmd('df', $BIN{df}, '-kPl');
    return unless defined $df;
    my %internal;
    if (defined $dutil) { $internal{$1} = 1 while $dutil =~ m{^/dev/(disk\d+)\b}mg; }
    my %opts;
    if (defined $mount) {
        for my $l (split /\n/, $mount) { $opts{$2} = $3 if $l =~ m{^(\S+) on (.+) \(([^)]*)\)\s*$}; }
    }
    my $boot_name = boot_volume_name();
    my %used_name;
    for my $row (@{ parse_df($df) }) {
        my ($dev, $mp) = @$row[0, 5];
        my $name;
        if ($mp eq '/System/Volumes/Data') {
            $name = $boot_name;
        } elsif ($mp =~ m{^/Volumes/(.+)$} && ($opts{$mp} // '') !~ /\bnobrowse\b/) {
            $name = $1;
            next unless $dev =~ m{^/dev/(disk\d+)} && $internal{$1};   # external drives and disk images are not "internal fixed"
        } else {
            next;
        }
        $name = sanitize($name);
        my $unique = $name;
        my $i = 2;
        $unique = "$name ($i)", $i++ while $used_name{$unique};
        $used_name{$unique} = 1;
        push @VOLUMES, [ $mp, $unique ];
    }
    # Without internal-disk information, only the data volume is reported.
    @VOLUMES = grep { $_->[0] eq '/System/Volumes/Data' } @VOLUMES if !defined $dutil;
}

# The boot volume is the entry of /Volumes that points to "/".
sub boot_volume_name {
    my @entries;
    if ($FAKE) {
        my $t = fixture_cmd('volumes', 1);
        @entries = map { [ split /\t/, $_, 2 ] } grep { /\t/ } split /\n/, $t if defined $t;
    } elsif (opendir(my $dh, '/Volumes')) {
        for my $e (readdir $dh) {
            next if $e eq '.' || $e eq '..';
            my $to = readlink("/Volumes/$e");
            push @entries, [ $e, $to ] if defined $to;
        }
        closedir $dh;
    }
    for my $e (sort { $a->[0] cmp $b->[0] } @entries) { return $e->[0] if defined $e->[1] && $e->[1] eq '/'; }
    return 'Data';
}

sub parse_df {      # df -kP -> [[device, 1k-blocks, used, available, capacity, mount point], ...]
    my ($out) = @_;
    my @rows;
    return \@rows unless defined $out;
    for my $l (split /\n/, $out) {
        next unless $l =~ m{^(.+?)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+(/.*)$};
        push @rows, [ $1, $2 + 0, $3 + 0, $4 + 0, $5 + 0, $6 ];
    }
    return \@rows;
}

# ------------------------------------------------------------------ the optional helper
sub helper_name_ok {
    my ($n) = @_;
    return 0 unless defined $n && !ref($n);
    return 1 if $n =~ m{^cpu/core\d+/usage$};
    return 0 unless $n =~ m{^(fan|temp|power|ssd)/[^/\x00-\x1f\x7f]+/(\w+)$};
    my ($fam, $field) = ($1, $2);
    my %ok = (fan => { rpm => 1 }, temp => { celsius => 1 }, power => { watts => 1 }, ssd => { health => 1, wear => 1 });
    return $ok{$fam}{$field} ? 1 : 0;
}

sub is_num { my ($x) = @_; return defined $x && !ref($x) && "$x" =~ /^-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?$/ ? 1 : 0; }

# Mirrors parseHelperLine in hub/contract.js: a line with any bad name or value is dropped whole.
sub helper_parse {
    my ($line) = @_;
    my $o = eval { JSON::PP->new->utf8->decode($line) };
    return undef unless ref($o) eq 'HASH';
    if (defined $o->{t} && $o->{t} eq 'h-hello') {
        return undef unless ref($o->{series}) eq 'ARRAY';
        for my $n (@{ $o->{series} }) { return undef unless helper_name_ok($n); }
        my %seen;
        return { t => 'h-hello', series => [ grep { !$seen{$_}++ } @{ $o->{series} } ] };
    }
    if (defined $o->{t} && $o->{t} eq 'h') {
        return undef unless ref($o->{v}) eq 'HASH';
        for my $k (keys %{ $o->{v} }) { return undef unless helper_name_ok($k) && is_num($o->{v}{$k}); }
        my $f = defined $o->{f} ? $o->{f} : [];
        return undef unless ref($f) eq 'ARRAY';
        for my $n (@$f) { return undef unless helper_name_ok($n); }
        my %v = map { $_ => $o->{v}{$_} + 0 } keys %{ $o->{v} };
        return { t => 'h', v => \%v, f => [@$f] };
    }
    return undef;
}

sub helper_path {
    return $ENV{FLEET_MAC_HELPER} if $FAKE || defined $ENV{FLEET_MAC_HELPER};
    return defined $ENV{HOME} ? "$ENV{HOME}/.fleet-dash/fleet-helper" : undef;
}

# Start the helper when it exists and is executable; wait a little for its hello.
sub helper_start {
    my $path = helper_path();
    return unless defined $path && $path ne '' && -f $path && -x $path;
    my $s = stream_open($path, '--stream', jnum($FAST_S));
    return if $s->{eof};
    $HELPER = { s => $s, series => undef, rec => undef, rec_t => 0 };
}

sub helper_consume {    # parse queued helper lines
    return unless $HELPER;
    my $s = $HELPER->{s};
    while (defined(my $line = shift @{ $s->{lines} })) {
        my $m = helper_parse($line);
        if (!$m) { dbg("helper line dropped: $line"); next; }
        if ($m->{t} eq 'h-hello') { $HELPER->{series} //= $m->{series}; next; }
        next unless $HELPER->{series};
        $HELPER->{rec} = $m;
        $HELPER->{rec_t} = mono();
    }
}

sub helper_wait_hello {
    return unless $HELPER;
    my $deadline = mono() + $HELLO_WAIT_MS / 1000;
    helper_consume();
    while (!$HELPER->{series} && !$HELPER->{s}{eof} && mono() < $deadline) {
        streams_wait($deadline - mono(), $HELPER->{s});
        helper_consume();
    }
    if (!$HELPER->{series}) {
        dbg('helper gave no hello; running without it');
        stream_close($HELPER->{s});
        $HELPER = undef;
        return;
    }
    @HELPER_SERIES = @{ $HELPER->{series} };
}

# ------------------------------------------------------------------ cpu stream (iostat)
my $CPU;                 # iostat stream (real mode)
my @CPU_FIX;             # data lines of iostat.stream (fixture mode)
my $CPU_SKIPPED = 0;     # the first iostat record averages since boot and is dropped

sub cpu_parse {
    my ($l) = @_;
    return undef unless $l =~ /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+(?:\.\d+)?)\s+\d+(?:\.\d+)?\s+\d+(?:\.\d+)?\s*$/;
    return { usage => $1 + $2, load1 => $4 + 0 };
}

sub cpu_start {
    if ($FAKE) {
        my $t = slurp("$FIXDIR/iostat.stream");
        @CPU_FIX = grep { defined cpu_parse($_) } split /\n/, (defined $t ? $t : '');
        return;
    }
    $CPU = stream_open($BIN{iostat}, '-n', '0', '-C', '-w', jnum($FAST_S < 1 ? 1 : $FAST_S));
}

# The newest fresh record, or undef. Older unread records are dropped.
sub cpu_next {
    my $rec;
    if ($FAKE) {
        my $l = shift @CPU_FIX;
        $rec = cpu_parse($l) if defined $l;
        return undef unless $rec;
        if (!$CPU_SKIPPED) { $CPU_SKIPPED = 1; return undef; }
        return $rec;
    }
    while (defined(my $l = shift @{ $CPU->{lines} })) {
        my $r = cpu_parse($l);
        next unless $r;
        if (!$CPU_SKIPPED) { $CPU_SKIPPED = 1; next; }
        $rec = $r;
    }
    return $rec;
}

# ------------------------------------------------------------------ a round of measurements
my $ROUND = 0;
my %NEXT;      # due times (value clock) of the slower groups

# Is the group `$name` due in this round? A group without a start time is due in its first
# round when `$first` is true, and `$interval_ms` later otherwise.
sub due {
    my ($name, $interval_ms, $first) = @_;
    my $t = now();
    if (!defined $NEXT{$name}) {
        $NEXT{$name} = $t + $interval_ms / 1000;
        return $first ? 1 : 0;
    }
    return 0 if $t + 0.1 * $FAST_S < $NEXT{$name};
    $NEXT{$name} += $interval_ms / 1000 while $NEXT{$name} <= $t + 0.1 * $FAST_S;
    return 1;
}

sub parse_vm_stat {
    my ($out) = @_;
    return undef unless defined $out;
    my %p;
    my $size;
    $size = $1 + 0 if $out =~ /page size of (\d+) bytes/;
    for my $l (split /\n/, $out) { $p{$1} = $2 + 0 if $l =~ /^"?([^":]+?)"?:\s+(\d+)\.?\s*$/; }
    return { size => $size, pages => \%p };
}

sub ram_used {
    my ($vm) = @_;
    return undef unless $vm && $vm->{size};
    my $p = $vm->{pages};
    for my $k ('Anonymous pages', 'Pages purgeable', 'Pages wired down', 'Pages occupied by compressor') {
        return undef unless defined $p->{$k};
    }
    # Activity Monitor "Memory Used": app memory + wired + compressed.
    my $app = $p->{'Anonymous pages'} - $p->{'Pages purgeable'};
    $app = 0 if $app < 0;
    return ($app + $p->{'Pages wired down'} + $p->{'Pages occupied by compressor'}) * $vm->{size};
}

sub parse_sysctl_mem {
    my ($out) = @_;
    my %r = (swap => undef, level => undef);
    return \%r unless defined $out;
    if ($out =~ /vm\.swapusage:.*?\bused = ([\d.]+)([KMGT])/) {
        my %mult = (K => 1024, M => 1024**2, G => 1024**3, T => 1024**4);
        $r{swap} = int($1 * $mult{$2} + 0.5);
    }
    $r{level} = $1 + 0 if $out =~ /kern\.memorystatus_level:\s*(\d+)/;
    return \%r;
}

# Collected for the s line of one round.
my (@V, @F, %V_SEEN);
sub add_v { my ($n, $x) = @_; return if $V_SEEN{$n}++; push @V, [ $n, $x ]; }
sub add_f { my ($n) = @_; return if $V_SEEN{$n}++; push @F, $n; }
sub fail_all { add_f($_) for @_; }

sub round {
    my ($cpu) = @_;
    $ROUND++;
    $FAKE_T += $FAST_S if $FAKE;
    my $t = now();
    @V = (); @F = (); %V_SEEN = ();

    # cpu: from the iostat stream
    if ($cpu) {
        add_v('cpu/total/usage', $cpu->{usage});
        add_v('cpu/total/load1', $cpu->{load1});
    } else {
        fail_all('cpu/total/usage', 'cpu/total/load1');
    }

    # one reading from the reader (or ioreg): GPU, disk counters and, when it has them, the memory figures
    my $acc = accel_disk('both');

    # ram: the reader's figures, else the commands
    my $vm = $acc->{vm} // parse_vm_stat(run_cmd('vm_stat', $BIN{vm_stat}));
    my $used = ram_used($vm);
    defined $used ? add_v('ram/main/used', $used) : add_f('ram/main/used');
    defined $MEMSIZE ? add_v('ram/main/total', $MEMSIZE) : add_f('ram/main/total');
    my $sm = { swap => $acc->{swap}, level => $acc->{level} };
    if (!defined $sm->{swap} || !defined $sm->{level}) {
        my $cmd = parse_sysctl_mem(run_cmd('sysctl_mem', $BIN{sysctl}, 'vm.swapusage', 'kern.memorystatus_level'));
        $sm->{$_} //= $cmd->{$_} for qw(swap level);
    }
    defined $sm->{swap} ? add_v('ram/main/swapUsed', $sm->{swap}) : add_f('ram/main/swapUsed');
    if (defined $sm->{level}) {
        my $pr = 100 - $sm->{level};
        $pr = 0 if $pr < 0;
        $pr = 100 if $pr > 100;
        add_v('ram/main/pressure', $pr);
    } else {
        add_f('ram/main/pressure');
    }

    # gpu usage and graphics memory in use; the same reading carries the disk counters used below
    my $gpu = $acc->{gpu};
    for my $i (@GPU_IDX) {
        my $g = $gpu ? $gpu->[$i] : undef;
        defined $g && defined $g->{usage} ? add_v("gpu/$i/usage", $g->{usage}) : add_f("gpu/$i/usage");
        defined $g && defined $g->{mem} ? add_v("vram/$i/used", $g->{mem}) : add_f("vram/$i/used");
    }

    # network rates
    if (@NET_IF) {
        $NET_RAW = run_cmd('netstat', $BIN{netstat}, '-inb');
        my $cur = parse_netstat($NET_RAW);
        my $dt = defined $NET_PREV_T ? $t - $NET_PREV_T : 0;
        for my $if (@NET_IF) {
            my @n = (sname('net', $if, 'rxRate'), sname('net', $if, 'txRate'));
            my $src = exists $NET_SRC{$if} ? $NET_SRC{$if} : $if;
            # The tunnel moved to another utun and the old one is gone from this netstat output: take the new
            # number from the same output right away (no extra command) instead of failing until the slow
            # cycle. A vanished address finds nothing and the series stays a failed reading; a failed read
            # (`$cur` undefined) keeps the mapping. The previous counters are looked up under the NEW name, so
            # an interface that is new here has none and its first round is a failed reading, never a delta
            # against another interface's counters.
            if (exists $NET_SRC{$if} && $cur && defined $src && !$cur->{$src}) {
                my $ts = tailscale_if($NET_RAW);
                $NET_SRC{$if} = $src = $ts if defined $ts && $cur->{$ts};
            }
            my ($c, $p) = ($cur && defined $src ? $cur->{$src} : undef, defined $src ? $NET_PREV{$src} : undef);
            if ($c && $p && $dt > 0 && $c->[0] >= $p->[0] && $c->[1] >= $p->[1]) {
                add_v($n[0], ($c->[0] - $p->[0]) / $dt);
                add_v($n[1], ($c->[1] - $p->[1]) / $dt);
            } else {
                fail_all(@n);
            }
        }
        if ($cur) { %NET_PREV = %$cur; $NET_PREV_T = $t; }
    }

    # disk read/write rate: every storage driver, matched by registry id between two reads
    {
        my $blk = $acc->{blk};
        my $dt = defined $BLK_PREV_T ? $t - $BLK_PREV_T : 0;
        my ($rd, $wr, $common) = (0, 0, 0);
        if ($blk && $dt > 0) {
            for my $id (keys %$blk) {
                my $p = $BLK_PREV{$id};
                my $c = $blk->{$id};
                next unless $p && $c->[0] >= $p->[0] && $c->[1] >= $p->[1];
                $rd += $c->[0] - $p->[0];
                $wr += $c->[1] - $p->[1];
                $common++;
            }
        }
        if ($common) {
            add_v('disk/all/readRate', $rd / $dt);
            add_v('disk/all/writeRate', $wr / $dt);
        } else {
            fail_all('disk/all/readRate', 'disk/all/writeRate');
        }
        if ($blk) { %BLK_PREV = %$blk; $BLK_PREV_T = $t; }
    }

    # slower group: volume usage, battery, uptime
    if (due('slow', $SLOW_MS, 1)) { slow_group($t); }

    # helper values
    helper_merge();

    my @v = map { jstr($_->[0]) . ':' . jnum($_->[1]) } @V;
    emit('{"t":"s","v":{' . join(',', @v) . '},"f":' . jarr(map { jstr($_) } @F) . '}');

    emit_procs() if due('procs', $PROCS_MS);
    if (due('rare', $RARE_MS)) { read_spec(); emit('{"t":"spec","spec":' . spec_json() . '}'); }
}

sub slow_group {
    my ($t) = @_;
    # which utun carries the Tailscale address now (from this round's netstat output; a failed read keeps the last answer)
    $NET_SRC{Tailscale} = tailscale_if($NET_RAW) if exists $NET_SRC{Tailscale} && defined $NET_RAW;
    if (@VOLUMES) {
        my %df = map { $_->[5] => $_ } @{ parse_df(run_cmd('df', $BIN{df}, '-kPl')) };
        for my $v (@VOLUMES) {
            my $row = $df{ $v->[0] };
            my @n = ("disk/$v->[1]/used", "disk/$v->[1]/total");
            if ($row) {
                add_v($n[0], ($row->[1] - $row->[3]) * 1024);    # container-wide: capacity minus free space
                add_v($n[1], $row->[1] * 1024);
            } else {
                fail_all(@n);
            }
        }
    }
    if ($HAS_BATTERY) {
        my $out = ioreg_run('ioreg_batt', 'AppleSmartBattery');
        my %b;
        if (defined $out && $out =~ /"BatteryInstalled" = Yes/) {
            $b{percent}  = $1 + 0 if $out =~ /"CurrentCapacity" = (\d+)/ || $out =~ /"CurrentCapacity"=(\d+)/;
            $b{charging} = $1 eq 'Yes' ? 1 : 0 if $out =~ /"IsCharging" = (Yes|No)/;
            if ($out =~ /"AppleRawMaxCapacity"=(\d+)/ && (my $raw = $1) && $out =~ /"DesignCapacity"=(\d+)/ && $1 > 0) {
                my $h = $raw / $1 * 100;
                $b{health} = $h > 100 ? 100 : $h;
            }
        }
        for my $k (qw(percent charging health)) {
            defined $b{$k} ? add_v("battery/main/$k", $b{$k}) : add_f("battery/main/$k");
        }
    }
    my $bt = run_cmd('boottime', $BIN{sysctl}, 'kern.boottime');
    if (defined $bt && $bt =~ /\bsec = (\d+)/ && $t >= $1) {
        add_v('uptime/main/seconds', int($t - $1));
    } else {
        add_f('uptime/main/seconds');
    }
}

# Helper values. A fresh record contributes its own values and failures; a name it leaves out
# was simply not read this time (slow values such as ssd wear), exactly like the slow built-in
# group. When the helper is dead or silent for too long, every name it announced is reported
# in f: it can no longer be read, which is different from "cannot be measured".
sub helper_merge {
    return unless $HELPER;
    helper_consume();
    my $rec = $HELPER->{rec};
    my $fresh = $rec && !$HELPER->{s}{eof} && (mono() - $HELPER->{rec_t}) <= 2.5 * $FAST_S;
    if ($fresh) {
        add_v($_, $rec->{v}{$_}) for grep { exists $rec->{v}{$_} } @HELPER_SERIES;
        my %announced = map { $_ => 1 } @HELPER_SERIES;
        add_f($_) for grep { $announced{$_} } @{ $rec->{f} };
    } else {
        add_f($_) for @HELPER_SERIES;
    }
}

# ------------------------------------------------------------------ process list
my %PS_PREV;
my $PS_PREV_T;

sub parse_ps {      # pid -> { name, cpu seconds, rss bytes }
    my ($out) = @_;
    return undef unless defined $out;
    my %p;
    for my $l (split /\n/, $out) {
        next unless $l =~ /^\s*(\d+)\s+([\d:.]+)\s+(\d+)\s+(\S.*?)\s*$/;
        my ($pid, $time, $rss, $name) = ($1, $2, $3, $4);
        my $secs = 0;
        $secs = $secs * 60 + $_ for split /:/, $time;
        $p{$pid} = { name => $name, secs => $secs, rss => $rss * 1024 };
    }
    return \%p;
}

sub ps_baseline {
    my $cur = parse_ps(run_cmd('ps', $BIN{ps}, '-Aco', 'pid,time,rss,comm'));
    return unless $cur;
    %PS_PREV = %$cur;
    $PS_PREV_T = now();
}

sub proc_row {
    my ($pid, $p, $cpu) = @_;
    return '{"name":' . jstr($p->{name}) . ',"pid":' . $pid . ',"cpu":' . jnum($cpu) . ',"ram":' . jnum($p->{rss}) . ',"gpu":null}';
}

# CPU % is the CPU time a process used since the previous list divided by the time between the
# two lists (100 = one core). Only process names are read: `ps -c` never prints arguments.
sub emit_procs {
    my $t = now();
    my $cur = parse_ps(run_cmd('ps', $BIN{ps}, '-Aco', 'pid,time,rss,comm'));
    return unless $cur;
    my $dt = defined $PS_PREV_T ? $t - $PS_PREV_T : 0;
    my $prev = { %PS_PREV };
    %PS_PREV = %$cur;
    $PS_PREV_T = $t;
    return unless $dt > 0;
    my %cpu;
    for my $pid (keys %$cur) {
        my $p = $prev->{$pid};
        my $d = $cur->{$pid}{secs} - ($p && $p->{name} eq $cur->{$pid}{name} && $p->{secs} <= $cur->{$pid}{secs} ? $p->{secs} : 0);
        $cpu{$pid} = $d / $dt * 100;
    }
    my @by_cpu = (sort { $cpu{$b} <=> $cpu{$a} || $a <=> $b } keys %$cur)[0 .. ($PROCS_TOP - 1)];
    my @by_ram = (sort { $cur->{$b}{rss} <=> $cur->{$a}{rss} || $a <=> $b } keys %$cur)[0 .. ($PROCS_TOP - 1)];
    emit('{"t":"p","cpu":' . jarr(map { proc_row($_, $cur->{$_}, $cpu{$_}) } grep { defined } @by_cpu)
        . ',"ram":' . jarr(map { proc_row($_, $cur->{$_}, $cpu{$_}) } grep { defined } @by_ram) . ',"gpu":null}');
}

# ------------------------------------------------------------------ main
sub series_list {
    my @s = ('cpu/total/usage', 'cpu/total/load1');
    push @s, "gpu/$_/usage", "vram/$_/used" for @GPU_IDX;
    push @s, 'ram/main/used', 'ram/main/total', 'ram/main/swapUsed', 'ram/main/pressure';
    push @s, 'disk/all/readRate', 'disk/all/writeRate';
    push @s, "disk/$_->[1]/used", "disk/$_->[1]/total" for @VOLUMES;
    push @s, sname('net', $_, 'rxRate'), sname('net', $_, 'txRate') for @NET_IF;
    push @s, 'battery/main/percent', 'battery/main/charging', 'battery/main/health' if $HAS_BATTERY;
    push @s, 'uptime/main/seconds';
    push @s, @HELPER_SERIES;
    my %seen;
    return grep { !$seen{$_}++ } @s;
}

sub main {
    cpu_start();                 # first, so its first (since-boot) record is behind us
    helper_start();              # then the helper, whose hello we wait for below
    iokit_start();               # the I/O registry reader starts up while the rest is discovered
    discover_gpu();
    read_spec();
    discover_network();
    discover_battery();
    discover_volumes();
    cpu_next() if $FAKE;         # drop the since-boot record, as the real stream does
    ps_baseline();
    helper_wait_hello();
    emit('{"t":"hello","proto":1,"kind":"mac","spec":' . spec_json() . ',"series":' . jarr(map { jstr($_) } series_list()) . '}');
    {   # first reading of the disk counters, so the first round has something to subtract
        my $blk = accel_disk('blk')->{blk};
        if ($blk) { %BLK_PREV = %$blk; $BLK_PREV_T = now(); }
    }
    $NEXT{procs} = now() + $PROCS_MS / 1000;     # the first list needs a baseline interval
    $NEXT{rare}  = now() + $RARE_MS / 1000;

    my $last_round = mono();
    while (1) {
        bye(0) if getppid() != $PARENT;   # the shell that started us is gone: nobody is reading
        my $cpu;
        if ($FAKE) {
            streams_wait($PACE_MS / 1000, $HELPER ? $HELPER->{s} : ());
            $cpu = cpu_next();
        } else {
            # iostat is the metronome: a round starts when its next record arrives. When it
            # is silent or dead the round still happens, with the cpu values in `f`.
            my $deadline = $last_round + ($CPU->{eof} ? $FAST_S : 1.5 * $FAST_S);
            while (1) {
                $cpu = cpu_next();
                last if $cpu;
                my $left = $deadline - mono();
                last if $left <= 0;
                streams_wait($left, grep { defined } $CPU, ($HELPER ? $HELPER->{s} : ()));
            }
        }
        round($cpu);
        $last_round = mono();
        last if $ROUNDS_MAX && $ROUND >= $ROUNDS_MAX;
    }
    cleanup();
    dbg(sprintf('cpu seconds: self user %.2f sys %.2f, children user %.2f sys %.2f', times));
}

main();
exit 0;

__END__
