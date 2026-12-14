"""Who holds TCP ports 80 and 443 right now: a default-port test diagnostic.

Prints one line, PORT-SNAPSHOT <json>, and always exits 0: a diagnostic never
decides a result. Per port: whether binds like the tests' (SO_REUSEADDR, as
Node sets it) would succeed per address family, and every TCP socket on the
port in this network namespace, in any state including bound but not
listening, with uid and inode. Owners are resolved where this user may read
them (else only the uid is known), or from a privileged `ss -Htanpe` file
(--owners-from), and classed by session, by start against
PORT_SNAPSHOT_JOB_START, and by lineage. A socket that came and went between
samples is invisible. No command lines, environments or peers are printed.
"""

import argparse
import errno
import json
import os
import re
import socket
import struct
import subprocess
import time
from datetime import datetime, timezone

PINTO_ENTRIES = "src/index.ts default-port-server.helper.mjs default-port-client.helper.mjs default-port-https-client.helper.mjs".split()
# inet_diag states by number; 7 (CLOSE) is only dumped as bound-not-listening
STATES = "? ESTAB SYN-SENT SYN-RECV FIN-WAIT-1 FIN-WAIT-2 TIME-WAIT BOUND CLOSE-WAIT LAST-ACK LISTEN CLOSING NEW-SYN-RECV".split()
TICKS = os.sysconf("SC_CLK_TCK")


def read(path):
    try:
        with open(path) as f:
            return f.read().strip()
    except OSError:
        return None


def stat(pid):
    """comm, ppid, pgid, sid and start (seconds after boot), or None."""
    raw = read(f"/proc/{pid}/stat")
    if raw is None:
        return None
    comm = raw[raw.index("(") + 1 : raw.rindex(")")]
    fields = raw[raw.rindex(")") + 2 :].split()
    return {
        "comm": comm,
        "state": fields[0],
        "ppid": int(fields[1]),
        "pgid": int(fields[2]),
        "sid": int(fields[3]),
        "start": round(int(fields[19]) / TICKS, 2),
    }


def bind_result(family, address, port, v6only=None):
    try:
        s = socket.socket(family, socket.SOCK_STREAM)
    except OSError as e:
        return errno.errorcode.get(e.errno, str(e.errno))
    try:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        if v6only is not None:
            s.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, v6only)
        s.bind((address, port))
        return "ok"
    except OSError as e:
        return errno.errorcode.get(e.errno, str(e.errno))
    finally:
        s.close()


def tcp_sockets(ports):
    """Every TCP socket on `ports`, all states, via NETLINK_SOCK_DIAG."""
    found = []
    for family in (socket.AF_INET, socket.AF_INET6):
        nl = socket.socket(socket.AF_NETLINK, socket.SOCK_DGRAM, 4)
        try:
            request = struct.pack(
                "=BBBBI", family, socket.IPPROTO_TCP, 0, 0, 0xFFFFFFFF
            ) + bytes(48)
            header = struct.pack("=IHHII", 16 + len(request), 20, 0x301, 1, 0)
            nl.send(header + request)
            done = False
            while not done:
                data = nl.recv(1 << 16)
                offset = 0
                while offset < len(data):
                    length, kind = struct.unpack_from("=IH", data, offset)
                    if kind == 2:  # NLMSG_ERROR: a failed dump is not an empty one
                        code = -struct.unpack_from("=i", data, offset + 16)[0]
                        if code:
                            raise OSError(code, os.strerror(code))
                    if kind in (2, 3):  # NLMSG_ERROR (ack), NLMSG_DONE
                        done = True
                        break
                    state = data[offset + 17]
                    port = struct.unpack_from(">H", data, offset + 20)[0]
                    size = 4 if family == socket.AF_INET else 16
                    local = data[offset + 24 : offset + 24 + size]
                    uid, inode = struct.unpack_from("=II", data, offset + 80)
                    if port in ports:
                        found.append(
                            {
                                "port": port,
                                "family": "v4" if family == socket.AF_INET else "v6",
                                "state": STATES[state]
                                if state < len(STATES)
                                else str(state),
                                "local": socket.inet_ntop(family, local),
                                "uid": uid,
                                "inode": inode,
                            }
                        )
                    offset += (length + 3) & ~3
        finally:
            nl.close()
    return found


def socket_owners(inodes):
    """inode -> pids, for every process this user may read."""
    owners = {}
    for pid in filter(str.isdigit, os.listdir("/proc")):
        try:
            fds = os.listdir(f"/proc/{pid}/fd")
        except OSError:
            continue
        for fd in fds:
            try:
                link = os.readlink(f"/proc/{pid}/fd/{fd}")
            except OSError:
                continue
            match = re.fullmatch(r"socket:\[(\d+)\]", link)
            if match and int(match[1]) in inodes:
                owners.setdefault(int(match[1]), set()).add(int(pid))
    return owners


def root_view(text):
    """Only inode, process short name and PID, never endpoints or raw output."""
    named = {}
    for line in text.splitlines():
        inode = re.search(r"\bino:(\d+)", line)
        if inode:
            for comm, pid in re.findall(r'\("([^"\n]*)",pid=(\d+),', line):
                named.setdefault(int(inode[1]), []).append((comm, int(pid)))
    return named


def privileged_root_view():
    """Run only the fixed OS socket query as root, never this script."""
    try:
        capture = subprocess.run(
            [
                "/usr/bin/sudo",
                "-n",
                "--",
                "/usr/bin/ss",
                "-HtanpeO",
                "( sport = :80 or sport = :443 )",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            errors="replace",
            timeout=2,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as e:
        return type(e).__name__, {}
    if capture.returncode != 0:
        return f"exit {capture.returncode}", {}
    return "ok", root_view(capture.stdout)


def describe(pid):
    info = stat(pid)
    if info is None:
        return None
    lineage, parent = [], info["ppid"]
    while parent > 1 and len(lineage) < 8:
        up = stat(parent)
        if up is None:
            break
        lineage.append(up["comm"])
        parent = up["ppid"]
    args = (read(f"/proc/{pid}/cmdline") or "").split("\0")
    entry = next(
        (e for e in PINTO_ENTRIES for a in args[1:] if a.endswith(e)),
        None,
    )
    uid_line = re.search(r"^Uid:\s+(\d+)", read(f"/proc/{pid}/status") or "", re.M)
    try:
        netns = os.readlink(f"/proc/{pid}/ns/net")
    except OSError:
        netns = None
    return {
        "pid": pid,
        **info,
        "uid": int(uid_line[1]) if uid_line else None,
        "netns": netns,
        "cgroup": (read(f"/proc/{pid}/cgroup") or "").split("\n")[0],
        "pintoEntry": entry,
        "lineage": lineage,
    }


def classify(entry, me, job_start):
    if entry["state"] == "TIME-WAIT":
        return "time-wait"
    owner = entry.get("owner")
    if owner is None:
        if "namedByRoot" in entry:
            return "pid-stale"
        return "pid-not-visible" if entry["uid"] == me["uid"] else "other-user"
    if owner["sid"] == me["sid"]:
        return "test-session"
    if job_start is not None:
        return "pre-job" if owner["start"] < job_start else "job"
    return "other-process"


def snapshot(args):
    ports = [int(p) for p in args.ports.split(",")]
    root_status, named = (
        privileged_root_view() if args.privileged_owners else (None, {})
    )
    if args.owners_from:
        named = root_view(read(args.owners_from) or "")
    me_stat = stat(os.getpid()) or {}
    me = {
        "pid": os.getpid(),
        "uid": os.getuid(),
        "sid": os.getsid(0),
        "pgid": os.getpgid(0),
        "netns": os.readlink("/proc/self/ns/net"),
        "start": me_stat.get("start"),
    }
    job_start = os.environ.get("PORT_SNAPSHOT_JOB_START")
    job_start = float(job_start) if job_start else None
    result = {
        "stage": args.stage,
        "note": args.note,
        "at": datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
        "bootSeconds": round(time.clock_gettime(time.CLOCK_BOOTTIME), 2),
        "jobStart": job_start,
        "self": me,
        "context": {
            "image": "/".join(
                filter(None, (os.environ.get(k) for k in ("ImageOS", "ImageVersion")))
            )
            or None,
            "kernel": os.uname().release,
            "job": os.environ.get("GITHUB_JOB"),
            "shard": os.environ.get("FIRST_FAIL_SHARD"),
            "mutant": os.environ.get("__STRYKER_ACTIVE_MUTANT__"),
        },
        "sysctl": {
            k: read(f"/proc/sys/net/ipv4/{k}")
            for k in (
                "ip_unprivileged_port_start",
                "ip_local_port_range",
                "ip_local_reserved_ports",
            )
        },
        "ports": {},
    }
    try:
        sockets = tcp_sockets(ports)
    except OSError as e:
        sockets, result["socketTable"] = [], f"unavailable: {e.strerror}"
    owners = socket_owners({s["inode"] for s in sockets if s["inode"]})
    if root_status is not None:
        # Preserve the first privileged observation if a process exits before
        # we can correlate it with the later socket table or /proc.
        result["privilegedOwners"] = {
            "status": root_status,
            "byInode": {
                inode: [{"comm": comm, "pid": pid} for comm, pid in owners_at_capture]
                for inode, owners_at_capture in named.items()
            },
        }
    for entry in sockets:
        pids = sorted(owners.get(entry["inode"], ()))
        if not pids and entry["inode"] in named:
            comm, pid = named[entry["inode"]][0]
            entry["namedByRoot"] = comm
            described = describe(pid)
            if described and described["comm"] == comm:
                pids = [pid]
        entry["owner"] = describe(pids[0]) if pids else None
        entry["class"] = classify(entry, me, job_start)
    for port in ports:
        binds = (
            {}
            if args.observe_only
            else {
                "v4-any": bind_result(socket.AF_INET, "0.0.0.0", port),
                "v4-loopback": bind_result(socket.AF_INET, "127.0.0.1", port),
                "v6-any-only": bind_result(socket.AF_INET6, "::", port, 1),
                "v6-any-dual": bind_result(socket.AF_INET6, "::", port, 0),
            }
        )
        here = [s for s in sockets if s["port"] == port]
        blocking = sorted({s["class"] for s in here if s["class"] != "time-wait"})
        in_use = "EADDRINUSE" in binds.values()
        result["ports"][str(port)] = {
            "bind": binds,
            "verdict": blocking
            or (
                ["not-probed"]
                if args.observe_only
                else ["no-socket"]
                if in_use
                else ["free"]
            ),
            "sockets": here,
        }
    if args.capabilities:
        try:
            probe = subprocess.run(
                ["unshare", "-Urn", "true"],
                capture_output=True,
                text=True,
                timeout=5,
                check=False,
            )
            denied = re.search(
                "operation not permitted|permission denied", probe.stderr, re.I
            )
            userns = "ok" if probe.returncode == 0 else f"exit {probe.returncode}"
            userns += " (permission denied)" if denied else ""
        except (OSError, subprocess.TimeoutExpired) as e:
            userns = type(e).__name__
        result["capabilities"] = {
            "unprivilegedUserNamespace": userns,
            "apparmorRestrictUnprivilegedUserns": read(
                "/proc/sys/kernel/apparmor_restrict_unprivileged_userns"
            ),
            "maxUserNamespaces": read("/proc/sys/user/max_user_namespaces"),
        }
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--stage", required=True)
    parser.add_argument("--note", default="")
    parser.add_argument("--ports", default="80,443")
    owner_view = parser.add_mutually_exclusive_group()
    owner_view.add_argument("--owners-from")
    owner_view.add_argument("--privileged-owners", action="store_true")
    parser.add_argument("--observe-only", action="store_true")
    parser.add_argument("--capabilities", action="store_true")
    args = parser.parse_args()
    try:
        line = snapshot(args)
    except Exception as e:  # a diagnostic must never fail its caller
        line = {"stage": args.stage, "error": type(e).__name__}
    encoded = "PORT-SNAPSHOT " + json.dumps(line, separators=(",", ":"))
    if args.stage == "failing-bind" and os.environ.get("PINTO_PORT_FAILURE_LOG"):
        try:
            with open(os.environ["PINTO_PORT_FAILURE_LOG"], "a") as log:
                log.write(encoded + "\n")
        except OSError:
            pass  # still report on stdout when capture cannot be saved
    print(encoded, flush=True)


if __name__ == "__main__":
    main()
