// Function-entry hook. N64Recomp (trace_mode = true) puts TRACE_ENTRY() at the
// top of every recompiled function.
//
// We use it to emulate interrupt preemption: on the N64, hardware interrupts
// (timers, video, audio, RSP) wake higher-priority threads even while a thread
// is busy-waiting. The runtime schedules game threads cooperatively, so a
// busy-wait would never give them a chance. Every NBA_PREEMPT_INTERVAL calls,
// nba_preempt_check() delivers pending events and switches to any
// higher-priority thread they woke, which is what an interrupt would do.
#ifndef NBA_TRACE_H
#define NBA_TRACE_H
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
#define NBA_PREEMPT_INTERVAL 2048
extern _Thread_local uint32_t nba_preempt_counter;
void nba_preempt_check(uint8_t* rdram);
void nba_trace_entry(const char* fn);
#ifdef __cplusplus
}
#endif

#ifdef NBA_TRACE_FUNCS
#define NBA_TRACE_NAME() nba_trace_entry(__func__);
#else
#define NBA_TRACE_NAME()
#endif

#define TRACE_ENTRY() \
    if (++nba_preempt_counter >= NBA_PREEMPT_INTERVAL) nba_preempt_check(rdram); \
    NBA_TRACE_NAME()
#define TRACE_RETURN()
#endif
