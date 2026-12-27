"""Trial only: writes the first clips of a FLEURS archive read from stdin, then stops reading."""
import os, sys, tarfile
out, wanted = sys.argv[1], int(sys.argv[2])
with tarfile.open(fileobj=sys.stdin.buffer, mode="r|gz") as archive:
    for member in archive:
        name = os.path.basename(member.name)
        if not member.isfile() or not name.endswith(".wav"):
            continue
        with open(os.path.join(out, name), "wb") as file:
            file.write(archive.extractfile(member).read())
        wanted -= 1
        if wanted == 0:
            break
