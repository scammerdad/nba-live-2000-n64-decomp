#include <cstring>
// libultra functions NBA Live 2000 calls that N64ModernRuntime doesn't provide.
#include "ultramodern/ultramodern.hpp"
#include <cstdint>
#include "recomp.h"

namespace recomp {
    // from librecomp/game.hpp
    void do_rom_pio(uint8_t* rdram, gpr ram_address, uint32_t physical_addr);
}

// s32 osPiReadIo(u32 devAddr, u32* data)
// The game's file loader (func_80005364) reads single words from the cartridge.
extern "C" void osPiReadIo_recomp(uint8_t* rdram, recomp_context* ctx) {
    uint32_t dev_addr = (uint32_t)ctx->r4;
    gpr dram_addr = ctx->r5;
    // PI device addresses for cart ROM are 0x10000000+; do_rom_pio wants the physical address.
    recomp::do_rom_pio(rdram, dram_addr, dev_addr & 0x1FFFFFFF);
    ctx->r2 = 0;
}


// ---------------------------------------------------------------------------
// Overlay tracking.
// func_800140B0(rom) loads an "OVLN" block: header at `rom`, payload at rom+0x10.
// The four code overlays are RefPack-compressed, so the runtime's automatic
// osPiStartDma overlay detection never sees them. A hook at the end of
// func_800140B0 calls this with the payload ROM address (s5) and the load
// address (s4); we map it to the overlay's copy in the decompressed ROM
// (built by make_decompressed_rom.py) and tell the runtime which code is live.
extern "C" void load_overlays(uint32_t rom, int32_t ram_addr, uint32_t size);
extern "C" void unload_overlays(int32_t ram_addr, uint32_t size);

namespace {
struct NbaOverlay { uint32_t packed_payload_rom; uint32_t decompressed_rom; uint32_t vram; uint32_t size; };
// Keep in sync with sections.json.
constexpr NbaOverlay nba_overlays[] = {
    { 0x139AF0 + 0x10, 0x1000000, 0x8013E090, 0x4E200 }, // ovlA1
    { 0x157480 + 0x10, 0x104E200, 0x8013E090, 0x41920 }, // ovlA2
    { 0x176890 + 0x10, 0x108FB20, 0x8018C290, 0x1F360 }, // ovlB1
    { 0x183C50 + 0x10, 0x10AEE80, 0x8018C290, 0x150B0 }, // ovlB2
};
constexpr uint32_t slot_a_size = 0x4E200; // largest overlay in each slot
constexpr uint32_t slot_b_size = 0x1F360;
}

extern "C" void nba_on_ovln_loaded(uint8_t* rdram, recomp_context* ctx) {
    uint32_t payload_rom = (uint32_t)ctx->r21; // s5
    for (const auto& ovl : nba_overlays) {
        if (ovl.packed_payload_rom == payload_rom) {
            uint32_t slot_size = (ovl.vram == 0x8013E090) ? slot_a_size : slot_b_size;
            // size - 1: the runtime treats the end as inclusive, and slot A ends where slot B starts.
            unload_overlays((int32_t)ovl.vram, slot_size - 1);
            load_overlays(ovl.decompressed_rom, (int32_t)ovl.vram, ovl.size);
            return;
        }
    }
    // Uncompressed OVLN blocks (the main code) arrive via osPiStartDma and are already handled.
}

// ---------------------------------------------------------------------------
// Interrupt preemption emulation (see include/trace.h).
namespace ultramodern {
    void wait_for_external_message_timed(uint8_t* rdram, uint32_t millis);
    void check_running_queue(uint8_t* rdram);
}

extern "C" thread_local uint32_t nba_preempt_counter = 0;

extern "C" void nba_preempt_check(uint8_t* rdram) {
    nba_preempt_counter = 0;
    if (ultramodern::lockstep::enabled()) {
        ultramodern::lockstep::preempt(rdram);
        ultramodern::check_running_queue(rdram);
        return;
    }
    // Deliver a few pending events without waiting (timers, VI, SP/DP done, SI...).
    for (int i = 0; i < 4; i++) {
        ultramodern::wait_for_external_message_timed(rdram, 0);
    }
    // Switch to a higher-priority thread if one became ready, as an interrupt would.
    ultramodern::check_running_queue(rdram);
}

// ---------------------------------------------------------------------------
// Player names. The game labels controllers "PLAYER 1".."PLAYER 4" (and "Player n" in stats).
// When names are set (online play: the same names on every machine, so the games stay
// identical), the text routine func_80019020 gets the name instead. The names live in
// RDRAM above the game's 8 MB, where the game never looks.
// ---------------------------------------------------------------------------
static char nba_names[4][16];
extern "C" uint32_t nba_names_buf() { return (uint32_t)(uintptr_t)&nba_names[0][0]; } // JS writes 4 x 16 bytes

extern "C" void nba_text_hook(uint8_t* rdram, recomp_context* ctx) {
    gpr s = ctx->r4;
    if (!s) return;
    char buf[12];
    int n = 0;
    for (; n < 11; n++) { buf[n] = (char)MEM_B(n, s); if (!buf[n]) break; }
    if (n != 8 || buf[n] != 0) return;
    bool upper = memcmp(buf, "PLAYER ", 7) == 0, mixed = memcmp(buf, "Player ", 7) == 0;
    if (!upper && !mixed) return;
    int port = buf[7] - '1';
    if (port < 0 || port > 3 || !nba_names[port][0]) return;
    gpr dst = (gpr)(int32_t)(0x80800000u + port * 32);
    int i = 0;
    for (; i < 15 && nba_names[port][i]; i++) {
        char c = nba_names[port][i];
        if (upper && c >= 'a' && c <= 'z') c -= 32;
        MEM_B(i, dst) = c;
    }
    MEM_B(i, dst) = 0;
    ctx->r4 = dst;
}
