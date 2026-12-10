"""Build the input ROM for N64Recomp from an NBA Live 2000 (USA) ROM.

The game keeps its main code uncompressed at ROM 0xD6D0, but its four code
overlays are EA RefPack (0x10FB) compressed, each behind an "OVLN" header:
    +0x00 "OVLN"  +0x04 total size  +0x08 load address  +0x0C entry
    +0x10 payload (RefPack stream if it starts with 10 FB)
This appends each overlay, unpacked, after the 16 MB ROM (from 0x1000000) and
writes sections.json describing every code section.

usage: python3 make_decompressed_rom.py <nbalive2000.z64> [out.z64]
"""
import json
import struct
import sys

from refpack import decompress

EXPECTED_SHA1 = "4ba671a132125bcaa6552542b7fc2c7f6dc56a0e"
OVERLAYS = [("ovlA1", 0x139AF0), ("ovlA2", 0x157480), ("ovlB1", 0x176890), ("ovlB2", 0x183C50)]


def main():
    import hashlib
    src = open(sys.argv[1], "rb").read()
    out_path = sys.argv[2] if len(sys.argv) > 2 else "nbalive2000.decompressed.z64"
    if hashlib.sha1(src).hexdigest() != EXPECTED_SHA1:
        sys.exit("ROM sha1 mismatch: need NBA Live 2000 (USA) in .z64 byte order")
    d = bytearray(src)
    secs = [
        dict(name="boot", rom=0x1000, vram=0x80000400, size=0xD6C0 - 0x1000),
        dict(name="main", rom=0xD6D0, vram=0x80011C70, size=0x12C420),
    ]
    for name, off in OVERLAYS:
        assert d[off:off + 4] == b"OVLN"
        size, load, _entry = struct.unpack(">III", d[off + 4:off + 16])
        data = decompress(bytes(d[off + 0x10:off + size]))
        rom = len(d)
        d += data
        d += b"\0" * ((-len(d)) % 0x10)
        secs.append(dict(name=name, rom=rom, vram=load, size=len(data), packed_rom=off))

    def u32(o):
        return struct.unpack(">I", d[o:o + 4])[0]

    for s in secs:  # text ends after the last "jr $ra" + delay slot
        last = max(o for o in range(s["rom"], s["rom"] + s["size"], 4) if u32(o) == 0x03E00008)
        s["text_end"] = (last + 8 - s["rom"] + 0xF) & ~0xF
    open(out_path, "wb").write(d)
    json.dump(secs, open("sections.json", "w"), indent=1)
    print("wrote", out_path)


if __name__ == "__main__":
    main()
