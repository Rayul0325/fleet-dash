# Read-only probe of the collector's processes on a Mac, for the live check.
# Sent over an SSH session's standard input (or run locally): `python3 - cost [--under PID]` or
# `python3 - alive PID:START ...`. Writes nothing and changes nothing. It reads the kernel's per-process
# CPU counters (proc_pid_rusage, flavor 1), which include the CPU time of finished short-lived children
# (ps cannot show those), and `ps` for process names. Process NAMES only: no command lines.
#
# The collector's processes are found by their shape: a `perl` that has an `iostat` child (sh -> perl ->
# {iostat, osascript (the I/O registry reader), fleet-helper}), its ancestors up to the SSH daemon (or up to --under), and its descendants.
import ctypes
import ctypes.util
import json
import os
import subprocess
import sys

lib = ctypes.CDLL(ctypes.util.find_library('proc'))
libc = ctypes.CDLL(ctypes.util.find_library('c'))


class TimebaseInfo(ctypes.Structure):
    _fields_ = [('numer', ctypes.c_uint32), ('denom', ctypes.c_uint32)]


class RusageV1(ctypes.Structure):
    _fields_ = [
        ('ri_uuid', ctypes.c_uint8 * 16),
        ('ri_user_time', ctypes.c_uint64), ('ri_system_time', ctypes.c_uint64),
        ('ri_pkg_idle_wkups', ctypes.c_uint64), ('ri_interrupt_wkups', ctypes.c_uint64),
        ('ri_pageins', ctypes.c_uint64), ('ri_wired_size', ctypes.c_uint64),
        ('ri_resident_size', ctypes.c_uint64), ('ri_phys_footprint', ctypes.c_uint64),
        ('ri_proc_start_abstime', ctypes.c_uint64), ('ri_proc_exit_abstime', ctypes.c_uint64),
        ('ri_child_user_time', ctypes.c_uint64), ('ri_child_system_time', ctypes.c_uint64),
        ('ri_child_pkg_idle_wkups', ctypes.c_uint64), ('ri_child_interrupt_wkups', ctypes.c_uint64),
        ('ri_child_pageins', ctypes.c_uint64), ('ri_child_elapsed_abstime', ctypes.c_uint64),
    ]


tb = TimebaseInfo()
libc.mach_timebase_info(ctypes.byref(tb))
libc.mach_absolute_time.restype = ctypes.c_uint64
TO_SEC = tb.numer / tb.denom / 1e9


def rusage(pid):
    r = RusageV1()
    if lib.proc_pid_rusage(pid, 1, ctypes.byref(r)) != 0:
        return None
    return r


def processes():
    out = subprocess.run(['/bin/ps', '-axo', 'pid=,ppid=,comm='], capture_output=True, text=True).stdout
    table = {}
    for line in out.splitlines():
        parts = line.split(None, 2)
        if len(parts) < 3:
            continue
        pid, ppid = int(parts[0]), int(parts[1])
        table[pid] = {'pid': pid, 'ppid': ppid, 'name': os.path.basename(parts[2])}
    return table


def children_of(table):
    kids = {}
    for p in table.values():
        kids.setdefault(p['ppid'], []).append(p['pid'])
    return kids


def collector_pids(table, under):
    kids = children_of(table)
    found = set()
    for p in table.values():
        if p['name'] != 'perl':
            continue
        if not any(table[c]['name'] == 'iostat' for c in kids.get(p['pid'], [])):
            continue
        # ancestors up to the boundary
        chain = []
        cur = table.get(p['ppid'])
        boundary_hit = under is None
        while cur is not None and cur['pid'] > 1:
            if under is not None and cur['pid'] == under:
                boundary_hit = True
                break
            if cur['name'].startswith('sshd'):
                break
            chain.append(cur['pid'])
            cur = table.get(cur['ppid'])
        if not boundary_hit:
            continue
        found.add(p['pid'])
        found.update(chain)
        stack = list(kids.get(p['pid'], []))
        while stack:
            c = stack.pop()
            found.add(c)
            stack.extend(kids.get(c, []))
    return found


def measure(table, pids):
    now_abs = libc.mach_absolute_time()
    tree = []
    for pid in sorted(pids):
        r = rusage(pid)
        if r is None:
            continue
        tree.append({
            'pid': pid,
            'ppid': table[pid]['ppid'],
            'name': table[pid]['name'],
            'own': (r.ri_user_time + r.ri_system_time) * TO_SEC,
            'child': (r.ri_child_user_time + r.ri_child_system_time) * TO_SEC,
            'start': r.ri_proc_start_abstime,
            'age': (now_abs - r.ri_proc_start_abstime) * TO_SEC,
        })
    return tree


def main():
    args = sys.argv[1:]
    mode = args[0] if args else 'cost'
    table = processes()
    if mode == 'cost':
        under = int(args[args.index('--under') + 1]) if '--under' in args else None
        pids = collector_pids(table, under)
        pids.discard(os.getpid())
        print(json.dumps({'now': libc.mach_absolute_time() * TO_SEC, 'tree': measure(table, pids)}))
    elif mode == 'alive':
        wanted = [a.split(':') for a in args[1:]]
        alive = []
        for pid_text, start_text in wanted:
            pid = int(pid_text)
            r = rusage(pid)
            if r is not None and str(r.ri_proc_start_abstime) == start_text and pid in table:
                alive.append({'pid': pid, 'name': table[pid]['name']})
        suspects = []
        for p in table.values():
            if p['name'] in ('iostat', 'fleet-helper') or (p['name'] == 'perl' and p['ppid'] == 1):
                suspects.append({'pid': p['pid'], 'ppid': p['ppid'], 'name': p['name']})
        print(json.dumps({'alive': alive, 'suspects': suspects}))
    else:
        print(json.dumps({'error': 'unknown mode'}))
        sys.exit(2)


main()
