"""EA RefPack (QFS, magic 0x10FB) decompressor."""


def decompress(src: bytes) -> bytes:
    flags = (src[0] << 8) | src[1]
    if src[1] != 0xFB:
        raise ValueError("not RefPack: %04x" % flags)
    pos = 2
    size_len = 4 if flags & 0x8000 else 3
    if flags & 0x0100:  # compressed size present
        pos += size_len
    out_size = int.from_bytes(src[pos:pos + size_len], "big")
    pos += size_len
    out = bytearray()
    while True:
        b0 = src[pos]
        if b0 < 0x80:
            b1 = src[pos + 1]; pos += 2
            plain = b0 & 3
            length = ((b0 & 0x1C) >> 2) + 3
            offset = ((b0 & 0x60) << 3) + b1 + 1
        elif b0 < 0xC0:
            b1, b2 = src[pos + 1], src[pos + 2]; pos += 3
            plain = b1 >> 6
            length = (b0 & 0x3F) + 4
            offset = ((b1 & 0x3F) << 8) + b2 + 1
        elif b0 < 0xE0:
            b1, b2, b3 = src[pos + 1], src[pos + 2], src[pos + 3]; pos += 4
            plain = b0 & 3
            length = ((b0 & 0x0C) << 6) + b3 + 5
            offset = ((b0 & 0x10) << 12) + (b1 << 8) + b2 + 1
        elif b0 < 0xFC:
            pos += 1
            plain = ((b0 & 0x1F) << 2) + 4
            out += src[pos:pos + plain]; pos += plain
            continue
        else:
            pos += 1
            plain = b0 & 3
            out += src[pos:pos + plain]
            break
        out += src[pos:pos + plain]; pos += plain
        start = len(out) - offset
        for i in range(length):
            out.append(out[start + i])
    if len(out) != out_size:
        raise ValueError("size mismatch: got %x expected %x" % (len(out), out_size))
    return bytes(out)
