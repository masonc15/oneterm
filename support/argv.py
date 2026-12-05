"""Print the exact argv of the macOS processes named on the command line, as JSON.

`ps` joins argv with spaces, which loses the quoting a restore needs, so read it
from sysctl(KERN_PROCARGS2) instead. Output maps each pid to its argv, or null
when it can't be read (a process that exited, or one owned by another user).
"""

import ctypes
import json
import struct
import sys

CTL_KERN, KERN_ARGMAX, KERN_PROCARGS2 = 1, 8, 49
libc = ctypes.CDLL(None, use_errno=True)


def sysctl(mib, size):
    mib = (ctypes.c_int * len(mib))(*mib)
    buf = ctypes.create_string_buffer(size)
    length = ctypes.c_size_t(size)
    if libc.sysctl(mib, len(mib), buf, ctypes.byref(length), None, 0) != 0:
        return None
    return buf.raw[: length.value]


def argmax():
    raw = sysctl([CTL_KERN, KERN_ARGMAX], ctypes.sizeof(ctypes.c_int))
    return struct.unpack("i", raw)[0] if raw else 1 << 20


def argv(pid, size):
    raw = sysctl([CTL_KERN, KERN_PROCARGS2, pid], size)
    if not raw or len(raw) < 4:
        return None
    argc = struct.unpack_from("i", raw)[0]
    # Layout: argc, the exec path, NUL padding, then argc NUL-terminated strings.
    pos = raw.find(b"\0", 4)
    if pos < 0:
        return None
    while pos < len(raw) and raw[pos] == 0:
        pos += 1
    out = []
    for _ in range(argc):
        end = raw.find(b"\0", pos)
        if end < 0:
            return None
        out.append(raw[pos:end].decode("utf-8", "surrogateescape"))
        pos = end + 1
    return out


def main():
    size = argmax()
    result = {}
    for arg in sys.argv[1:]:
        try:
            result[arg] = argv(int(arg), size)
        except ValueError:
            result[arg] = None
    json.dump(result, sys.stdout, ensure_ascii=False)


if __name__ == "__main__":
    main()
