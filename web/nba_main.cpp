// NBA Live 2000 recomp: WebAssembly launcher.
// Replaces N64ModernRuntime's recomp.cpp (which depends on the mod system and
// its native JIT) with the minimum needed to boot one game.
#include <atomic>
#include <filesystem>
#include <string>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <thread>
#include <vector>

#include "recomp.h"
#include "blockingconcurrentqueue.h"
#include "ultramodern/ultramodern.hpp"
#include "ultramodern/renderer_context.hpp"
#include "ultramodern/error_handling.hpp"
#include "ultramodern/events.hpp"
#include "ultramodern/input.hpp"
#include "ultramodern/threads.hpp"
#include "librecomp/game.hpp"
#include "librecomp/overlays.hpp"
#include "librecomp/rsp.hpp"
#include "librecomp/sections.h"
#include "gfx/gfx_frame.h"
#define XXH_INLINE_ALL
#include "xxhash.h"

#include "RecompiledFuncs/recomp_overlays.inl"

extern "C" void recomp_entrypoint(uint8_t* rdram, recomp_context* ctx);
gpr get_entrypoint_address();

// ---------------------------------------------------------------------------
// Pieces normally provided by librecomp/src/recomp.cpp
// ---------------------------------------------------------------------------
extern "C" void osGetMemSize_recomp(uint8_t* rdram, recomp_context* ctx) {
    ctx->r2 = 8 * 1024 * 1024;
}

extern "C" void cop0_status_write(recomp_context* ctx, gpr value) {
    uint32_t old_sr = ctx->status_reg;
    uint32_t new_sr = (uint32_t)value;
    uint32_t changed = old_sr ^ new_sr;
    constexpr uint32_t FR = 0x04000000;
    if (changed & FR) {
        if (new_sr & FR) { ctx->f_odd = &ctx->f1.u32l; ctx->mips3_float_mode = true; }
        else             { ctx->f_odd = &ctx->f0.u32h; ctx->mips3_float_mode = false; }
        changed &= ~FR;
    }
    if (changed) {
        printf("[nba] unhandled status register bits changed: 0x%08X\n", changed);
    }
    ctx->status_reg = new_sr;
}

extern "C" gpr cop0_status_read(recomp_context* ctx) {
    return (gpr)(int32_t)ctx->status_reg;
}

extern "C" void switch_error(const char* func, uint32_t vram, uint32_t jtbl) {
    printf("[nba] switch-case out of bounds in %s at 0x%08X (table 0x%08X)\n", func, vram, jtbl);
    fflush(stdout);
    abort();
}

extern "C" void do_break(uint32_t vram) {
    printf("[nba] break instruction at 0x%08X\n", vram);
    fflush(stdout);
    abort();
}

// N64 save type: the game saves to the Controller Pak only.
recomp::SaveType recomp::get_save_type() { return recomp::SaveType::None; }
bool recomp::eeprom_allowed() { return false; }
bool recomp::sram_allowed() { return false; }
bool recomp::flashram_allowed() { return false; }

static std::atomic<bool> game_started{false};
// Globals other runtime files expect (normally defined in recomp.cpp).
std::atomic_bool exited{false};
moodycamel::LightweightSemaphore graphics_shutdown_ready{};
std::filesystem::path config_path{"nba_saves"};
std::u8string recomp::current_game_id() { return u8"nba_live_2000_us"; }

// ultramodern/src/threads.cpp has no branch for the browser.
void ultramodern::set_native_thread_name(const std::string&) {}
void ultramodern::set_native_thread_priority(ultramodern::ThreadPriority) {}
bool ultramodern::is_game_started() { return game_started.load(); }
void ultramodern::quit() { exited.store(true); }

void run_thread_function(uint8_t* rdram, uint64_t addr, uint64_t sp, uint64_t arg) {
    recomp_context ctx{};
    ctx.r29 = sp;
    ctx.r4 = arg;
    ctx.mips3_float_mode = 0;
    ctx.f_odd = &ctx.f0.u32h;
    recomp_func_t* func = get_function(addr);
    func(rdram, &ctx);
}

// ---------------------------------------------------------------------------
// Headless back ends (replaced by WebGPU / WebAudio / Gamepad later)
// ---------------------------------------------------------------------------
namespace stats {
    std::atomic<uint32_t> gfx_tasks{0};
    std::atomic<uint32_t> screen_updates{0};
    std::atomic<uint32_t> audio_tasks{0};
    std::atomic<uint64_t> audio_samples{0};
    std::atomic<uint32_t> first_dl_addr{0};
}

static uint8_t* g_rdram = nullptr;

class HeadlessRenderer : public ultramodern::renderer::RendererContext {
public:
    HeadlessRenderer() { setup_result = ultramodern::renderer::SetupResult::Success; }
    bool valid() override { return true; }
    bool update_config(const ultramodern::renderer::GraphicsConfig&, const ultramodern::renderer::GraphicsConfig&) override { return true; }
    void enable_instant_present() override {}
    // Minimal F3DEX2 display-list walk: counts what each frame draws.
    // (The WebGPU renderer will replace this with real drawing.)
    struct DlStats { uint32_t cmds = 0, tris = 0, rects = 0, tex_loads = 0, vtx = 0; };
    static uint32_t rd32(uint32_t addr) { return *(uint32_t*)(g_rdram + (addr & 0x7FFFFC)); }
    void walk_dl(uint32_t addr, uint32_t* seg, DlStats& s, int depth) {
        if (depth > 16) return;
        for (int guard = 0; guard < 200000; guard++) {
            uint32_t w0 = rd32(addr), w1 = rd32(addr + 4);
            addr += 8;
            s.cmds++;
            uint8_t op = w0 >> 24;
            auto resolve = [&](uint32_t a) { return seg[(a >> 24) & 0xF] + (a & 0xFFFFFF); };
            switch (op) {
                case 0x01: s.vtx += (w0 >> 12) & 0xFF; break;               // G_VTX
                case 0x05: s.tris += 1; break;                               // G_TRI1
                case 0x06: case 0x07: s.tris += 2; break;                    // G_TRI2 / G_QUAD
                case 0xE4: case 0xE5: case 0xF6: s.rects++; addr += (op == 0xF6) ? 0 : 8; break; // TEXRECT(+RDPHALF) / FILLRECT
                case 0xF3: case 0xF4: s.tex_loads++; break;                  // LOADBLOCK / LOADTILE
                case 0xDB:                                                   // G_MOVEWORD
                    if (((w0 >> 16) & 0xFF) == 0x06) seg[((w0 & 0xFFFF) >> 2) & 0xF] = w1 & 0xFFFFFF;
                    break;
                case 0xDE: {                                                 // G_DL
                    uint32_t target = resolve(w1);
                    if (((w0 >> 16) & 0xFF) == 0) walk_dl(target, seg, s, depth + 1);
                    else addr = target;                                      // branch
                    break;
                }
                case 0xDF: return;                                           // G_ENDDL
                default: break;
            }
        }
    }
    std::atomic<uint32_t> last_tris{0}, last_rects{0}, last_tex{0}, last_cmds{0};
    void send_dl(const OSTask* task) override {
        stats::gfx_tasks.fetch_add(1);
        uint32_t seg[16] = {0};
        DlStats s;
        walk_dl((uint32_t)task->t.data_ptr, seg, s, 0);
        last_tris = s.tris; last_rects = s.rects; last_tex = s.tex_loads; last_cmds = s.cmds;
        gfx::process_display_list((uint32_t)task->t.data_ptr);
        static bool logged = false;
        if (!logged && getenv("NBA_LOG_AUDIO")) {
            logged = true;
            printf("[gfx-task] ucode %08X size %u ucode_data %08X size %u\n", (uint32_t)task->t.ucode, task->t.ucode_size, (uint32_t)task->t.ucode_data, task->t.ucode_data_size);
        }
    }
    void send_dummy_workload(uint32_t) override {}
    void update_screen() override {
        uint32_t n = stats::screen_updates++;
        if (getenv("NBA_LOG_CIMG") && n % 60 == 30) {
            auto* vi = ultramodern::renderer::get_vi_regs();
            printf("[vi] origin %08X width %u status %08X xscale %08X yscale %08X vstart %08X hstart %08X\n", vi->VI_ORIGIN_REG, vi->VI_WIDTH_REG, vi->VI_STATUS_REG, vi->VI_X_SCALE_REG, vi->VI_Y_SCALE_REG, vi->VI_V_START_REG, vi->VI_H_START_REG);
        }
        auto* vregs = ultramodern::renderer::get_vi_regs();
        gfx::set_vi(vregs->VI_WIDTH_REG, vregs->VI_V_START_REG, vregs->VI_Y_SCALE_REG);
        gfx::vi_update(vregs->VI_ORIGIN_REG & 0xFFFFFF);
    }
    void shutdown() override {}
    uint32_t get_display_framerate() const override { return 60; }
    float get_resolution_scale() const override { return 1.0f; }
};

static HeadlessRenderer* g_headless = nullptr;
static std::unique_ptr<ultramodern::renderer::RendererContext> create_render_context(uint8_t* rdram, ultramodern::renderer::WindowHandle, bool) {
    auto r = std::make_unique<HeadlessRenderer>();
    g_headless = r.get();
    gfx::init(rdram);
    return r;
}

// Audio: the game's audio microcode (aspMain), recompiled with RSPRecomp (rsp/aspMain.toml).
RspExitReason aspMain(uint8_t* rdram, uint32_t ucode_addr);
static RspExitReason audio_ucode(uint8_t* rdram, uint32_t ucode_addr) {
    stats::audio_tasks++;
    return aspMain(rdram, ucode_addr);
}

// Ring buffer of stereo int16 frames, read by the browser's AudioWorklet (web/www/audio-worklet.js).
// Layout (uint32 words): write_pos, read_pos, capacity, sample_rate, heartbeat, 3 x pad, then int16 samples (offset 32).
struct AudioRing {
    std::atomic<uint32_t> write_pos{0};   // frames written (wraps)
    std::atomic<uint32_t> read_pos{0};    // frames consumed (wraps)
    uint32_t capacity = 16384;            // frames
    std::atomic<uint32_t> sample_rate{32000};
    std::atomic<uint32_t> heartbeat{0};   // incremented by the AudioWorklet on every block it plays
    uint32_t pad[3];
    int16_t data[16384 * 2];
};
static AudioRing audio_ring;
extern "C" uint32_t nba_audio_info() { return (uint32_t)(uintptr_t)&audio_ring; }
static std::atomic<uint64_t> audio_energy{0};
static RspUcodeFunc* get_rsp_microcode(const OSTask* task) {
    if (task->t.type != 2) { printf("[nba] unknown RSP task type %u\n", task->t.type); return nullptr; }
    static bool logged = false;
    if (!logged && getenv("NBA_LOG_AUDIO")) {
        logged = true;
        printf("[audio] task type %u flags %u ucode_boot %08X size %u ucode %08X size %u ucode_data %08X size %u dram_stack %08X data %08X size %u yield %08X\n",
            task->t.type, task->t.flags, (uint32_t)task->t.ucode_boot, task->t.ucode_boot_size, (uint32_t)task->t.ucode, task->t.ucode_size,
            (uint32_t)task->t.ucode_data, task->t.ucode_data_size, (uint32_t)task->t.dram_stack, (uint32_t)task->t.data_ptr, task->t.data_size, (uint32_t)task->t.yield_data_ptr);
        uint32_t u = (uint32_t)task->t.ucode & 0xFFFFFF, d = (uint32_t)task->t.ucode_data & 0xFFFFFF;
        printf("[audio] ucode first words: %08X %08X %08X %08X  data: %08X %08X %08X %08X\n",
            *(uint32_t*)(g_rdram + u), *(uint32_t*)(g_rdram + u + 4), *(uint32_t*)(g_rdram + u + 8), *(uint32_t*)(g_rdram + u + 12),
            *(uint32_t*)(g_rdram + d), *(uint32_t*)(g_rdram + d + 4), *(uint32_t*)(g_rdram + d + 8), *(uint32_t*)(g_rdram + d + 12));
    }
    return audio_ucode;
}
static void queue_samples(int16_t* samples, size_t count) {
    stats::audio_samples += count;
    static int logged = 0;
    if (getenv("NBA_LOG_AUDIO") && logged < 12) { logged++; printf("[audio] queue %zu samples, buffered %u\n", count, audio_ring.write_pos.load() - audio_ring.read_pos.load()); }
    uint32_t frames = (uint32_t)(count / 2);
    uint32_t w = audio_ring.write_pos.load(std::memory_order_relaxed);
    uint32_t r = audio_ring.read_pos.load(std::memory_order_acquire);
    uint32_t space = audio_ring.capacity - (w - r);
    if (frames > space) frames = space; // drop if the browser fell far behind
    uint64_t energy = 0;
    for (uint32_t i = 0; i < frames; i++) {
        // RDRAM stores 16-bit values swapped within each 32-bit word: [R, L] in host order.
        int16_t l = samples[i * 2 + 1], rr = samples[i * 2];
        uint32_t slot = (w + i) % audio_ring.capacity;
        audio_ring.data[slot * 2] = l;
        audio_ring.data[slot * 2 + 1] = rr;
        energy += (uint64_t)(l * l) + (uint64_t)(rr * rr);
    }
    audio_energy += energy / (frames ? frames : 1);
    audio_ring.write_pos.store(w + frames, std::memory_order_release);
    // Headless "instant": pretend it was played immediately.
    static const char* ha = getenv("NBA_HEADLESS_AUDIO");
    if (ha && strcmp(ha, "instant") == 0) audio_ring.read_pos.store(w + frames, std::memory_order_release);
}
static size_t get_frames_remaining() {
    return audio_ring.write_pos.load() - audio_ring.read_pos.load();
}
static void set_frequency(uint32_t freq) {
    if (getenv("NBA_LOG_AUDIO")) printf("[audio] set_frequency %u\n", freq);
    audio_ring.sample_rate = freq;
}

// Input comes from JavaScript (keyboard / Gamepad API) via nba_set_input().
struct PortInput {
    std::atomic<uint32_t> buttons{0};
    std::atomic<float> x{0.0f}, y{0.0f};
    std::atomic<bool> connected{false};
};
static PortInput port_input[4];

static bool lockstep_on = false;
static bool lockstep_on_early() { return lockstep_on; }
extern "C" void nba_set_input(int port, uint32_t buttons, float x, float y) {
    if (port < 0 || port > 3 || lockstep_on_early()) return; // online play: inputs come through NetShared
    port_input[port].buttons = buttons;
    port_input[port].x = x;
    port_input[port].y = y;
    port_input[port].connected = true;
}

// Headless testing: NBA_AUTOPRESS="10:8000,14:8000" presses buttons (hex mask) at given seconds for 0.2 s.
static uint16_t autopress_buttons() {
    static const char* spec = getenv("NBA_AUTOPRESS");
    if (!spec) return 0;
    static auto t0 = std::chrono::steady_clock::now();
    double now = std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
    uint16_t mask = 0;
    const char* p = spec;
    while (*p) {
        double t = strtod(p, (char**)&p);
        if (*p == ':') p++;
        unsigned m = (unsigned)strtoul(p, (char**)&p, 16);
        if (now >= t && now < t + 0.2) mask |= m;
        if (*p == ',') p++; else break;
    }
    return mask;
}

// Netplay / extra gamepads: mark a port as unplugged when its player leaves.
extern "C" void nba_set_connected(int port, int connected) {
    if (port < 1 || port > 3) return;
    port_input[port].connected = connected != 0;
    if (!connected) { port_input[port].buttons = 0; port_input[port].x = 0; port_input[port].y = 0; }
}

static void poll_input() {}
static bool get_input(int controller_num, uint16_t* buttons, float* x, float* y) {
    if (controller_num < 0 || controller_num > 3) return false;
    PortInput& p = port_input[controller_num];
    if (controller_num != 0 && !p.connected) return false;
    *buttons = (uint16_t)p.buttons.load() | (controller_num == 0 && !lockstep_on ? autopress_buttons() : 0);
    *x = p.x.load();
    *y = p.y.load();
    if (*buttons && getenv("NBA_LOG_INPUT")) { printf("[input] port %d buttons %04X\n", controller_num, *buttons); fflush(stdout); }
    return true;
}
static void set_rumble(int, bool) {}
static ultramodern::input::connected_device_info_t get_connected_device_info(int controller_num) {
    ultramodern::input::connected_device_info_t info{};
    bool present = controller_num == 0 || (controller_num < 4 && port_input[controller_num].connected);
    info.connected_device = present ? ultramodern::input::Device::Controller : ultramodern::input::Device::None;
    // Port 1 has a Controller Pak for saves.
    // Port 1 has a Controller Pak for saves (in online play it is a blank one kept in memory,
    // identical for every player).
    bool has_pak = controller_num == 0 || (lockstep_on && present); // online: everyone gets one
    info.connected_pak = has_pak ? ultramodern::input::Pak::ControllerPak : ultramodern::input::Pak::None;
    return info;
}

// ---------------------------------------------------------------------------
// Lockstep online play
// ---------------------------------------------------------------------------
// Every player runs the game. Inputs are exchanged per VI frame with a small delay;
// the game advances frame N only once every player's input for frame N is known.
// Shared with JavaScript (web/www/netplay.js) through this struct in wasm memory.
struct NetShared {
    uint32_t active_mask;            // ports in the session
    int32_t local_port;              // this device's port (-1 = scripted test)
    uint32_t delay;                  // input delay in frames
    std::atomic<uint32_t> cur_frame; // frame the game is waiting on / running
    std::atomic<uint32_t> have[4];   // newest frame with input stored, per port
    uint32_t ring[4][256];           // buttons | x << 16 | y << 24, indexed by frame & 255
    std::atomic<uint32_t> hash_frame;
    uint32_t hash_lo, hash_hi;
    std::atomic<uint32_t> stall_ms;  // total time spent waiting for other players
    std::atomic<uint32_t> wait_ms;   // current wait (0 when not waiting)
    std::atomic<uint32_t> fast;      // 1 = don't pace to real time (testing)
    std::atomic<uint32_t> departed;  // ports whose player left
    uint32_t departed_last[4];       // last frame of input received from them
    std::atomic<uint32_t> hold;      // testing: don't run past this frame (0 = off)
};
static NetShared net{};
extern "C" uint32_t nba_net_info() { return (uint32_t)(uintptr_t)&net; }

// Scripted inputs for determinism tests: NBA_NET_SCRIPT="frame:port:hexbuttons,..." (held 6 frames).
static uint32_t scripted_input(uint32_t frame, int port) {
    static const char* spec = getenv("NBA_NET_SCRIPT");
    if (!spec) return 0;
    uint32_t mask = 0;
    const char* p = spec;
    while (*p) {
        uint32_t f = strtoul(p, (char**)&p, 10); if (*p == ':') p++;
        int pt = (int)strtol(p, (char**)&p, 10); if (*p == ':') p++;
        uint32_t m = strtoul(p, (char**)&p, 16);
        if (pt == port && frame >= f && frame < f + 10) mask |= m;
        if (*p == ',') p++; else break;
    }
    return mask;
}

static void net_apply_inputs(uint32_t frame) {
    using clock = std::chrono::steady_clock;
    static clock::time_point base = clock::now();
    static const auto period = std::chrono::nanoseconds(16683350); // NTSC VI rate
    // Optional random slowdowns, to prove timing doesn't change the game (testing).
    static const char* jitter = getenv("NBA_NET_JITTER");
    if (jitter) std::this_thread::sleep_for(std::chrono::microseconds(rand() % atoi(jitter)));
    if (!net.fast.load()) {
        auto target = base + period * frame;
        auto now = clock::now();
        if (now > target + std::chrono::milliseconds(250)) { base = now - period * frame; target = now; } // fell behind: don't rush
        if (target > now) std::this_thread::sleep_until(target);
    }
    net.cur_frame.store(frame);
    while (net.hold.load() && frame > net.hold.load() && !exited) std::this_thread::sleep_for(std::chrono::milliseconds(1));
    auto wait_start = clock::now();
    bool waited = false;
    for (int p = 0; p < 4; p++) {
        if (!(net.active_mask & (1u << p))) continue;
        if (net.local_port < 0) { net.ring[p][frame & 255] = scripted_input(frame, p); continue; }
        while (net.have[p].load() < frame && !exited && !((net.departed.load() >> p) & 1)) {
            waited = true;
            std::this_thread::sleep_for(std::chrono::microseconds(250));
            net.wait_ms.store((uint32_t)std::chrono::duration_cast<std::chrono::milliseconds>(clock::now() - wait_start).count());
        }
    }
    if (waited) {
        uint32_t ms = (uint32_t)std::chrono::duration_cast<std::chrono::milliseconds>(clock::now() - wait_start).count();
        net.stall_ms.fetch_add(ms);
        net.wait_ms.store(0);
        base += clock::now() - wait_start; // keep pacing from where we are
    }
    for (int p = 0; p < 4; p++) {
        if (!(net.active_mask & (1u << p))) continue;
        uint32_t v = net.ring[p][frame & 255];
        if (((net.departed.load() >> p) & 1) && frame > net.departed_last[p]) v = 0;
        port_input[p].buttons.store(v & 0xFFFF);
        port_input[p].x.store((int8_t)(v >> 16) / 80.0f);
        port_input[p].y.store((int8_t)(v >> 24) / 80.0f);
    }
}

static void net_gfx_task(const OSTask* task) {
    stats::gfx_tasks.fetch_add(1);
    gfx::process_display_list((uint32_t)task->t.data_ptr);
}

static void net_present() {
    stats::screen_updates++;
    auto* vregs = ultramodern::renderer::get_vi_regs();
    gfx::set_vi(vregs->VI_WIDTH_REG, vregs->VI_V_START_REG, vregs->VI_Y_SCALE_REG);
    gfx::vi_update(vregs->VI_ORIGIN_REG & 0xFFFFFF);
}

// Every second, fingerprint game memory so players can detect a desync.
static void net_frame_done(uint32_t frame, uint8_t* rdram) {
    if (frame % 60 != 0) return;
    uint64_t h = ultramodern::lockstep::hash_rdram(rdram);
    net.hash_lo = (uint32_t)h; net.hash_hi = (uint32_t)(h >> 32);
    net.hash_frame.store(frame);
    if (getenv("NBA_NET_LOG")) { printf("[hash] %u %016llx\n", frame, (unsigned long long)h); fflush(stdout); }
    if (const char* d = getenv("NBA_NET_DUMP")) {
        if (frame == (uint32_t)atoi(d)) {
            std::string fn = std::string(getenv("NBA_NET_DUMPFILE") ? getenv("NBA_NET_DUMPFILE") : "/tmp/rdram.bin");
            FILE* f = fopen(fn.c_str(), "wb"); fwrite(rdram, 1, 8 * 1024 * 1024, f); fclose(f);
            printf("[dump] %s\n", fn.c_str()); fflush(stdout);
        }
    }
}

static void start_lockstep(uint32_t mask, int local_port, uint32_t delay) {
    net.active_mask = mask | 1;
    net.local_port = local_port;
    net.delay = delay;
    for (int p = 0; p < 4; p++) {
        net.have[p].store(delay); // frames 1..delay start with no buttons pressed
        port_input[p].connected = (net.active_mask >> p) & 1;
    }
    lockstep_on = true;
    static const ultramodern::lockstep::callbacks_t cb{ .apply_inputs = net_apply_inputs, .gfx_task = net_gfx_task, .present = net_present, .frame_done = net_frame_done };
    ultramodern::lockstep::enable(cb);
    printf("[nba] lockstep online play: players %x, this is port %d, delay %u\n", net.active_mask, local_port + 1, delay);
}

static void message_box(const char* msg) { printf("[nba] message: %s\n", msg); fflush(stdout); }
static std::string get_game_thread_name(const OSThread* t) { return "Game Thread " + std::to_string(t->id); }
static void vi_callback() {}
static void gfx_init_callback() {}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
static void init_game(uint8_t* rdram, recomp_context* ctx, gpr entrypoint) {
    recomp::overlays::init_overlays();
    load_overlays(0x1000, (int32_t)entrypoint, 1024 * 1024);
    // The main game code (OVLN block at ROM 0xD6C0, payload 0xD6D0) is copied once by the
    // boot loader to a fixed address. The runtime doesn't track DMAs, so register it here.
    load_overlays(0xD6D0, (int32_t)0x80011C70, 0x12C420);
    recomp::do_rom_read(rdram, entrypoint, 0x10001000, 0x100000);
    ctx->f_odd = &ctx->f0.u32h;
    ctx->mips3_float_mode = false;
    MEM_W(0x80000300, 0) = 1;               // osTvType: NTSC
    MEM_W(0x80000308, 0) = 0xB0000000u;     // osRomBase
    MEM_W(0x8000030C, 0) = 0;               // osResetType: cold
    MEM_W(0x80000318, 0) = 8 * 1024 * 1024; // osMemSize
}

static constexpr size_t rdram_alloc_size = 16 * 1024 * 1024;

extern std::atomic<int> recomp_trace_recv_budget;
extern std::atomic<uint32_t> recomp_yield_count;
extern "C" void nba_trace_report(void) __attribute__((weak));

int nba_run(std::vector<uint8_t> rom, int seconds) {
    if (const char* tr = getenv("NBA_TRACE_RECV")) recomp_trace_recv_budget = atoi(tr);
    if (rom.size() < 0x1000 || rom[0] != 0x80 || rom[1] != 0x37) {
        printf("[nba] not a big-endian .z64 ROM\n");
        return 1;
    }
    recomp::set_rom_contents(std::move(rom));

    recomp::overlays::overlay_section_table_data_t sections{
        .code_sections = section_table,
        .num_code_sections = ARRLEN(section_table),
        .total_num_sections = num_sections,
    };
    recomp::overlays::overlays_by_index_t overlays{
        .table = overlay_sections_by_index,
        .len = ARRLEN(overlay_sections_by_index),
    };
    recomp::overlays::register_overlays(sections, overlays);

    static const recomp::rsp::callbacks_t rsp_callbacks{ .get_rsp_microcode = get_rsp_microcode };
    recomp::rsp::set_callbacks(rsp_callbacks);
    static const ultramodern::rsp::callbacks_t um_rsp{ .init = recomp::rsp::constants_init, .run_task = recomp::rsp::run_task };
    static const ultramodern::renderer::callbacks_t renderer_cb{ .create_render_context = create_render_context };
    static const ultramodern::audio_callbacks_t audio_cb{ .queue_samples = queue_samples, .get_frames_remaining = get_frames_remaining, .set_frequency = set_frequency };
    static const ultramodern::input::callbacks_t input_cb{ .poll_input = poll_input, .get_input = get_input, .set_rumble = set_rumble, .get_connected_device_info = get_connected_device_info };
    static const ultramodern::gfx_callbacks_t gfx_cb{};
    static const ultramodern::events::callbacks_t events_cb{ .vi_callback = vi_callback, .gfx_init_callback = gfx_init_callback };
    static const ultramodern::error_handling::callbacks_t error_cb{ .message_box = message_box };
    static const ultramodern::threads::callbacks_t threads_cb{ .get_game_thread_name = get_game_thread_name };
    ultramodern::set_callbacks(um_rsp, renderer_cb, audio_cb, input_cb, gfx_cb, events_cb, error_cb, threads_cb);

    uint8_t* rdram = (uint8_t*)aligned_alloc(0x10000, rdram_alloc_size);
    if (!rdram) { printf("[nba] failed to allocate RDRAM\n"); return 1; }
    memset(rdram, 0, rdram_alloc_size);
    g_rdram = rdram;

    // Audio clock fallback: when nothing is playing the audio (no browser audio yet because
    // the page hasn't had a click, or headless runs), consume it at the real sample rate.
    // The game paces itself on the audio hardware, so audio must always drain.
    std::thread([]() {
        auto last = std::chrono::steady_clock::now();
        uint32_t last_heartbeat = audio_ring.heartbeat.load();
        auto last_beat_time = last;
        double carry = 0;
        while (true) {
            std::this_thread::sleep_for(std::chrono::milliseconds(5));
            auto now = std::chrono::steady_clock::now();
            double dt = std::chrono::duration<double>(now - last).count();
            last = now;
            uint32_t hb = audio_ring.heartbeat.load();
            if (hb != last_heartbeat) { last_heartbeat = hb; last_beat_time = now; carry = 0; continue; }
            if (now - last_beat_time < std::chrono::milliseconds(100)) continue; // the browser is playing
            carry += dt * audio_ring.sample_rate.load();
            uint32_t n = (uint32_t)carry;
            carry -= n;
            uint32_t r = audio_ring.read_pos.load(), w = audio_ring.write_pos.load();
            if (n > w - r) n = w - r;
            audio_ring.read_pos.store(r + n);
        }
    }).detach();

    std::thread game_thread([rdram]() {
        ultramodern::preinit(rdram, ultramodern::renderer::WindowHandle{});
        recomp_context ctx{};
        init_game(rdram, &ctx, get_entrypoint_address());
        ultramodern::init_saving(rdram);
        game_started = true;
        printf("[nba] entering game entrypoint\n"); fflush(stdout);
        try {
            recomp_entrypoint(rdram, &ctx);
        } catch (ultramodern::thread_terminated&) {}
    });
    game_thread.detach();

    auto start = std::chrono::steady_clock::now();
    uint32_t last_frames = 0;
    // seconds == 0: run until the page is closed, with a status line every 10 s.
    for (int s = 1; (seconds == 0 || s <= seconds) && !exited; s++) {
        std::this_thread::sleep_until(start + std::chrono::seconds(s));
        if (seconds == 0 && s % 10 != 0) continue;
        uint32_t frames = stats::screen_updates.load();
        printf("[nba] t=%2ds  screen updates %5u (+%u)  gfx tasks %5u  audio tasks %5u  yields %u  audio %u Hz, %llu samples, level %llu, buffered %u\n",
               s, frames, frames - last_frames, stats::gfx_tasks.load(), stats::audio_tasks.load(), recomp_yield_count.load(),
               audio_ring.sample_rate.load(), (unsigned long long)stats::audio_samples.load(), (unsigned long long)audio_energy.exchange(0), audio_ring.write_pos.load() - audio_ring.read_pos.load());
        fflush(stdout);
        last_frames = frames;
        if (g_headless) printf("        last frame: %u commands, %u triangles, %u rectangles, %u texture loads\n",
            g_headless->last_cmds.load(), g_headless->last_tris.load(), g_headless->last_rects.load(), g_headless->last_tex.load());
        if (const gfx::Frame* fr = gfx::latest_frame())
            printf("        output frame %u: %u vertices, %u draws, %u states, fb %ux%u, %u textures cached\n",
                fr->frame_number, fr->vertex_count, fr->draw_count, fr->state_count, fr->fb_width, fr->fb_height,
                ((gfx::TexEntry*)(uintptr_t)gfx::shared_info()->tex_table, 0u));
        if (nba_trace_report && getenv("NBA_TRACE_FUNCS")) nba_trace_report();
    }
    return 0;
}

#ifndef NBA_NO_MAIN
int main(int argc, char** argv) {
    if (argc < 2) { printf("usage: nba <decompressed rom> [seconds]\n"); return 1; }
    std::ifstream f(argv[1], std::ios::binary);
    std::vector<uint8_t> rom((std::istreambuf_iterator<char>(f)), std::istreambuf_iterator<char>());
    f.close();
#ifdef __EMSCRIPTEN__
    if (std::string(argv[1]).rfind("/rom", 0) == 0) std::remove(argv[1]); // free the in-memory file copy (web)
#endif
    int seconds = argc > 2 ? atoi(argv[2]) : 10;
    // Online play: nba <rom> <seconds> net <player mask> <local port 0-3> <delay frames> [fast]
    if (argc > 6 && std::string(argv[3]) == "net") {
        start_lockstep((uint32_t)strtoul(argv[4], nullptr, 16), atoi(argv[5]), (uint32_t)atoi(argv[6]));
        if (argc > 7 && std::string(argv[7]) == "fast") net.fast.store(1);
        if (argc > 8) setenv("NBA_NET_SCRIPT", argv[8], 1); // testing: scripted inputs
    } else if (const char* ns = getenv("NBA_NET")) { // tests: NBA_NET="mask,port,delay" (port -1 = scripted inputs)
        unsigned m = 1; int lp = -1; unsigned d = 2;
        sscanf(ns, "%x,%d,%u", &m, &lp, &d);
        start_lockstep(m, lp, d);
        if (getenv("NBA_NET_FAST")) net.fast.store(1);
    }
    int r = nba_run(std::move(rom), seconds);
    printf("[nba] done\n"); fflush(stdout);
    _Exit(r);
}
#endif
