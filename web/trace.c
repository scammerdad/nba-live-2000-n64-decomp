// Per-thread "last function entered" tracing, used with N64Recomp trace_mode.
#include <stdatomic.h>
#include <stdio.h>
#define NBA_TRACE_SLOTS 64
typedef struct { const char* _Atomic fn; _Atomic unsigned long long calls; unsigned long long last_calls; } trace_slot;
static trace_slot slots[NBA_TRACE_SLOTS];
static atomic_int nslots;
static _Thread_local trace_slot* my_slot;

void nba_trace_entry(const char* fn) {
    if (!my_slot) {
        int i = atomic_fetch_add(&nslots, 1);
        if (i >= NBA_TRACE_SLOTS) return;
        my_slot = &slots[i];
    }
    atomic_store_explicit(&my_slot->fn, fn, memory_order_relaxed);
    atomic_fetch_add_explicit(&my_slot->calls, 1, memory_order_relaxed);
}

void nba_trace_report(void) {
    int n = atomic_load(&nslots);
    for (int i = 0; i < n && i < NBA_TRACE_SLOTS; i++) {
        unsigned long long c = atomic_load(&slots[i].calls);
        printf("   [trace] slot %d: last %s  (+%llu calls)\n", i, atomic_load(&slots[i].fn), c - slots[i].last_calls);
        slots[i].last_calls = c;
    }
}
