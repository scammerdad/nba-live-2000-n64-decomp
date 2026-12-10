// F3DEX2 + RDP front end.
//
// Walks the game's display lists (as the RSP microcode would), transforms and
// lights vertices, emulates texture memory (TMEM) and decodes textures, and
// tracks RDP render state. The output is a frame of triangles + draw commands
// + render states in shared memory (gfx_frame.h) that the WebGPU back end in
// JavaScript draws.
#include "gfx_frame.h"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <unordered_map>
#include <vector>

#define XXH_INLINE_ALL
#include "xxhash.h"

namespace gfx {

static uint8_t* rdram = nullptr;
static constexpr uint32_t rdram_mask = 0xFFFFFF;

static inline uint32_t rd32(uint32_t a) { return *(uint32_t*)(rdram + (a & rdram_mask & ~3u)); }
static inline uint16_t rd16(uint32_t a) { return *(uint16_t*)(rdram + ((a ^ 2) & rdram_mask & ~1u)); }
static inline uint8_t rd8(uint32_t a) { return rdram[(a ^ 3) & rdram_mask]; }

// ---------------------------------------------------------------------------
// Shared frame storage
// ---------------------------------------------------------------------------
struct FrameStore {
    Frame frame;
    std::vector<Vertex> vertices;
    std::vector<DrawCmd> draws;
    std::vector<State> states;
};
static FrameStore stores[3];
static SharedInfo shared;
static TexEntry tex_table[max_textures];
static uint32_t building = 0; // index of the frame being built

// ---------------------------------------------------------------------------
// Texture cache
// ---------------------------------------------------------------------------
static std::unordered_map<uint64_t, uint32_t> tex_by_hash;
static std::unordered_map<uint64_t, uint32_t> tex_by_tmem; // raw TMEM + tile params -> id (skips decoding)
static uint32_t next_tex_id = 1;
static size_t tex_bytes = 0;
struct PendingFree { void* ptr; uint32_t frame; };
static std::vector<PendingFree> pending_frees;
static uint32_t frame_counter = 0;
static bool dump_draws = false;
static bool dump_tex = false;
static bool flush_pending = false;
static uint32_t tex_epoch = 0;

static void flush_textures() {
    // Old pixel data is freed a few frames later, once JavaScript can no longer be reading it.
    for (uint32_t i = 1; i < next_tex_id; i++) {
        if (tex_table[i].data) pending_frees.push_back({ (void*)(uintptr_t)tex_table[i].data, frame_counter });
        tex_table[i].data = 0;
    }
    tex_by_hash.clear();
    tex_by_tmem.clear();
    next_tex_id = 1;
    tex_bytes = 0;
    flush_pending = false;
    tex_epoch++;
    shared.tex_epoch.store(tex_epoch);
    if (getenv("NBA_LOG_TEX")) printf("[tex] cache emptied at frame %u\n", frame_counter);
}

static uint32_t add_texture(const uint32_t* rgba, uint32_t w, uint32_t h) {
    uint64_t hash = XXH3_64bits(rgba, (size_t)w * h * 4) ^ ((uint64_t)w << 48) ^ ((uint64_t)h << 32);
    auto it = tex_by_hash.find(hash);
    if (it != tex_by_hash.end()) return it->second;

    // Cache full: empty it at the start of the next frame (never in the middle of one, which
    // would invalidate textures this frame already uses). Until then, keep adding.
    if (next_tex_id >= max_textures * 3 / 4 || tex_bytes > (96u << 20)) flush_pending = true;
    if (next_tex_id >= max_textures) return 0;
    uint32_t id = next_tex_id++;
    size_t bytes = (size_t)w * h * 4;
    if (const char* dir = getenv("NBA_DUMP_ALLTEX")) if (w >= 64 && h >= 16) {
        char fn[256]; snprintf(fn, sizeof fn, "%s/h%016llx_%ux%u.rgba", dir, (unsigned long long)hash, w, h);
        if (FILE* fo = fopen(fn, "wb")) { fwrite(rgba, 1, bytes, fo); fclose(fo); }
    }
    void* data = malloc(bytes);
    if (!data) return 0; // out of memory: draw untextured rather than crash
    memcpy(data, rgba, bytes);
    tex_table[id].width = w;
    tex_table[id].height = h;
    tex_table[id].gen++;
    tex_table[id].data = (uint32_t)(uintptr_t)data;
    tex_bytes += bytes;
    tex_by_hash[hash] = id;
    return id;
}

// ---------------------------------------------------------------------------
// RSP state
// ---------------------------------------------------------------------------
struct Mat { float m[4][4]; };

static Mat mul(const Mat& a, const Mat& b) {
    Mat r;
    for (int i = 0; i < 4; i++)
        for (int j = 0; j < 4; j++)
            r.m[i][j] = a.m[i][0] * b.m[0][j] + a.m[i][1] * b.m[1][j] + a.m[i][2] * b.m[2][j] + a.m[i][3] * b.m[3][j];
    return r;
}

static Mat load_matrix(uint32_t addr) {
    Mat r;
    for (int i = 0; i < 4; i++)
        for (int j = 0; j < 4; j++) {
            int16_t hi = (int16_t)rd16(addr + (i * 4 + j) * 2);
            uint16_t lo = rd16(addr + 32 + (i * 4 + j) * 2);
            r.m[i][j] = (float)hi + (float)lo / 65536.0f;
        }
    return r;
}

struct Light { float col[3]; float dir[3]; };

struct ProcVertex {
    float x, y, z, w;     // clip space (N64)
    float r, g, b, a;
    float s, t;
};

static struct {
    uint32_t segments[16];
    Mat modelview[32];
    int mv_depth;
    Mat projection;
    Mat mvp;
    bool mvp_dirty;
    uint32_t geometry_mode;
    float vp_scale[3], vp_trans[3];
    Light lights[8];
    int num_lights;
    float lookat[2][3];
    int16_t fog_mult, fog_offset;
    ProcVertex vtx[64];
    // G_TEXTURE
    float tex_sc, tex_tc;
    int tex_tile;
    bool tex_on;
    uint32_t rdphalf_1;
} rsp;

// ---------------------------------------------------------------------------
// RDP state
// ---------------------------------------------------------------------------
struct Tile {
    uint32_t fmt, siz, line, tmem, palette;
    uint32_t cmt, maskt, shiftt, cms, masks, shifts;
    uint32_t uls, ult, lrs, lrt; // 10.2
};

static struct {
    uint32_t othermode_h, othermode_l;
    uint32_t combine_w0, combine_w1;
    float prim[4], env[4], fog[4], blend[4];
    float prim_lod_frac;
    uint32_t fill_color;
    uint32_t cimg_addr, cimg_width, cimg_siz;
    uint32_t zimg_addr;
    uint32_t timg_addr, timg_fmt, timg_siz, timg_width;
    Tile tiles[8];
    uint8_t tmem[4096];
    uint32_t tmem_gen;
    float scissor[4]; // pixels
} rdp;

// Texture decode memo per tile: avoid re-decoding when nothing changed.
struct TileMemo { uint32_t tmem_gen; uint64_t params; uint32_t id; };
static TileMemo tile_memo[8];

static uint32_t main_width = 0;     // width of the color image that is displayed
static float fb_w = 320, fb_h = 240;
// Widescreen: the output image is 4/3 wider than the N64 framebuffer. Everything is moved
// right by `wide_off` so the original picture sits in the middle; 3D scenes simply show
// what lies beyond the old left/right edges, and 2D menus stay centered.
static bool widescreen = false;
static float out_w = 320, wide_off = 0;
static void update_out_size() {
    out_w = widescreen ? floorf(fb_w * 4.0f / 3.0f + 0.5f) : fb_w;
    wide_off = (out_w - fb_w) * 0.5f;
}
static float vi_height = 0;         // displayed framebuffer height from VI registers
static bool drawing_to_main = false;

static inline float u8f(uint32_t v) { return (float)(v & 0xFF) / 255.0f; }
static void unpack_rgba(uint32_t c, float out[4]) {
    out[0] = u8f(c >> 24); out[1] = u8f(c >> 16); out[2] = u8f(c >> 8); out[3] = u8f(c);
}

static inline uint32_t seg_addr(uint32_t a) {
    return (rsp.segments[(a >> 24) & 0xF] + (a & 0xFFFFFF)) & rdram_mask;
}

// ---------------------------------------------------------------------------
// Texture memory loads
// ---------------------------------------------------------------------------
static void load_block(uint32_t tile_index, uint32_t uls, uint32_t ult, uint32_t lrs, uint32_t dxt) {
    Tile& t = rdp.tiles[tile_index];
    uint32_t count = lrs - uls + 1;
    uint32_t base = t.tmem * 8;
    uint32_t siz = rdp.timg_siz;
    uint32_t src_bpp_bits = 4u << siz;
    uint32_t src = rdp.timg_addr + ((ult * rdp.timg_width + uls) * src_bpp_bits) / 8;
    if (siz == 3) {
        // 32-bit: RG goes to the low half of TMEM, BA to the high half.
        for (uint32_t j = 0; j < count; j++) {
            uint32_t word = (j * 2) / 8;
            bool odd = ((word * dxt) >> 11) & 1;
            uint32_t dst = (base + j * 2) & 0x7FF;
            if (odd) dst ^= 4;
            rdp.tmem[dst] = rd8(src + j * 4 + 0);
            rdp.tmem[dst + 1] = rd8(src + j * 4 + 1);
            rdp.tmem[0x800 + dst] = rd8(src + j * 4 + 2);
            rdp.tmem[0x800 + dst + 1] = rd8(src + j * 4 + 3);
        }
    } else {
        uint32_t bytes = (count * src_bpp_bits + 7) / 8;
        bytes = (bytes + 7) & ~7u;
        for (uint32_t k = 0; k < bytes; k++) {
            uint32_t word = k / 8;
            bool odd = ((word * dxt) >> 11) & 1;
            uint32_t dst = (base + k);
            if (odd) dst ^= 4;
            rdp.tmem[dst & 0xFFF] = rd8(src + k);
        }
    }
    rdp.tmem_gen++;
}

static void load_tile(uint32_t tile_index, uint32_t uls, uint32_t ult, uint32_t lrs, uint32_t lrt) {
    Tile& t = rdp.tiles[tile_index];
    uint32_t x0 = uls >> 2, y0 = ult >> 2, x1 = lrs >> 2, y1 = lrt >> 2;
    uint32_t w = x1 - x0 + 1, h = y1 - y0 + 1;
    uint32_t base = t.tmem * 8;
    uint32_t siz = rdp.timg_siz;
    uint32_t bpp_bits = 4u << siz;
    for (uint32_t r = 0; r < h; r++) {
        uint32_t src_row = rdp.timg_addr + (((y0 + r) * rdp.timg_width + x0) * bpp_bits) / 8;
        uint32_t dst_row = base + r * t.line * 8;
        uint32_t odd = (r & 1) ? 4 : 0;
        if (siz == 3) {
            for (uint32_t c = 0; c < w; c++) {
                uint32_t dst = ((dst_row + c * 2) & 0x7FF) ^ odd;
                rdp.tmem[dst] = rd8(src_row + c * 4 + 0);
                rdp.tmem[dst + 1] = rd8(src_row + c * 4 + 1);
                rdp.tmem[0x800 + dst] = rd8(src_row + c * 4 + 2);
                rdp.tmem[0x800 + dst + 1] = rd8(src_row + c * 4 + 3);
            }
        } else {
            uint32_t row_bytes = (w * bpp_bits + 7) / 8;
            for (uint32_t k = 0; k < row_bytes; k++) {
                rdp.tmem[((dst_row + k) ^ odd) & 0xFFF] = rd8(src_row + k);
            }
        }
    }
    rdp.tmem_gen++;
}

static void load_tlut(uint32_t tile_index, uint32_t uls, uint32_t lrs) {
    Tile& t = rdp.tiles[tile_index];
    uint32_t count = ((lrs - uls) >> 2) + 1;
    uint32_t src = rdp.timg_addr + (uls >> 2) * 2;
    for (uint32_t i = 0; i < count && i < 256; i++) {
        uint32_t dst = (t.tmem * 8 + i * 8) & 0xFFF;
        uint8_t hi = rd8(src + i * 2), lo = rd8(src + i * 2 + 1);
        for (int q = 0; q < 4; q++) { rdp.tmem[(dst + q * 2) & 0xFFF] = hi; rdp.tmem[(dst + q * 2 + 1) & 0xFFF] = lo; }
    }
    rdp.tmem_gen++;
}

// ---------------------------------------------------------------------------
// Texture decode
// ---------------------------------------------------------------------------
static inline uint32_t pack(uint32_t r, uint32_t g, uint32_t b, uint32_t a) {
    return r | (g << 8) | (b << 16) | (a << 24); // RGBA8 in memory order (little endian)
}
static inline uint32_t rgba16(uint16_t v) {
    uint32_t r = (v >> 11) & 31, g = (v >> 6) & 31, b = (v >> 1) & 31;
    return pack((r << 3) | (r >> 2), (g << 3) | (g >> 2), (b << 3) | (b >> 2), (v & 1) ? 255 : 0);
}
static inline uint32_t ia16(uint16_t v) {
    uint32_t i = v >> 8, a = v & 0xFF;
    return pack(i, i, i, a);
}

static uint32_t tlut_lookup(uint32_t index) {
    uint32_t addr = 0x800 + (index & 0xFF) * 8;
    uint16_t v = (rdp.tmem[addr] << 8) | rdp.tmem[addr + 1];
    uint32_t tlut_type = (rdp.othermode_h >> 14) & 3;
    return (tlut_type == 3) ? ia16(v) : rgba16(v);
}

static std::vector<uint32_t> decode_buf;

// ---------------------------------------------------------------------------
// Extra ad boards. The scorer's-table board scrolls through a vertical strip of ads
// (80 x 24 texels each, 8-bit with a palette, stored upside down). Each frame the game
// loads an 80 x 24 window of that strip. To add boards without removing any, the window
// is rebuilt from a longer "virtual" strip: the real ads followed by the extra ones.
// The game's own scroll position drives it, so transitions scroll smoothly.
// ---------------------------------------------------------------------------
static constexpr int board_w = 80, board_h = 24, max_extra_boards = 4;
static uint32_t extra_boards[max_extra_boards][board_w * board_h]; // RGBA, already upside down
static int num_extra_boards = 0;
// Every board on screen reads the same strip at its own scroll position; each is tracked by
// how close its position is to where a board was last frame.
static uint32_t strip_min = 0xFFFFFFFF, strip_max = 0;
static bool strip_learned = false;
struct BoardSlot { uint32_t last_o = 0, cycle = 0, seen_frame = 0; bool used = false; };
static BoardSlot board_slots[4];

static bool is_board_window(const Tile& t, uint32_t tile_w, uint32_t tile_h) {
    return num_extra_boards > 0 && t.fmt == 2 && t.siz == 1 && t.line == 10 && tile_w == board_w && tile_h == board_h;
}

static uint32_t tlut_lookup(uint32_t index);
// Fill decode_buf (w x h) with the window of the virtual strip. Returns false to use the normal path.
static bool compose_board(uint32_t w, uint32_t h) {
    uint32_t addr = rdp.timg_addr;
    if (strip_min != 0xFFFFFFFF && (addr + 64 * board_w * board_h < strip_min || addr > strip_max + 64 * board_w * board_h)) {
        // A different strip (new arena/game): start learning again.
        strip_min = 0xFFFFFFFF; strip_max = 0; strip_learned = false;
        for (auto& s : board_slots) s = BoardSlot{};
    }
    strip_min = std::min(strip_min, addr);
    strip_max = std::max(strip_max, addr);
    if ((addr - strip_min) % board_w) return false;
    uint32_t o = (addr - strip_min) / board_w;                 // scroll position in rows
    uint32_t real_ads = (strip_max - strip_min) / board_w / board_h + 1;
    // Which board is this? Boards only scroll forward around the loop of real ads, so match
    // the board whose last position is a short step behind this one (wrapping at the end).
    uint32_t loop = real_ads * board_h;
    BoardSlot* slot = nullptr;
    uint32_t best = 0xFFFFFFFF;
    for (auto& s : board_slots) {
        if (!s.used || s.seen_frame == frame_counter) continue;
        uint32_t d = (o + loop - (s.last_o % loop)) % loop;
        if (d < best) { best = d; slot = &s; }
    }
    if (best > 2 * board_h) slot = nullptr;
    bool wrapped = slot && o < slot->last_o && real_ads >= 3;
    if (!slot) { for (auto& s : board_slots) if (!s.used) { s.used = true; s.last_o = o; slot = &s; break; } }
    if (!slot) return false;
    if (wrapped) { slot->cycle++; strip_learned = true; }
    slot->last_o = o;
    slot->seen_frame = frame_counter;
    if (!strip_learned) return false;
    // Virtual strip: the real ads, then the extra ones. Each pass of the game's strip moves
    // the starting ad forward by real_ads, so over a few passes every ad shows, old and new.
    uint32_t total_ads = real_ads + num_extra_boards;
    uint32_t ad = o / board_h, frac = o % board_h;
    uint32_t vad = (uint32_t)(((uint64_t)slot->cycle * real_ads + ad) % total_ads);
    if (getenv("NBA_LOG_BOARDS") && frame_counter % 30 == 0) printf("[boards] f%u slot %d o %u ads %u vad %u cycle %u%s\n", frame_counter, (int)(slot - board_slots), o, real_ads, vad, slot->cycle, vad >= real_ads ? " EXTRA" : "");
    decode_buf.resize((size_t)w * h);
    for (uint32_t y = 0; y < h; y++) {
        uint32_t p = frac + y;
        uint32_t j = (vad + p / board_h) % total_ads, row = p % board_h;
        for (uint32_t x = 0; x < w; x++) {
            uint32_t c = (j < real_ads) ? tlut_lookup(rd8(strip_min + (j * board_h + row) * board_w + (x % board_w)))
                                        : extra_boards[j - real_ads][row * board_w + (x % board_w)];
            decode_buf[y * w + x] = c;
        }
    }
    return true;
}

// Returns texture id for the given tile, and fills in its size/limits.
static uint32_t texture_for_tile(int ti, float size_out[4]) {
    Tile& t = rdp.tiles[ti];
    uint32_t tile_w = ((t.lrs - t.uls) >> 2) + 1;
    uint32_t tile_h = ((t.lrt - t.ult) >> 2) + 1;
    if ((int32_t)(t.lrs - t.uls) < 0) tile_w = 1;
    if ((int32_t)(t.lrt - t.ult) < 0) tile_h = 1;
    uint32_t w = t.masks ? (1u << t.masks) : tile_w;
    uint32_t h = t.maskt ? (1u << t.maskt) : tile_h;
    // A wrap mask wider than the data in TMEM only repeats beyond the loaded rows: decode
    // just what is there. (Decoding e.g. 1024 texels of a 17-texel strip pulled in unrelated
    // TMEM bytes, so every load looked like a new texture and the cache thrashed.)
    {
        uint32_t texels_per_row = t.line ? (t.line * 8 * 2) >> t.siz : 0; // 4-bit: line*16 ... 32-bit: line*4 (split halves)
        if (t.siz == 3) texels_per_row = t.line * 4;
        if (t.masks && texels_per_row && w > std::max(tile_w, texels_per_row)) w = std::max(tile_w, texels_per_row);
        uint32_t row_bytes = t.line * 8;
        uint32_t rows = row_bytes ? (4096 - std::min<uint32_t>(t.tmem * 8, 4095)) / row_bytes : 0;
        if (t.siz == 3 || (rdp.othermode_h >> 14 & 3) >= 2) rows /= 2; // upper half holds the palette / high bits
        if (t.maskt && rows && h > std::max(tile_h, rows)) h = std::max(tile_h, rows);
    }
    w = std::min<uint32_t>(std::max<uint32_t>(w, 1), 1024);
    h = std::min<uint32_t>(std::max<uint32_t>(h, 1), 1024);
    size_out[0] = (float)w; size_out[1] = (float)h;
    size_out[2] = (float)(tile_w - 1); size_out[3] = (float)(tile_h - 1);

    uint32_t tlut = (rdp.othermode_h >> 14) & 3;
    uint64_t params = ((uint64_t)t.fmt) | ((uint64_t)t.siz << 3) | ((uint64_t)t.line << 5) | ((uint64_t)t.tmem << 14)
        | ((uint64_t)t.palette << 23) | ((uint64_t)w << 27) | ((uint64_t)h << 38) | ((uint64_t)tlut << 49);
    if (dump_tex && w == 80 && h == 25) printf("[board] f%u tile %d fmt %u siz %u line %u tmem %u pal %u uls %u ult %u lrs %u lrt %u timg %06X tw %u tlut %u cms %u cmt %u\n", frame_counter, ti, t.fmt, t.siz, t.line, t.tmem, t.palette, t.uls, t.ult, t.lrs, t.lrt, rdp.timg_addr, rdp.timg_width, tlut, t.cms, t.cmt);
    if (is_board_window(t, tile_w, tile_h) && compose_board(w, h)) {
        tile_memo[ti].id = 0; // depends on the scroll position, not just TMEM
        return add_texture(decode_buf.data(), w, h);
    }
    TileMemo& memo = tile_memo[ti];
    if (memo.id && memo.tmem_gen == rdp.tmem_gen && memo.params == params) return memo.id;
    // Same TMEM contents and tile setup as something decoded before? (Common: the game reloads
    // the same textures every frame, and replays / crowded scenes load many.)
    uint64_t raw_key = XXH3_64bits(rdp.tmem, sizeof(rdp.tmem)) ^ (params * 0x9E3779B97F4A7C15ull) ^ ((uint64_t)tile_h << 60) ^ ((uint64_t)tile_w << 52);
    if (auto it = tex_by_tmem.find(raw_key); it != tex_by_tmem.end()) {
        memo = { rdp.tmem_gen, params, it->second };
        return it->second;
    }

    decode_buf.resize((size_t)w * h);
    uint32_t base = t.tmem * 8;
    uint32_t stride = t.line * 8;
    bool use_tlut = tlut >= 2 && t.siz <= 1;
    for (uint32_t y = 0; y < h; y++) {
        uint32_t row = base + y * stride;
        uint32_t odd = (y & 1) ? 4 : 0;
        for (uint32_t x = 0; x < w; x++) {
            uint32_t c = 0;
            switch (t.siz) {
                case 0: { // 4-bit
                    uint8_t b = rdp.tmem[((row + x / 2) ^ odd) & 0xFFF];
                    uint32_t n = (x & 1) ? (b & 0xF) : (b >> 4);
                    if (use_tlut) c = tlut_lookup((t.palette << 4) | n);
                    else if (t.fmt == 3) { uint32_t i = ((n >> 1) * 255) / 7; c = pack(i, i, i, (n & 1) ? 255 : 0); }
                    else { uint32_t i = n * 17; c = pack(i, i, i, i); }
                    break;
                }
                case 1: { // 8-bit
                    uint8_t b = rdp.tmem[((row + x) ^ odd) & 0xFFF];
                    if (use_tlut) c = tlut_lookup(b);
                    else if (t.fmt == 3) { uint32_t i = (b >> 4) * 17, a = (b & 0xF) * 17; c = pack(i, i, i, a); }
                    else c = pack(b, b, b, b);
                    break;
                }
                case 2: { // 16-bit
                    uint32_t a = ((row + x * 2) ^ odd) & 0xFFF;
                    uint16_t v = (rdp.tmem[a] << 8) | rdp.tmem[(a + 1) & 0xFFF];
                    c = (t.fmt == 3) ? ia16(v) : rgba16(v);
                    break;
                }
                case 3: { // 32-bit
                    uint32_t a = ((row + x * 2) ^ odd) & 0x7FF;
                    c = pack(rdp.tmem[a], rdp.tmem[a + 1], rdp.tmem[0x800 + a], rdp.tmem[0x800 + a + 1]);
                    break;
                }
            }
            decode_buf[y * w + x] = c;
        }
    }
    uint32_t before = next_tex_id;
    uint32_t id = add_texture(decode_buf.data(), w, h);
    if (id) tex_by_tmem[raw_key] = id;
    if (dump_tex && next_tex_id != before) printf("[newtex] f%u id %u %ux%u fmt %u siz %u tmem %u line %u pal %u masks %u/%u tile %ux%u cimg %06X timg %06X\n", frame_counter, id, w, h, t.fmt, t.siz, t.tmem, t.line, t.palette, t.masks, t.maskt, tile_w, tile_h, rdp.cimg_addr, rdp.timg_addr);
    memo = { rdp.tmem_gen, params, id };
    return id;
}

static float shift_scale(uint32_t shift) {
    if (shift == 0) return 1.0f;
    if (shift <= 10) return 1.0f / (float)(1u << shift);
    return (float)(1u << (16 - shift));
}

// ---------------------------------------------------------------------------
// Frame building
// ---------------------------------------------------------------------------
static FrameStore& cur() { return stores[building]; }
static std::unordered_map<uint64_t, uint32_t> state_index;
static bool frame_open = false;

static void begin_frame() {
    // Choose a buffer that JavaScript is neither reading nor about to read.
    uint32_t latest = shared.latest.load();
    uint32_t reading = shared.reading.load();
    for (uint32_t i = 0; i < 3; i++) {
        if (i != latest && i != reading) { building = i; break; }
    }
    FrameStore& f = cur();
    if (flush_pending) {
        flush_textures();
        for (auto& m : tile_memo) m.id = 0;
    }
    f.frame.tex_epoch = tex_epoch;
    f.vertices.clear();
    f.draws.clear();
    f.states.clear();
    state_index.clear();
    f.frame.clear_color = 0;
    frame_open = true;
}

static uint32_t cycle_type() { return (rdp.othermode_h >> 20) & 3; }

static void decode_combiner(uint32_t out[4]) {
    uint32_t w0 = rdp.combine_w0, w1 = rdp.combine_w1;
    uint32_t a0 = (w0 >> 20) & 0xF, c0 = (w0 >> 15) & 0x1F, Aa0 = (w0 >> 12) & 7, Ac0 = (w0 >> 9) & 7;
    uint32_t a1 = (w0 >> 5) & 0xF, c1 = w0 & 0x1F;
    uint32_t b0 = (w1 >> 28) & 0xF, b1 = (w1 >> 24) & 0xF, Aa1 = (w1 >> 21) & 7, Ac1 = (w1 >> 18) & 7;
    uint32_t d0 = (w1 >> 15) & 7, Ab0 = (w1 >> 12) & 7, Ad0 = (w1 >> 9) & 7;
    uint32_t d1 = (w1 >> 6) & 7, Ab1 = (w1 >> 3) & 7, Ad1 = w1 & 7;
    out[0] = a0 | (b0 << 8) | (c0 << 16) | (d0 << 24);
    out[1] = a1 | (b1 << 8) | (c1 << 16) | (d1 << 24);
    out[2] = Aa0 | (Ab0 << 8) | (Ac0 << 16) | (Ad0 << 24);
    out[3] = Aa1 | (Ab1 << 8) | (Ac1 << 16) | (Ad1 << 24);
}

static uint32_t current_pipeline(bool is_rect) {
    uint32_t l = rdp.othermode_l;
    uint32_t ct = cycle_type();
    uint32_t key = 0;
    bool force_bl = l & 0x4000;
    // final blender cycle: cycle 1 bits in 2-cycle mode, cycle 0 bits otherwise
    uint32_t p, a, m, b;
    if (ct == 1) { p = (l >> 28) & 3; a = (l >> 24) & 3; m = (l >> 20) & 3; b = (l >> 16) & 3; }
    else { p = (l >> 30) & 3; a = (l >> 26) & 3; m = (l >> 22) & 3; b = (l >> 18) & 3; }
    if (ct <= 1 && force_bl && p == 0 && a == 0 && m == 1) {
        if (b == 0) key |= PIPE_BLEND;
        else if (b == 2) key |= PIPE_ADD;
    }
    // CVG_X_ALPHA: texture alpha becomes coverage, so transparent texels aren't drawn.
    // Surfaces that write depth get an alpha test (see prepare_draw); others blend,
    // which also approximates the hardware's antialiased edges.
    if (ct <= 1 && !(key & (PIPE_BLEND | PIPE_ADD)) && (l & 0x1000) && !(l & 0x20)) key |= PIPE_BLEND;
    if (!is_rect && ct <= 1) {
        if (l & 0x10) key |= PIPE_DEPTH_TEST;
        if (l & 0x20) key |= PIPE_DEPTH_WRITE;
        if (((l >> 10) & 3) == 3) key |= PIPE_DECAL;
    }
    return key;
}

static void fill_tile_state(State& s, int slot, int tile_index, uint32_t* tex_id) {
    Tile& t = rdp.tiles[tile_index & 7];
    float size[4];
    *tex_id = texture_for_tile(tile_index & 7, size);
    s.tex_ul_shift[slot][0] = (float)t.uls / 4.0f;
    s.tex_ul_shift[slot][1] = (float)t.ult / 4.0f;
    s.tex_ul_shift[slot][2] = shift_scale(t.shifts);
    s.tex_ul_shift[slot][3] = shift_scale(t.shiftt);
    memcpy(s.tex_size[slot], size, sizeof(size));
    s.tex_mode[slot][0] = (t.cms & 2) || t.masks == 0;
    s.tex_mode[slot][1] = (t.cmt & 2) || t.maskt == 0;
    s.tex_mode[slot][2] = (t.cms & 1) && t.masks != 0;
    s.tex_mode[slot][3] = (t.cmt & 1) && t.maskt != 0;
}

// Build the state for the next primitive and start a new draw if anything changed.
static bool rdp_dirty = true; // any render state changed since the last prepare_draw
static struct { bool is_rect, textured; int tile; uint32_t extra, ovr; size_t draw; } last_prep;

static void prepare_draw(bool is_rect, bool textured, int tile, uint32_t extra_flags, uint32_t pipeline_override = 0xFFFFFFFF) {
    if (!frame_open) { begin_frame(); rdp_dirty = true; }
    {
        FrameStore& f = cur();
        if (!rdp_dirty && last_prep.is_rect == is_rect && last_prep.textured == textured && last_prep.tile == tile &&
            last_prep.extra == extra_flags && last_prep.ovr == pipeline_override && !f.draws.empty() &&
            last_prep.draw == f.draws.size() - 1 && f.draws.back().first_vertex + f.draws.back().vertex_count == f.vertices.size())
            return;
    }
    rdp_dirty = false;
    last_prep = { is_rect, textured, tile, extra_flags, pipeline_override, (size_t)-1 };
    State s;
    memset(&s, 0, sizeof(s));
    decode_combiner(s.cc);
    memcpy(s.prim, rdp.prim, sizeof(s.prim));
    memcpy(s.env, rdp.env, sizeof(s.env));
    memcpy(s.fog, rdp.fog, sizeof(s.fog));
    memcpy(s.blend, rdp.blend, sizeof(s.blend));
    s.misc[0] = rdp.prim_lod_frac;
    uint32_t ct = cycle_type();
    uint32_t flags = extra_flags;
    if (ct == 1) flags |= STATE_TWO_CYCLE;
    uint32_t l = rdp.othermode_l;
    if ((l & 3) == 1) { flags |= STATE_ALPHA_TEST; s.misc[2] = std::max(rdp.blend[3], 1.0f / 255.0f); }
    else if ((l & 0x1000) && (l & 0x20)) { flags |= STATE_ALPHA_TEST; s.misc[2] = 0.5f; }
    if (ct == 1 && ((l >> 30) & 3) == 3 && ((l >> 26) & 3) == 2) flags |= STATE_FOG_BLEND;
    if (((rdp.othermode_h >> 12) & 3) >= 2 && ct != 2) flags |= STATE_BILINEAR;
    uint32_t tex0 = 0, tex1 = 0;
    if (textured) {
        flags |= STATE_TEX0 | STATE_TEX1;
        fill_tile_state(s, 0, tile, &tex0);
        fill_tile_state(s, 1, tile + 1, &tex1);
    }
    s.flags[0] = flags;
    s.flags[1] = rdp.othermode_l; // for debugging; not used by the shader
    s.flags[2] = rdp.othermode_h;

    uint64_t h = XXH3_64bits(&s, sizeof(s));
    uint32_t si;
    auto it = state_index.find(h);
    FrameStore& f = cur();
    if (it != state_index.end()) si = it->second;
    else {
        if (f.states.size() >= max_states) return;
        si = (uint32_t)f.states.size();
        f.states.push_back(s);
        state_index[h] = si;
    }
    uint32_t pipe = (pipeline_override != 0xFFFFFFFF) ? pipeline_override : current_pipeline(is_rect);
    float sx0 = rdp.scissor[0] + wide_off, sx1 = rdp.scissor[2] + wide_off;
    // Widescreen: a scissor covering (nearly) the whole picture opens up to the full width for 3D.
    if (widescreen && !is_rect && rdp.scissor[2] - rdp.scissor[0] >= fb_w * 0.85f) { sx0 = 0; sx1 = out_w; }
    uint32_t sc[4] = { (uint32_t)std::max(0.0f, sx0), (uint32_t)std::max(0.0f, rdp.scissor[1]),
                       (uint32_t)std::max(0.0f, sx1), (uint32_t)std::max(0.0f, rdp.scissor[3]) };
    if (!f.draws.empty()) {
        DrawCmd& d = f.draws.back();
        if (d.kind == DRAW_TRIS && d.state == si && d.pipeline == pipe && d.tex0 == tex0 && d.tex1 == tex1 &&
            memcmp(d.scissor, sc, sizeof(sc)) == 0 && d.first_vertex + d.vertex_count == f.vertices.size())
        { last_prep.draw = f.draws.size() - 1; return; } // continue the current draw
    }
    if (f.draws.size() >= max_draws) return;
    if (dump_draws) printf("[draw %zu] %s tex=%d tile=%d pipe=%x flags=%x oml=%08X omh=%08X cc=%06X:%08X prim=%.2f,%.2f,%.2f,%.2f env=%.2f,%.2f,%.2f,%.2f sc=%u,%u,%u,%u cimg=%06X\n",
        f.draws.size(), is_rect ? "RECT" : "TRI", (int)textured, tile, pipe, flags, rdp.othermode_l, rdp.othermode_h, rdp.combine_w0, rdp.combine_w1,
        rdp.prim[0], rdp.prim[1], rdp.prim[2], rdp.prim[3], rdp.env[0], rdp.env[1], rdp.env[2], rdp.env[3], sc[0], sc[1], sc[2], sc[3], rdp.cimg_addr);
    if (dump_draws && textured && getenv("NBA_DUMP_TEXDIR")) {
        for (uint32_t id : { tex0 }) if (id && tex_table[id].data) {
            char fn[256]; snprintf(fn, sizeof fn, "%s/t%05u_%ux%u.rgba", getenv("NBA_DUMP_TEXDIR"), id, tex_table[id].width, tex_table[id].height);
            if (FILE* fp = fopen(fn, "rb")) fclose(fp);
            else if (FILE* fo = fopen(fn, "wb")) { fwrite((void*)(uintptr_t)tex_table[id].data, 1, tex_table[id].width * tex_table[id].height * 4, fo); fclose(fo); }
        }
        printf("   tex0 id %u\n", tex0);
    }
    if (dump_draws && textured) { Tile& tt = rdp.tiles[tile & 7]; printf("   tile fmt %u siz %u cms %u cmt %u masks %u maskt %u shifts %u uls %.2f lrs %.2f ult %.2f lrt %.2f size %.0fx%.0f lim %.0f,%.0f\n", tt.fmt, tt.siz, tt.cms, tt.cmt, tt.masks, tt.maskt, tt.shifts, tt.uls/4.0, tt.lrs/4.0, tt.ult/4.0, tt.lrt/4.0, s.tex_size[0][0], s.tex_size[0][1], s.tex_size[0][2], s.tex_size[0][3]); }
    DrawCmd d{};
    d.kind = DRAW_TRIS;
    d.first_vertex = (uint32_t)f.vertices.size();
    d.vertex_count = 0;
    d.state = si;
    d.pipeline = pipe;
    d.tex0 = tex0; d.tex1 = tex1;
    memcpy(d.scissor, sc, sizeof(sc));
    f.draws.push_back(d);
    last_prep.draw = f.draws.size() - 1;
}

static void emit_vertex(const Vertex& v) {
    FrameStore& f = cur();
    if (f.vertices.size() >= max_vertices || f.draws.empty()) return;
    f.vertices.push_back(v);
    f.draws.back().vertex_count++;
}

// Map an N64 clip-space vertex to WebGPU clip space using the current viewport.
static Vertex to_output(const ProcVertex& p) {
    Vertex v;
    float w = p.w;
    float hx = out_w * 0.5f, hy = fb_h * 0.5f;
    // screen = ndc * scale + trans  (y: trans - ndc * scale)
    v.x = (p.x * rsp.vp_scale[0] + w * (rsp.vp_trans[0] + wide_off)) / hx - w;
    v.y = w - (w * rsp.vp_trans[1] - p.y * rsp.vp_scale[1]) / hy;
    float zs = (p.z * rsp.vp_scale[2] + w * rsp.vp_trans[2]) / 1023.0f;
    v.z = zs;
    v.w = w;
    v.r = p.r; v.g = p.g; v.b = p.b; v.a = p.a;
    v.s = p.s; v.t = p.t;
    return v;
}

static void draw_triangle(int i0, int i1, int i2) {
    if (!drawing_to_main) return;
    ProcVertex* v[3] = { &rsp.vtx[i0 & 63], &rsp.vtx[i1 & 63], &rsp.vtx[i2 & 63] };
    uint32_t gm = rsp.geometry_mode;
    uint32_t cull = gm & 0x600;
    if (cull && v[0]->w > 0 && v[1]->w > 0 && v[2]->w > 0) {
        float x0 = v[0]->x / v[0]->w, y0 = v[0]->y / v[0]->w;
        float x1 = v[1]->x / v[1]->w, y1 = v[1]->y / v[1]->w;
        float x2 = v[2]->x / v[2]->w, y2 = v[2]->y / v[2]->w;
        float area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
        if ((cull & 0x400) && area < 0) return; // back faces
        if ((cull & 0x200) && area > 0) return; // front faces
    }
    if (v[0]->w <= 0 && v[1]->w <= 0 && v[2]->w <= 0) return;
    prepare_draw(false, rsp.tex_on, rsp.tex_tile, 0);
    bool flat = !(gm & 0x200000);
    if (dump_draws) {
        printf("   tri");
        for (int k = 0; k < 3; k++) { Vertex o = to_output(*v[k]); float iw = o.w != 0 ? 1.0f / o.w : 0;
            printf(" (%.0f,%.0f z%.3f c%.2f,%.2f,%.2f,%.2f st%.0f,%.0f)", (o.x * iw + 1) * fb_w / 2, (1 - o.y * iw) * fb_h / 2, o.z * iw, v[k]->r, v[k]->g, v[k]->b, v[k]->a, v[k]->s, v[k]->t); }
        printf("\n");
    }
    for (int k = 0; k < 3; k++) {
        Vertex o = to_output(*v[k]);
        if (flat) { o.r = v[0]->r; o.g = v[0]->g; o.b = v[0]->b; o.a = v[0]->a; }
        if (!(gm & 0x4)) { o.r = o.g = o.b = o.a = 1.0f; } // no G_SHADE
        emit_vertex(o);
    }
}

static void emit_rect(float x0, float y0, float x1, float y1, float s0, float t0, float s1, float t1, bool flip, float color[4]) {
    float hx = out_w * 0.5f, hy = fb_h * 0.5f;
    auto mk = [&](float x, float y, float s, float t) {
        Vertex v;
        v.x = (x + wide_off) / hx - 1.0f; v.y = 1.0f - y / hy; v.z = 0.0f; v.w = 1.0f;
        v.r = color[0]; v.g = color[1]; v.b = color[2]; v.a = color[3];
        v.s = s; v.t = t;
        return v;
    };
    // corners: (x0,y0) (x1,y0) (x0,y1) (x1,y1)
    Vertex a = mk(x0, y0, s0, t0);
    Vertex b = flip ? mk(x1, y0, s0, t1) : mk(x1, y0, s1, t0);
    Vertex c = flip ? mk(x0, y1, s1, t0) : mk(x0, y1, s0, t1);
    Vertex d = mk(x1, y1, s1, t1);
    emit_vertex(a); emit_vertex(b); emit_vertex(c);
    emit_vertex(b); emit_vertex(d); emit_vertex(c);
}

// ---------------------------------------------------------------------------
// Vertex processing
// ---------------------------------------------------------------------------
static void update_mvp() {
    if (!rsp.mvp_dirty) return;
    rsp.mvp = mul(rsp.modelview[rsp.mv_depth], rsp.projection);
    rsp.mvp_dirty = false;
}

static void load_vertices(uint32_t addr, uint32_t n, uint32_t v0) {
    update_mvp();
    const Mat& m = rsp.mvp;
    const Mat& mv = rsp.modelview[rsp.mv_depth];
    uint32_t gm = rsp.geometry_mode;
    for (uint32_t i = 0; i < n && v0 + i < 64; i++) {
        uint32_t a = addr + i * 16;
        float x = (int16_t)rd16(a + 0), y = (int16_t)rd16(a + 2), z = (int16_t)rd16(a + 4);
        float s = (int16_t)rd16(a + 8), t = (int16_t)rd16(a + 10);
        uint8_t c0 = rd8(a + 12), c1 = rd8(a + 13), c2 = rd8(a + 14), c3 = rd8(a + 15);
        ProcVertex& o = rsp.vtx[v0 + i];
        o.x = x * m.m[0][0] + y * m.m[1][0] + z * m.m[2][0] + m.m[3][0];
        o.y = x * m.m[0][1] + y * m.m[1][1] + z * m.m[2][1] + m.m[3][1];
        o.z = x * m.m[0][2] + y * m.m[1][2] + z * m.m[2][2] + m.m[3][2];
        o.w = x * m.m[0][3] + y * m.m[1][3] + z * m.m[2][3] + m.m[3][3];
        o.a = c3 / 255.0f;
        if (gm & 0x20000) { // G_LIGHTING: color bytes are a normal
            float nx = (int8_t)c0, ny = (int8_t)c1, nz = (int8_t)c2;
            float ex = nx * mv.m[0][0] + ny * mv.m[1][0] + nz * mv.m[2][0];
            float ey = nx * mv.m[0][1] + ny * mv.m[1][1] + nz * mv.m[2][1];
            float ez = nx * mv.m[0][2] + ny * mv.m[1][2] + nz * mv.m[2][2];
            float len = sqrtf(ex * ex + ey * ey + ez * ez);
            if (len > 0) { ex /= len; ey /= len; ez /= len; }
            const Light& amb = rsp.lights[std::min(rsp.num_lights, 7)];
            float r = amb.col[0], g = amb.col[1], b = amb.col[2];
            for (int l = 0; l < rsp.num_lights && l < 7; l++) {
                const Light& L = rsp.lights[l];
                float d = ex * L.dir[0] + ey * L.dir[1] + ez * L.dir[2];
                if (d > 0) { r += L.col[0] * d; g += L.col[1] * d; b += L.col[2] * d; }
            }
            o.r = std::min(r, 1.0f); o.g = std::min(g, 1.0f); o.b = std::min(b, 1.0f);
            if (gm & 0x40000) { // G_TEXTURE_GEN: sphere-map style from the eye-space normal
                float gs = ex * rsp.lookat[0][0] + ey * rsp.lookat[0][1] + ez * rsp.lookat[0][2];
                float gt = ex * rsp.lookat[1][0] + ey * rsp.lookat[1][1] + ez * rsp.lookat[1][2];
                s = (gs + 1.0f) * 512.0f;
                t = (gt + 1.0f) * 512.0f;
            }
        } else {
            o.r = c0 / 255.0f; o.g = c1 / 255.0f; o.b = c2 / 255.0f;
        }
        if (gm & 0x10000) { // G_FOG: fog factor goes to shade alpha
            float w = (o.w != 0.0f) ? o.w : 1e-6f;
            float f = (o.z / w) * rsp.fog_mult + rsp.fog_offset;
            o.a = std::min(std::max(f, 0.0f), 255.0f) / 255.0f;
        }
        o.s = s * rsp.tex_sc / 32.0f;
        o.t = t * rsp.tex_tc / 32.0f;
    }
}

// ---------------------------------------------------------------------------
// Display list interpreter
// ---------------------------------------------------------------------------
static uint32_t dl_stack[32];
// Frame boundaries: a frame is everything drawn into one framebuffer. It is shown when the
// game starts drawing into a different framebuffer, or when the VI starts displaying it.
// (Publishing on every VI could show half-drawn frames when a frame takes several tasks.)
static uint32_t frame_cimg = 0;
static uint32_t vis_since_publish = 0;
void publish_frame();
static void begin_frame();
static std::vector<std::pair<uint32_t,uint32_t>> dbg_cimgs;
static bool log_ops = false;

static void set_scissor_full() {
    rdp.scissor[0] = 0; rdp.scissor[1] = 0; rdp.scissor[2] = fb_w; rdp.scissor[3] = fb_h;
}

static void run_dl(uint32_t start) {
    uint32_t pc = start;
    int sp = 0;
    for (int guard = 0; guard < 2000000; guard++) {
        uint32_t w0 = rd32(pc), w1 = rd32(pc + 4);
        pc += 8;
        uint8_t op = w0 >> 24;
        // Everything except geometry, matrices, lights and flow control can change render state.
        switch (op) {
            case 0x00: case 0x01: case 0x02: case 0x03: case 0x04: case 0x05: case 0x06: case 0x07:
            case 0xD8: case 0xDA: case 0xDB: case 0xDC: case 0xDE: case 0xDF: case 0xE6: case 0xE7: case 0xE8: case 0xE9:
                break;
            default: rdp_dirty = true;
        }
        if (log_ops) {
            if (op == 0xDB || op == 0xDC || op == 0xDA || op == 0xD8)
                printf("[op] %08X %08X\n", w0, w1);
        }
        switch (op) {
        case 0x00: break; // G_SPNOOP
        case 0x01: { // G_VTX
            uint32_t n = (w0 >> 12) & 0xFF;
            uint32_t v0 = ((w0 >> 1) & 0x7F) - n;
            load_vertices(seg_addr(w1), n, v0);
            break;
        }
        case 0x02: { // G_MODIFYVTX
            uint32_t where = (w0 >> 16) & 0xFF, vi = ((w0 & 0xFFFF) >> 1) & 63;
            ProcVertex& v = rsp.vtx[vi];
            if (where == 0x10) { v.r = u8f(w1 >> 24); v.g = u8f(w1 >> 16); v.b = u8f(w1 >> 8); v.a = u8f(w1); }
            else if (where == 0x14) { v.s = (int16_t)(w1 >> 16) / 32.0f; v.t = (int16_t)(w1 & 0xFFFF) / 32.0f; }
            break;
        }
        case 0x03: break; // G_CULLDL (no culling by bounding volume)
        case 0x04: { // G_BRANCH_Z
            uint32_t vi = ((w0 >> 12) & 0xFFF) / 5;
            ProcVertex& v = rsp.vtx[vi & 63];
            float zs = (v.w != 0) ? (v.z / v.w) * rsp.vp_scale[2] + rsp.vp_trans[2] : 0;
            if (zs * 32.0f <= (float)(int32_t)w1) pc = seg_addr(rsp.rdphalf_1);
            break;
        }
        case 0x05: draw_triangle(((w0 >> 16) & 0xFF) / 2, ((w0 >> 8) & 0xFF) / 2, (w0 & 0xFF) / 2); break;
        case 0x06: case 0x07: // G_TRI2 / G_QUAD
            draw_triangle(((w0 >> 16) & 0xFF) / 2, ((w0 >> 8) & 0xFF) / 2, (w0 & 0xFF) / 2);
            draw_triangle(((w1 >> 16) & 0xFF) / 2, ((w1 >> 8) & 0xFF) / 2, (w1 & 0xFF) / 2);
            break;
        case 0xD7: { // G_TEXTURE
            rsp.tex_sc = (float)((w1 >> 16) & 0xFFFF) / 65536.0f;
            rsp.tex_tc = (float)(w1 & 0xFFFF) / 65536.0f;
            rsp.tex_tile = (w0 >> 8) & 7;
            rsp.tex_on = ((w0 >> 1) & 0x7F) != 0;
            break;
        }
        case 0xD8: { // G_POPMTX
            uint32_t n = w1 / 64;
            rsp.mv_depth = std::max(0, rsp.mv_depth - (int)n);
            rsp.mvp_dirty = true;
            break;
        }
        case 0xD9: rsp.geometry_mode = (rsp.geometry_mode & (w0 & 0xFFFFFF)) | w1; break; // G_GEOMETRYMODE
        case 0xDA: { // G_MTX
            uint32_t p = (w0 & 0xFF) ^ 1;
            Mat m = load_matrix(seg_addr(w1));
            if (p & 4) { // projection
                rsp.projection = (p & 2) ? m : mul(m, rsp.projection);
            } else {
                if ((p & 1) && rsp.mv_depth < 31) { rsp.modelview[rsp.mv_depth + 1] = rsp.modelview[rsp.mv_depth]; rsp.mv_depth++; }
                rsp.modelview[rsp.mv_depth] = (p & 2) ? m : mul(m, rsp.modelview[rsp.mv_depth]);
            }
            rsp.mvp_dirty = true;
            break;
        }
        case 0xDB: { // G_MOVEWORD
            uint32_t index = (w0 >> 16) & 0xFF, offset = w0 & 0xFFFF;
            switch (index) {
                case 0x02:
                    rsp.num_lights = std::min<int>(w1 / 24, 7);
                    if (getenv("NBA_LOG_LIGHTS") && frame_counter % 120 == 60) printf("[gfx] NUMLIGHT w1 %u\n", w1);
                    break;
                case 0x06: rsp.segments[(offset >> 2) & 0xF] = w1 & 0xFFFFFF; break;
                case 0x08: rsp.fog_mult = (int16_t)(w1 >> 16); rsp.fog_offset = (int16_t)(w1 & 0xFFFF); break;
                case 0x0A: { // light color
                    int li = offset / 24;
                    if (li < 8 && (offset % 24) == 0) { rsp.lights[li].col[0] = u8f(w1 >> 24); rsp.lights[li].col[1] = u8f(w1 >> 16); rsp.lights[li].col[2] = u8f(w1 >> 8); }
                    break;
                }
                default: break;
            }
            break;
        }
        case 0xDC: { // G_MOVEMEM
            uint32_t idx = w0 & 0xFF;
            uint32_t ofs = ((w0 >> 8) & 0xFF) * 8;
            uint32_t addr = seg_addr(w1);
            if (getenv("NBA_LOG_LIGHTS") && frame_counter % 120 == 60)
                printf("[gfx] MOVEMEM idx %u ofs %u size %u addr %06X: %08X %08X %08X\n", idx, ofs, ((w0 >> 19) & 0x1F) * 8 + 8, addr, rd32(addr), rd32(addr + 4), rd32(addr + 8));
            if (idx == 14) { // G_MV_MATRIX (gSPForceMatrix): load the combined MVP matrix directly
                rsp.mvp = load_matrix(addr);
                rsp.mvp_dirty = false;
            } else if (idx == 8) { // viewport
                // x, y are 10.2 fixed point; z is a plain integer (G_MAXZ / 2).
                for (int k = 0; k < 3; k++) {
                    float div = (k == 2) ? 1.0f : 4.0f;
                    rsp.vp_scale[k] = (int16_t)rd16(addr + k * 2) / div;
                    rsp.vp_trans[k] = (int16_t)rd16(addr + 8 + k * 2) / div;
                }
            } else if (idx == 10) { // light / lookat
                if (ofs < 48) {
                    int la = ofs / 24;
                    float x = (int8_t)rd8(addr + 8), y = (int8_t)rd8(addr + 9), z = (int8_t)rd8(addr + 10);
                    float len = sqrtf(x * x + y * y + z * z);
                    if (len > 0) { x /= len; y /= len; z /= len; }
                    rsp.lookat[la & 1][0] = x; rsp.lookat[la & 1][1] = y; rsp.lookat[la & 1][2] = z;
                } else {
                    int li = (ofs - 48) / 24;
                    if (li >= 0 && li < 8) {
                        Light& L = rsp.lights[li];
                        L.col[0] = u8f(rd8(addr + 0)); L.col[1] = u8f(rd8(addr + 1)); L.col[2] = u8f(rd8(addr + 2));
                        float x = (int8_t)rd8(addr + 8), y = (int8_t)rd8(addr + 9), z = (int8_t)rd8(addr + 10);
                        float len = sqrtf(x * x + y * y + z * z);
                        if (len > 0) { x /= len; y /= len; z /= len; }
                        L.dir[0] = x; L.dir[1] = y; L.dir[2] = z;
                    }
                }
            }
            break;
        }
        case 0xDD: break; // G_LOAD_UCODE
        case 0xDE: { // G_DL
            uint32_t target = seg_addr(w1);
            if (((w0 >> 16) & 0xFF) == 0) { if (sp < 32) dl_stack[sp++] = pc; }
            pc = target;
            break;
        }
        case 0xDF: // G_ENDDL
            if (sp == 0) return;
            pc = dl_stack[--sp];
            break;
        case 0xE1: rsp.rdphalf_1 = w1; break; // G_RDPHALF_1
        case 0xE2: case 0xE3: { // G_SETOTHERMODE_L / _H
            uint32_t len = (w0 & 0xFF) + 1;
            uint32_t shift = 32 - ((w0 >> 8) & 0xFF) - len;
            uint32_t mask = (len >= 32) ? 0xFFFFFFFF : (((1u << len) - 1) << shift);
            uint32_t& mode = (op == 0xE2) ? rdp.othermode_l : rdp.othermode_h;
            mode = (mode & ~mask) | (w1 & mask);
            break;
        }
        case 0xE4: case 0xE5: { // G_TEXRECT / G_TEXRECTFLIP (followed by RDPHALF_1 and RDPHALF_2)
            uint32_t h1 = rd32(pc + 4), h2 = rd32(pc + 12);
            pc += 16;
            if (!drawing_to_main) break;
            float lrx = ((w0 >> 12) & 0xFFF) / 4.0f, lry = (w0 & 0xFFF) / 4.0f;
            int tile = (w1 >> 24) & 7;
            float ulx = ((w1 >> 12) & 0xFFF) / 4.0f, uly = (w1 & 0xFFF) / 4.0f;
            float s = (int16_t)(h1 >> 16) / 32.0f, t = (int16_t)(h1 & 0xFFFF) / 32.0f;
            float dsdx = (int16_t)(h2 >> 16) / 1024.0f, dtdy = (int16_t)(h2 & 0xFFFF) / 1024.0f;
            uint32_t ct = cycle_type();
            if (ct >= 2) { lrx += 1; lry += 1; }
            if (ct == 2) dsdx /= 4.0f;
            bool flip = op == 0xE5;
            float s1 = s + dsdx * (flip ? (lry - uly) : (lrx - ulx));
            float t1 = t + dtdy * (flip ? (lrx - ulx) : (lry - uly));
            prepare_draw(true, true, tile, ct == 2 ? STATE_COPY_MODE : 0);
            if (dump_draws) printf("   texrect %.1f,%.1f-%.1f,%.1f st %.1f,%.1f\n", ulx, uly, lrx, lry, s, t);
            float white[4] = { 1, 1, 1, 1 };
            emit_rect(ulx, uly, lrx, lry, s, t, s1, t1, flip, white);
            break;
        }
        case 0xE6: case 0xE7: case 0xE8: case 0xE9: break; // syncs
        case 0xED: // G_SETSCISSOR
            rdp.scissor[0] = ((w0 >> 12) & 0xFFF) / 4.0f; rdp.scissor[1] = (w0 & 0xFFF) / 4.0f;
            rdp.scissor[2] = ((w1 >> 12) & 0xFFF) / 4.0f; rdp.scissor[3] = (w1 & 0xFFF) / 4.0f;
            break;
        case 0xEE: break; // G_SETPRIMDEPTH
        case 0xEF: rdp.othermode_h = w0 & 0xFFFFFF; rdp.othermode_l = w1; break; // G_RDPSETOTHERMODE
        case 0xF0: load_tlut((w1 >> 24) & 7, (w0 >> 12) & 0xFFF, (w1 >> 12) & 0xFFF); break; // G_LOADTLUT
        case 0xF1: break; // G_RDPHALF_2
        case 0xF2: { // G_SETTILESIZE
            Tile& t = rdp.tiles[(w1 >> 24) & 7];
            t.uls = (w0 >> 12) & 0xFFF; t.ult = w0 & 0xFFF; t.lrs = (w1 >> 12) & 0xFFF; t.lrt = w1 & 0xFFF;
            break;
        }
        case 0xF3: load_block((w1 >> 24) & 7, (w0 >> 12) & 0xFFF, w0 & 0xFFF, (w1 >> 12) & 0xFFF, w1 & 0xFFF); break;
        case 0xF4: load_tile((w1 >> 24) & 7, (w0 >> 12) & 0xFFF, w0 & 0xFFF, (w1 >> 12) & 0xFFF, w1 & 0xFFF); break;
        case 0xF5: { // G_SETTILE
            Tile& t = rdp.tiles[(w1 >> 24) & 7];
            t.fmt = (w0 >> 21) & 7; t.siz = (w0 >> 19) & 3; t.line = (w0 >> 9) & 0x1FF; t.tmem = w0 & 0x1FF;
            t.palette = (w1 >> 20) & 0xF; t.cmt = (w1 >> 18) & 3; t.maskt = (w1 >> 14) & 0xF; t.shiftt = (w1 >> 10) & 0xF;
            t.cms = (w1 >> 8) & 3; t.masks = (w1 >> 4) & 0xF; t.shifts = w1 & 0xF;
            break;
        }
        case 0xF6: { // G_FILLRECT
            if (!drawing_to_main && rdp.cimg_addr != rdp.zimg_addr) break;
            float lrx = ((w0 >> 12) & 0xFFF) / 4.0f, lry = (w0 & 0xFFF) / 4.0f;
            float ulx = ((w1 >> 12) & 0xFFF) / 4.0f, uly = (w1 & 0xFFF) / 4.0f;
            uint32_t ct = cycle_type();
            if (ct >= 2) { lrx += 1; lry += 1; }
            if (rdp.cimg_addr == rdp.zimg_addr) {
                // Clearing the depth buffer.
                if (!frame_open) begin_frame();
                FrameStore& f = cur();
                if (f.draws.size() < max_draws) {
                    DrawCmd d{};
                    d.kind = DRAW_DEPTH_CLEAR;
                    f.draws.push_back(d);
                }
                break;
            }
            float color[4];
            if (dump_draws) printf("   fillrect %.1f,%.1f-%.1f,%.1f ct %u fill %08X\n", ulx, uly, lrx, lry, ct, rdp.fill_color);
            if (ct == 3) {
                uint32_t c = rdp.fill_color;
                if (rdp.cimg_siz == 2) {
                    uint16_t v = c >> 16;
                    uint32_t px = rgba16(v);
                    color[0] = u8f(px); color[1] = u8f(px >> 8); color[2] = u8f(px >> 16); color[3] = 1.0f;
                } else unpack_rgba(c, color);
                prepare_draw(true, false, 0, STATE_NO_COMBINE);
                // full-screen fill at the start of a frame: remember as clear color
                FrameStore& f = cur();
                if (ulx <= 0 && uly <= 0 && lrx >= fb_w && lry >= fb_h && f.vertices.empty())
                    f.frame.clear_color = (uint32_t)(color[0] * 255) | ((uint32_t)(color[1] * 255) << 8) | ((uint32_t)(color[2] * 255) << 16) | 0xFF000000u;
                emit_rect(ulx, uly, lrx, lry, 0, 0, 0, 0, false, color);
            } else {
                float shade[4] = { 0, 0, 0, 0 };
                prepare_draw(true, false, 0, 0);
                emit_rect(ulx, uly, lrx, lry, 0, 0, 0, 0, false, shade);
            }
            break;
        }
        case 0xF7: rdp.fill_color = w1; break;
        case 0xF8: unpack_rgba(w1, rdp.fog); break;
        case 0xF9: unpack_rgba(w1, rdp.blend); break;
        case 0xFA: unpack_rgba(w1, rdp.prim); rdp.prim_lod_frac = u8f(w0); break;
        case 0xFB: unpack_rgba(w1, rdp.env); break;
        case 0xFC: rdp.combine_w0 = w0 & 0xFFFFFF; rdp.combine_w1 = w1; break;
        case 0xFD: // G_SETTIMG
            rdp.timg_fmt = (w0 >> 21) & 7; rdp.timg_siz = (w0 >> 19) & 3; rdp.timg_width = (w0 & 0xFFF) + 1;
            rdp.timg_addr = seg_addr(w1);
            if (getenv("NBA_LOG_FB")) {
                for (auto& c : dbg_cimgs) if (rdp.timg_addr >= c.first && rdp.timg_addr < c.first + 640 * 480 * 2)
                    { printf("[fb] frame %u TIMG %06X from cimg %06X w %u siz %u\n", frame_counter, rdp.timg_addr, c.first, rdp.timg_width, rdp.timg_siz); break; }
            }
            break;
        case 0xFE: rdp.zimg_addr = seg_addr(w1); break; // G_SETZIMG
        case 0xFF: { // G_SETCIMG
            if (getenv("NBA_LOG_CIMG") && frame_counter < 3)
                printf("[gfx] frame %u SETCIMG addr %06X width %u siz %u (zimg %06X)\n", frame_counter, seg_addr(w1), (w0 & 0xFFF) + 1, (w0 >> 19) & 3, rdp.zimg_addr);
            rdp.cimg_addr = seg_addr(w1);
            rdp.cimg_width = (w0 & 0xFFF) + 1;
            if (dump_draws) printf("   SETCIMG %06X w %u\n", rdp.cimg_addr, rdp.cimg_width);
            { static int n = 0; static const char* lc = getenv("NBA_LOG_CIMG2"); if (lc && frame_counter >= (uint32_t)atoi(lc) && n < 60) { n++; printf("[cimg] f%u %06X w %u z %06X open %d\n", frame_counter, rdp.cimg_addr, rdp.cimg_width, rdp.zimg_addr, (int)frame_open); } }
            if (getenv("NBA_LOG_FB")) {
                bool known = false;
                for (auto& c : dbg_cimgs) if (c.first == rdp.cimg_addr && c.second == rdp.cimg_width) known = true;
                if (!known) { dbg_cimgs.push_back({rdp.cimg_addr, rdp.cimg_width}); printf("[fb] frame %u new CIMG %06X w %u siz %u fmt %u\n", frame_counter, rdp.cimg_addr, rdp.cimg_width, (w0 >> 19) & 3, (w0 >> 21) & 7); }
            }
            rdp.cimg_siz = (w0 >> 19) & 3;
            if (main_width == 0 && rdp.cimg_addr != rdp.zimg_addr && rdp.cimg_width >= 256 && rdp.cimg_width <= 640)
                main_width = rdp.cimg_width;
            drawing_to_main = (rdp.cimg_width == main_width) && rdp.cimg_addr != rdp.zimg_addr;
            if (drawing_to_main) {
                if (frame_open && frame_cimg && rdp.cimg_addr != frame_cimg && !cur().draws.empty()) {
                    // New frame: finish the previous one. A depth clear issued just before
                    // this belongs to the new frame.
                    FrameStore& f = cur();
                    size_t clears = 0;
                    while (!f.draws.empty() && f.draws.back().kind == DRAW_DEPTH_CLEAR) { f.draws.pop_back(); clears++; }
                    publish_frame();
                    if (clears) { begin_frame(); for (size_t i = 0; i < clears; i++) { DrawCmd d{}; d.kind = DRAW_DEPTH_CLEAR; cur().draws.push_back(d); } }
                }
                frame_cimg = rdp.cimg_addr;
            }
            if (drawing_to_main) { fb_w = (float)main_width; fb_h = (vi_height > 0) ? vi_height : fb_w * 0.75f; update_out_size(); }
            break;
        }
        default: break;
        }
    }
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------
void init(uint8_t* rdram_ptr) {
    if (const char* tb = getenv("NBA_TEST_BOARDS")) { num_extra_boards = atoi(tb); for (int i = 0; i < max_extra_boards; i++) for (auto& p : extra_boards[i]) p = 0xFF00FF00u >> (i * 8); }
    rdram = rdram_ptr;
    memset(&rsp, 0, sizeof(rsp));
    memset(&rdp, 0, sizeof(rdp));
    for (int i = 0; i < 4; i++) rsp.modelview[0].m[i][i] = rsp.projection.m[i][i] = 1.0f;
    rsp.mvp_dirty = true;
    rsp.tex_sc = rsp.tex_tc = 1.0f;
    set_scissor_full();
    for (int i = 0; i < 3; i++) {
        stores[i].vertices.reserve(max_vertices);
        stores[i].draws.reserve(max_draws);
        stores[i].states.reserve(max_states);
        shared.frames[i] = (uint32_t)(uintptr_t)&stores[i].frame;
    }
    shared.latest = 0xFFFFFFFF;
    shared.reading = 0xFFFFFFFF;
    shared.tex_table = (uint32_t)(uintptr_t)tex_table;
    shared.tex_capacity = max_textures;
}

void process_display_list(uint32_t dl_addr) {
    static const char* lo = getenv("NBA_LOG_OPS_AT");
    log_ops = lo && frame_counter == (uint32_t)atoi(lo);
    static const char* dd = getenv("NBA_DUMP_DRAWS");
    dump_draws = dd && frame_counter == (uint32_t)atoi(dd);
    static const char* dt = getenv("NBA_DUMP_TEX");
    dump_tex = dt && frame_counter >= (uint32_t)atoi(dt) && frame_counter < (uint32_t)atoi(dt) + 3;
    run_dl(dl_addr & rdram_mask);
}

// Called on each VI swap: publish what has been drawn since the last swap.
void vi_update(uint32_t origin) {
    vis_since_publish++;
    { static int n = 0; static const char* lc = getenv("NBA_LOG_CIMG2"); if (lc && frame_counter >= (uint32_t)atoi(lc) && n < 40) { n++; printf("[vi] f%u origin %06X\n", frame_counter, origin); } }
    if (!frame_open) return;
    bool shows_ours = frame_cimg && origin >= frame_cimg && origin < frame_cimg + 640 * 480 * 2;
    if (shows_ours || vis_since_publish > 3) publish_frame();
}

void publish_frame() {
    if (!frame_open) return;
    vis_since_publish = 0;
    FrameStore& f = cur();
    f.frame.vertex_count = (uint32_t)f.vertices.size();
    f.frame.draw_count = (uint32_t)f.draws.size();
    f.frame.state_count = (uint32_t)f.states.size();
    f.frame.fb_width = (uint32_t)out_w;
    f.frame.fb_height = (uint32_t)fb_h;
    f.frame.frame_number = ++frame_counter;
    f.frame.vertices = (uint32_t)(uintptr_t)f.vertices.data();
    f.frame.draws = (uint32_t)(uintptr_t)f.draws.data();
    f.frame.states = (uint32_t)(uintptr_t)f.states.data();
    shared.tex_epoch.store(tex_epoch);
    shared.latest.store(building);
    shared.published++;
    frame_open = false;
    // free texture memory that JS can no longer reference
    for (size_t i = 0; i < pending_frees.size();) {
        if (frame_counter - pending_frees[i].frame > 4) { free(pending_frees[i].ptr); pending_frees[i] = pending_frees.back(); pending_frees.pop_back(); }
        else i++;
    }
}

// Displayed height = visible lines per field * vertical scale (2.10 fixed point).
void set_vi(uint32_t width, uint32_t v_start, uint32_t y_scale) {
    uint32_t v0 = (v_start >> 16) & 0x3FF, v1 = v_start & 0x3FF;
    uint32_t scale = y_scale & 0xFFF;
    if (v1 > v0 && scale) {
        float h = (float)((v1 - v0) >> 1) * (float)scale / 1024.0f;
        vi_height = floorf(h + 0.5f);
    }
}

const Frame* latest_frame() {
    uint32_t l = shared.latest.load();
    return (l < 3) ? &stores[l].frame : nullptr;
}

SharedInfo* shared_info() { return &shared; }

void set_widescreen(bool on) { widescreen = on; update_out_size(); }
uint32_t* extra_boards_ptr() { return &extra_boards[0][0]; }
void set_board_count(int n) { num_extra_boards = std::max(0, std::min(n, max_extra_boards)); }

} // namespace gfx

// Extra ad boards from JavaScript: count x (80 x 24 RGBA), upside down like the game's strip.
extern "C" uint32_t nba_boards_buf() { return (uint32_t)(uintptr_t)&gfx::extra_boards_ptr()[0]; }
extern "C" void nba_set_board_count(int n) { gfx::set_board_count(n); }
extern "C" void nba_set_widescreen(int on) { gfx::set_widescreen(on != 0); }
extern "C" uint32_t nba_gfx_info() { return (uint32_t)(uintptr_t)gfx::shared_info(); }
