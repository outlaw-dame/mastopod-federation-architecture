"""Isolated reference smoke; only generated local video fixtures."""
import hashlib
import json
import math
import pathlib
import re
import subprocess
import sys
import time
import vpdq

root = pathlib.Path(sys.argv[1]).resolve(strict=True)
tools = pathlib.Path(sys.argv[2]).resolve(strict=True)
def video(name):
    path = root / name
    if not path.is_file() or not 0 < path.stat().st_size <= 8 * 1024 * 1024:
        raise ValueError("Fixture size")
    return path

def vpdq_features(path):
    start = time.monotonic()
    result = vpdq.computeHash(str(path))
    rows = [(f.frame_number, f.hex, f.quality, f.timestamp) for f in result]
    assert 1 <= len(rows) <= 48
    assert all(isinstance(n, int) and n >= 0 and re.fullmatch(r"[a-fA-F0-9]{64}", h)
               and isinstance(q, int) and 0 <= q <= 100
               and math.isfinite(t) and 0 <= t <= 4 for n,h,q,t in rows)
    assert all(rows[i][0] < rows[i+1][0] and rows[i][3] <= rows[i+1][3] for i in range(len(rows)-1))
    return rows, (time.monotonic()-start)*1000

a, a_ms = vpdq_features(video("a.mp4"))
again, again_ms = vpdq_features(video("a.mp4"))
b, b_ms = vpdq_features(video("b.mp4"))
assert a == again and a != b
print("VPDQ_REFERENCE_BASELINE=" + json.dumps({"counts":[len(a),len(b)],"deterministic":True,
    "distinctFixture":True,"elapsedMs":[a_ms,again_ms,b_ms],"scope":"native reference only; synthetic video"}))

def tmk(path, name):
    target = root / name
    target.mkdir()
    start = time.monotonic()
    subprocess.run([str(tools / "tmk-hash-video"), "-f", "/usr/bin/ffmpeg", "-i", str(path), "-d", str(target)],
                   check=True, timeout=60, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    hashes = list(target.glob("*.tmk"))
    assert len(hashes) == 1 and 0 < hashes[0].stat().st_size <= 1024*1024
    return hashes[0], (time.monotonic()-start)*1000

one, one_ms = tmk(video("a.mp4"), "tmk-a")
two, two_ms = tmk(video("a.mp4"), "tmk-repeat")
other, other_ms = tmk(video("b.mp4"), "tmk-b")
subprocess.run([str(tools / "tmk-compare-two-tmks"), str(one), str(two)], check=True, timeout=15, stdin=subprocess.DEVNULL)
def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()
assert digest(one) == digest(two) and digest(one) != digest(other)
print("TMK_REFERENCE_BASELINE=" + json.dumps({"sizeBytes":one.stat().st_size,"repeatBytesIdentical":True,
    "distinctFixture":True,"elapsedMs":[one_ms,two_ms,other_ms],"scope":"native reference only; synthetic video"}))
