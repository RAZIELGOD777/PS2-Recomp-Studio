#!/usr/bin/env python3
"""disc_programs.py <engine scripts folder> <image>: the PS2 programs (ELF executables) on a disc, as JSON [[path, size, entry], ...]"""
import json
import struct
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import disc  # the engine's own disc reader

reader = next(c for c in vars(disc).values() if isinstance(c, type) and hasattr(c, 'files') and hasattr(c, 'find'))
image = reader(sys.argv[2])
found = []
for path, _, sector, size in image.files():
    head = disc.read_at(image, sector, 0, 52)
    if len(head) == 52 and head[:4] == b'\x7fELF' and struct.unpack_from('<HH', head, 16) == (2, 8):  # executable, MIPS
        found.append([path, size, struct.unpack_from('<I', head, 24)[0]])
print(json.dumps(found))
