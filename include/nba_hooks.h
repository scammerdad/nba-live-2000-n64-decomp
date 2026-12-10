#ifndef NBA_HOOKS_H
#define NBA_HOOKS_H
#include "recomp.h"
#ifdef __cplusplus
extern "C" {
#endif
// Defined in runtime_glue/nba_libultra_extra.cpp
void nba_on_ovln_loaded(uint8_t* rdram, recomp_context* ctx);
// Swaps "PLAYER n" text for the online player's name (runtime_glue/nba_libultra_extra.cpp).
void nba_text_hook(uint8_t* rdram, recomp_context* ctx);
// From ultramodern: let the runtime run other threads and deliver events, forever.
void pause_self(uint8_t* rdram);
#ifdef __cplusplus
}
#endif
#endif
