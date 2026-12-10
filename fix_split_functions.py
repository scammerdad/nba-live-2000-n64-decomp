"""Find functions that splat split in the middle and merge them back.

A real MIPS function ends with an unconditional transfer (jr / j / b) followed
by its delay slot, possibly followed by alignment nops. If a function's code
just runs into the next function, the split point is bogus: merge the two in
the N64Recomp symbol file.

usage: python3 fix_split_functions.py <syms.toml> <asm files...>
"""
import re
import sys

syms_path, asm_files = sys.argv[1], sys.argv[2:]

# vram -> list of instruction words, per function, from splat's asm output
funcs = {}
for path in asm_files:
    text = open(path).read()
    for m in re.finditer(r"^glabel (\w+)\n(.*?)^endlabel \1", text, re.M | re.S):
        words = [(int(a, 16), int(w, 16)) for a, w in
                 re.findall(r"/\* [0-9A-F]+ ([0-9A-F]{8}) ([0-9A-F]{8}) \*/", m.group(2))]
        if words:
            funcs[words[0][0]] = [w for _, w in words]


def is_terminal(w):
    op = w >> 26
    if op == 0 and (w & 0x3F) == 0x08:          # jr
        return True
    if op == 2:                                  # j
        return True
    if op == 4 and ((w >> 16) & 0x3FF) == 0:     # beq $zero,$zero (b)
        return True
    return False


def falls_through(words):
    # strip trailing nops (alignment padding)
    ws = list(words)
    while ws and ws[-1] == 0:
        ws.pop()
    if not ws:
        return True
    # terminal instruction is the second to last (followed by its delay slot),
    # or the last one if the delay slot was a nop we just stripped
    return not any(is_terminal(w) for w in ws[-2:])


lines = open(syms_path).read().split("\n")
entry_re = re.compile(r'\{ name = "(\w+)", vram = 0x([0-9A-F]{8}), size = 0x([0-9A-F]+) \}')
merged = []
out = []
i = 0
while i < len(lines):
    m = entry_re.search(lines[i])
    if not m:
        out.append(lines[i]); i += 1; continue
    name, vram, size = m.group(1), int(m.group(2), 16), int(m.group(3), 16)
    words = funcs.get(vram)
    # merge forward while this function falls into the next entry
    while words is not None and falls_through(words) and i + 1 < len(lines):
        n = entry_re.search(lines[i + 1])
        if not n or int(n.group(2), 16) != vram + size:
            break
        merged.append((name, n.group(1)))
        size += int(n.group(3), 16)
        words = words + funcs.get(int(n.group(2), 16), [])
        i += 1
    out.append(lines[i] if not merged or merged[-1][0] != name else
               '    { name = "%s", vram = 0x%08X, size = 0x%X },' % (name, vram, size))
    if merged and merged[-1][0] == name:
        out[-1] = '    { name = "%s", vram = 0x%08X, size = 0x%X },' % (name, vram, size)
    i += 1

open(syms_path, "w").write("\n".join(out))
for a, b in merged:
    print("merged %s <- %s" % (a, b))
print(len(merged), "merges")
