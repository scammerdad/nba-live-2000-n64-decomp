"""Run N64Recomp repeatedly; each function that fails to recompile is added to
[patches].ignored and logged, so we get a full list of problem functions."""
import re
import subprocess
import sys

cfg_path, recomp_bin, max_iter = sys.argv[1], sys.argv[2], int(sys.argv[3])
failed = []
for i in range(max_iter):
    r = subprocess.run([recomp_bin, cfg_path], capture_output=True, text=True)
    out = r.stdout + r.stderr
    m = re.search(r"Error recompiling (\w+)", out)
    if not m:
        print("clean run after", i, "iterations")
        break
    name = m.group(1)
    reason = [l for l in out.splitlines() if not l.startswith(("[Warn]", "[Info]"))][-5:]
    failed.append((name, " | ".join(reason)))
    cfg = open(cfg_path).read()
    cfg = re.sub(r"ignored = \[(.*?)\]",
                 lambda mm: 'ignored = [%s"%s"]' % (mm.group(1) + (", " if mm.group(1).strip() else ""), name),
                 cfg, flags=re.S)
    open(cfg_path, "w").write(cfg)
else:
    print("hit iteration cap")
with open("failed_funcs.txt", "w") as f:
    for n, why in failed:
        f.write("%s\t%s\n" % (n, why))
print(len(failed), "functions ignored")
