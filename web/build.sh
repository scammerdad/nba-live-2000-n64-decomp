#!/bin/bash
# Build NBA Live 2000 recomp to WebAssembly.
# usage: web/build.sh [node|web]   (run from the nbarecomp folder)
set -e
TARGET=${1:-node}
ROOT=$(cd "$(dirname "$0")/.." && pwd)
RT=$ROOT/../N64ModernRuntime
OUT=$ROOT/web/out
OBJ=$ROOT/web/obj
mkdir -p "$OUT" "$OBJ/game" "$OBJ/rt"
source "$ROOT/../emsdk/emsdk_env.sh" >/dev/null 2>&1

OPT="-O2"
[ -n "$NBA_TRACE_FUNCS" ] && OPT="$OPT -DNBA_TRACE_FUNCS"
CFLAGS_COMMON="$OPT -pthread -fwasm-exceptions -I$ROOT/../N64Recomp/include -I$ROOT/include -I$ROOT"
RT_INC="-I$RT/ultramodern/include -I$RT/librecomp/include -I$RT/librecomp/include/librecomp -I$RT/thirdparty -I$RT/thirdparty/concurrentqueue -I$RT/thirdparty/sse2neon -I$RT/thirdparty/xxHash -I$RT/thirdparty/o1heap -I$RT/thirdparty/miniz"

# 1. Recompiled game code (C). Only rebuild files that changed.
# Declare every runtime-provided *_recomp function the game calls (funcs.h misses some).
grep -ohE "\b[A-Za-z0-9_]+_recomp\b" "$ROOT"/RecompiledFuncs/funcs_*.c | sort -u | \
  awk '{print "void "$1"(uint8_t* rdram, recomp_context* ctx);"}' > "$ROOT/RecompiledFuncs/runtime_decls.h"
ls "$ROOT"/RecompiledFuncs/funcs_*.c | xargs -P 8 -I{} sh -c '
  o='"$OBJ"'/game/$(basename {} .c).o
  if [ ! -f "$o" ] || [ {} -nt "$o" ]; then emcc '"$CFLAGS_COMMON"' -w -include recomp.h -include "'"$ROOT"'/RecompiledFuncs/runtime_decls.h" -c {} -o "$o"; fi'
em++ -std=c++20 $CFLAGS_COMMON -w -c "$ROOT/RecompiledFuncs/lookup.cpp" -o "$OBJ/game/lookup.o"

# 2. Runtime (ultramodern + the parts of librecomp we use).
RT_SRCS="$(ls $RT/ultramodern/src/*.cpp | grep -v task_win32)
$RT/librecomp/src/ai.cpp $RT/librecomp/src/cont.cpp $RT/librecomp/src/dp.cpp $RT/librecomp/src/eep.cpp
$RT/librecomp/src/flash.cpp $RT/librecomp/src/pak.cpp $RT/librecomp/src/pi.cpp $RT/librecomp/src/sp.cpp
$RT/librecomp/src/vi.cpp $RT/librecomp/src/rsp.cpp $RT/librecomp/src/overlays.cpp $RT/librecomp/src/ultra_stubs.cpp
$RT/librecomp/src/ultra_translation.cpp $RT/librecomp/src/math_routines.cpp $RT/librecomp/src/print.cpp
$RT/librecomp/src/heap.cpp $RT/librecomp/src/files.cpp $RT/librecomp/src/euc-jp.cpp"
for f in $RT_SRCS; do
  o=$OBJ/rt/$(basename $(dirname $(dirname $f)))_$(basename $f .cpp).o
  if [ ! -f "$o" ] || [ "$f" -nt "$o" ]; then em++ -std=c++20 $CFLAGS_COMMON $RT_INC -w -c "$f" -o "$o" & fi
done
wait
emcc $CFLAGS_COMMON -c "$RT/thirdparty/o1heap/o1heap/o1heap.c" -o "$OBJ/rt/o1heap.o"

# 3. Game glue + launcher.
em++ -std=c++20 $CFLAGS_COMMON $RT_INC -c "$ROOT/runtime_glue/nba_libultra_extra.cpp" -o "$OBJ/glue.o"
em++ -std=c++20 $CFLAGS_COMMON $RT_INC -I$ROOT/web -c "$ROOT/web/nba_main.cpp" -o "$OBJ/main.o"
emcc $CFLAGS_COMMON -c "$ROOT/web/trace.c" -o "$OBJ/trace.o"
em++ -std=c++20 $CFLAGS_COMMON -I$RT/thirdparty/xxHash -I$ROOT/web -c "$ROOT/web/gfx/f3dex2.cpp" -o "$OBJ/gfx.o"
# Audio microcode recompiled by RSPRecomp (uses SSE intrinsics -> WebAssembly SIMD).
(cd "$ROOT/rsp" && "$ROOT/../N64Recomp/build/RSPRecomp" aspMain.toml > /dev/null)
em++ -std=c++20 $CFLAGS_COMMON $RT_INC -msimd128 -msse4.1 -w -c "$ROOT/rsp/out/aspMain.cpp" -o "$OBJ/aspmain.o"

# 4. Link.
LINK="-pthread -fwasm-exceptions -sPROXY_TO_PTHREAD -sINITIAL_MEMORY=512MB -sSTACK_SIZE=1MB -sDEFAULT_PTHREAD_STACK_SIZE=1MB
      -sPTHREAD_POOL_SIZE=24 -sALLOW_BLOCKING_ON_MAIN_THREAD=1 -sEXIT_RUNTIME=1 --profiling-funcs"
if [ "$TARGET" = node ]; then
  em++ $OPT $LINK -sNODERAWFS=1 -sENVIRONMENT=node,worker \
    "$OBJ"/game/*.o "$OBJ"/rt/*.o "$OBJ/glue.o" "$OBJ/main.o" "$OBJ/trace.o" "$OBJ/gfx.o" "$OBJ/aspmain.o" -o "$OUT/nba_node.js"
  echo "built $OUT/nba_node.js"
fi
if [ "$TARGET" = web ]; then
  em++ $OPT $LINK -sENVIRONMENT=web,worker -sMODULARIZE=1 -sEXPORT_NAME=createNBA -sINVOKE_RUN=0 \
    -sEXPORTED_FUNCTIONS=_main,_nba_gfx_info,_nba_set_input,_nba_set_connected,_nba_net_info,_nba_set_widescreen,_nba_names_buf,_nba_boards_buf,_nba_set_board_count,_nba_save_generation,_nba_audio_info -lidbfs.js -sEXPORTED_RUNTIME_METHODS=FS,IDBFS,callMain,HEAPU8,HEAPU32,HEAP32,HEAPF32 \
    "$OBJ"/game/*.o "$OBJ"/rt/*.o "$OBJ/glue.o" "$OBJ/main.o" "$OBJ/trace.o" "$OBJ/gfx.o" "$OBJ/aspmain.o" -o "$ROOT/web/www/nba.js"
  echo "built $ROOT/web/www/nba.js"
fi
