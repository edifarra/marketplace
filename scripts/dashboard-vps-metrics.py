#!/usr/bin/env python3
"""Fixed read-only command for a dedicated, restricted SSH monitoring key."""
import json
import os
import time

disk = os.statvfs("/")
capacity = disk.f_blocks * disk.f_frsize
available = disk.f_bavail * disk.f_frsize
with open("/proc/meminfo", encoding="ascii") as source:
    memory = {line.split(":")[0]: int(line.split()[1]) * 1024
              for line in source if line.startswith(("MemTotal:", "MemAvailable:"))}

def cpu_sample():
    with open("/proc/stat", encoding="ascii") as source:
        fields = list(map(int, source.readline().split()[1:]))
    # guest/guest_nice are already included in user/nice.
    return sum(fields[:8]), fields[3] + fields[4]

before = cpu_sample()
time.sleep(1)
after = cpu_sample()
total = after[0] - before[0]
idle = after[1] - before[1]
print(json.dumps({
    "SSD": {"used": capacity - available, "limit": capacity},
    "RAM": {"used": memory["MemTotal"] - memory["MemAvailable"], "limit": memory["MemTotal"]},
    "CPU": {"used": total - idle, "limit": total}
}, separators=(",", ":")))
