// Frame data shared between the F3DEX2 front end (C++, game's graphics thread)
// and the WebGPU back end (JavaScript, browser main thread).
// Layout must match web/www/renderer.js.
#pragma once
#include <atomic>
#include <cstdint>

namespace gfx {

// 40 bytes. Position is already in WebGPU clip space (perspective kept in w).
// s,t are texture coordinates in texels *before* per-tile shift and offset.
struct Vertex {
    float x, y, z, w;
    float r, g, b, a;
    float s, t;
};

enum DrawKind : uint32_t {
    DRAW_TRIS = 0,        // normal geometry / rectangles
    DRAW_DEPTH_CLEAR = 1, // full-screen depth clear (N64 fills the depth image)
};

// Pipeline key bits (DrawCmd::pipeline)
enum : uint32_t {
    PIPE_BLEND       = 1u << 0, // alpha blend (src*a + dst*(1-a))
    PIPE_DEPTH_TEST  = 1u << 1,
    PIPE_DEPTH_WRITE = 1u << 2,
    PIPE_DECAL       = 1u << 3, // ZMODE_DEC: depth bias towards the camera
    PIPE_ADD         = 1u << 4, // additive blend (src*a + dst)
};

struct DrawCmd {
    uint32_t kind;
    uint32_t first_vertex;
    uint32_t vertex_count;
    uint32_t state;        // index into the frame's State array
    uint32_t pipeline;     // PIPE_* bits
    uint32_t tex0, tex1;   // texture ids (0 = none)
    uint32_t scissor[4];   // x0, y0, x1, y1 in framebuffer pixels
};

// Per-draw render state, std430-compatible (all 16-byte members).
struct State {
    uint32_t cc[4];        // color comb cycle0, cycle1, alpha cycle0, alpha cycle1: a | b<<8 | c<<16 | d<<24
    float prim[4];
    float env[4];
    float fog[4];
    float blend[4];
    float misc[4];         // x prim lod frac, y unused, z alpha threshold, w unused
    uint32_t flags[4];     // x STATE_* flags
    // per tile (0 and 1): ul offset and shift scale, decoded size and clamp limits, wrap modes
    float tex_ul_shift[2][4];   // uls, ult, shift scale s, shift scale t
    float tex_size[2][4];       // decoded width, height, clamp max s, clamp max t (texels)
    uint32_t tex_mode[2][4];    // clamp s, clamp t, mirror s, mirror t
};

enum : uint32_t {
    STATE_TWO_CYCLE   = 1u << 0,
    STATE_ALPHA_TEST  = 1u << 1, // discard if alpha < threshold
    STATE_FOG_BLEND   = 1u << 2, // blender cycle 0 mixes fog color by shade alpha
    STATE_BILINEAR    = 1u << 3,
    STATE_TEX0        = 1u << 4,
    STATE_TEX1        = 1u << 5,
    STATE_NO_COMBINE  = 1u << 6, // fill rect: output the vertex color directly
    STATE_COPY_MODE   = 1u << 7, // texrect in copy mode: output texel directly
};

struct Frame {
    uint32_t vertex_count;
    uint32_t draw_count;
    uint32_t state_count;
    uint32_t fb_width;
    uint32_t fb_height;
    uint32_t frame_number;
    uint32_t vertices;     // pointer (wasm32) to Vertex[]
    uint32_t draws;        // pointer to DrawCmd[]
    uint32_t states;       // pointer to State[]
    uint32_t clear_color;  // RGBA8 used if the frame starts with a full-screen fill
    uint32_t tex_epoch;    // texture cache generation the frame's texture ids belong to
    uint32_t pad;
};

struct TexEntry {
    uint32_t data;   // pointer to RGBA8 pixels
    uint32_t width;
    uint32_t height;
    uint32_t gen;    // bumped when the entry is reused
};

// Everything JavaScript needs, at a fixed address returned by nba_gfx_info().
struct SharedInfo {
    uint32_t frames[3];          // pointers to Frame
    std::atomic<uint32_t> latest;   // index of the newest complete frame, or 0xFFFFFFFF
    std::atomic<uint32_t> reading;  // index JS is currently reading, or 0xFFFFFFFF
    uint32_t tex_table;          // pointer to TexEntry[]
    uint32_t tex_capacity;
    std::atomic<uint32_t> published; // count of published frames
    std::atomic<uint32_t> tex_epoch; // bumped whenever the texture cache is emptied
};

constexpr uint32_t max_vertices = 262144;
constexpr uint32_t max_draws = 32768;
constexpr uint32_t max_states = 16384;
constexpr uint32_t max_textures = 32768;

void init(uint8_t* rdram);
void process_display_list(uint32_t dl_addr);
void publish_frame();
void vi_update(uint32_t vi_origin); // VI: publish the frame if it is now on screen
void set_vi(uint32_t width, uint32_t v_start, uint32_t y_scale);
const Frame* latest_frame();
SharedInfo* shared_info();
void set_widescreen(bool on);
uint32_t* extra_boards_ptr();
void set_board_count(int n);

} // namespace gfx
