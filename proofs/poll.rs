// Verus proof: poll timer lifecycle & no-silent-queue-loss invariant in
// dsh-rpc-fix (`startPoll`, `stopPoll`, `flushQueue` stop condition, disposer stop).
//
// Core invariant:
//   timer_handle != 0  <==> timer_active
//   !timer_active  ==>  (queue_len == 0 || expired)
// i.e. whenever polling is NOT running while items remain queued, the ONLY
// legitimate cause is deadline expiry (`expired = true`); queue items are never
// silently abandoned by a timer stopping for any other reason.

use vstd::prelude::*;

verus! {

struct PollState {
    queue_len: nat,
    timer_active: bool,
    timer_handle: nat, // 0 when inactive; fresh nonzero handle from arg when starting
    expired: bool,     // current timer run has given up on deadline
}

struct Ev {
    kind: nat, // 1=enqueue, 2=drained flush, 3=cancel one queued item, 4=timer tick
    val: nat,  // for kind 1: fresh timer handle if needed (nonzero); for kind 4: 1=deadline reached, else 0
}

spec fn start_timer(s: PollState, fresh_handle: nat) -> PollState {
    if s.timer_active { s }
    else {
        PollState {
            queue_len: s.queue_len,
            timer_active: true,
            timer_handle: fresh_handle,
            expired: false,
        }
    }
}

spec fn step(s: PollState, e: Ev) -> PollState {
    if e.kind == 1 {
        // queue.push(item); startPoll()
        start_timer(PollState {
            queue_len: s.queue_len + 1,
            timer_active: s.timer_active,
            timer_handle: s.timer_handle,
            expired: s.expired,
        }, e.val)
    } else if e.kind == 2 {
        // flushQueue completed with retry.length == 0 -> queue empty -> stopPoll()
        PollState { queue_len: 0, timer_active: false, timer_handle: 0, expired: false }
    } else if e.kind == 3 {
        // disposer removed item from queue; if queue empty -> stopPoll()
        if s.queue_len > 0 {
            let ql = (s.queue_len - 1) as nat;
            if ql == 0 {
                PollState { queue_len: 0, timer_active: false, timer_handle: 0, expired: false }
            } else {
                PollState { queue_len: ql, timer_active: s.timer_active, timer_handle: s.timer_handle, expired: s.expired }
            }
        } else { s }
    } else if e.kind == 4 {
        // interval callback: if flush didn't empty queue and Date.now() > deadline && queue.length
        if s.timer_active && e.val != 0 && s.queue_len > 0 {
            PollState { queue_len: s.queue_len, timer_active: false, timer_handle: 0, expired: true }
        } else { s }
    } else {
        s
    }
}

spec fn run(s: PollState, evs: Seq<Ev>, i: int) -> PollState
    decreases evs.len() - i,
{
    if i >= evs.len() { s } else { run(step(s, evs[i]), evs, i + 1) }
}

spec fn poll_inv(s: PollState) -> bool {
    (s.timer_active <==> s.timer_handle != 0)
        && (!s.timer_active ==> (s.queue_len == 0 || s.expired))
        && (s.timer_active ==> !s.expired)
}

spec fn ev_valid(e: Ev) -> bool {
    (e.kind == 1 ==> e.val != 0) && (1 <= e.kind <= 4)
}

/// T1: initial state (no queue, no timer) satisfies poll_inv.
proof fn init_inv()
    ensures poll_inv(PollState { queue_len: 0, timer_active: false, timer_handle: 0, expired: false }),
{}

/// T2: one event preserves poll_inv (given valid event parameters).
proof fn step_preserves_inv(s: PollState, e: Ev)
    requires poll_inv(s) && ev_valid(e),
    ensures poll_inv(step(s, e)),
{}

/// T3: arbitrary finite sequence of valid events preserves poll_inv (unbounded traces).
proof fn run_preserves_inv(s: PollState, evs: Seq<Ev>, i: int)
    requires
        poll_inv(s) && 0 <= i <= evs.len()
            && (forall|k: int| 0 <= k < evs.len() ==> ev_valid(evs[k])),
    ensures poll_inv(run(s, evs, i)),
    decreases evs.len() - i,
{
    if i < evs.len() {
        assert(ev_valid(evs[i]));
        step_preserves_inv(s, evs[i]);
        run_preserves_inv(step(s, evs[i]), evs, i + 1);
    }
}

/// T4: repeated enqueues while a timer is already active NEVER create a second
/// concurrent interval handle (no timer leak / duplicate polling).
proof fn start_timer_idempotent_handle(s: PollState, h1: nat, h2: nat)
    requires s.timer_active && s.timer_handle != 0 && h1 != 0 && h2 != 0,
    ensures start_timer(s, h2).timer_handle == s.timer_handle
        && start_timer(start_timer(s, h1), h2).timer_handle == s.timer_handle,
{}

/// T5: polling NEVER stops with non-empty queue unless it explicitly expired on
/// deadline (proven for every reachable state from init).
proof fn no_silent_queue_abandonment(evs: Seq<Ev>)
    requires forall|k: int| 0 <= k < evs.len() ==> ev_valid(evs[k]),
    ensures
        (run(PollState { queue_len: 0, timer_active: false, timer_handle: 0, expired: false }, evs, 0).queue_len > 0
            && !run(PollState { queue_len: 0, timer_active: false, timer_handle: 0, expired: false }, evs, 0).timer_active)
            ==> run(PollState { queue_len: 0, timer_active: false, timer_handle: 0, expired: false }, evs, 0).expired,
{
    run_preserves_inv(PollState { queue_len: 0, timer_active: false, timer_handle: 0, expired: false }, evs, 0);
}

/// T6: timeout with non-empty queue deactivates timer and preserves all queued items
/// (items remain in queue and can still be flushed later by setWebCtx).
proof fn timeout_preserves_items(s: PollState)
    requires poll_inv(s) && s.timer_active && s.queue_len > 0,
    ensures
        step(s, Ev { kind: 4, val: 1 }).queue_len == s.queue_len
            && !step(s, Ev { kind: 4, val: 1 }).timer_active
            && step(s, Ev { kind: 4, val: 1 }).expired,
{}

/// T7: draining the queue (flush or disposer path) always stops the timer and
/// clears the handle (no dangling interval after queue empties).
proof fn drain_stops_timer(s: PollState)
    requires poll_inv(s),
    ensures
        !step(s, Ev { kind: 2, val: 0 }).timer_active
            && step(s, Ev { kind: 2, val: 0 }).timer_handle == 0
            && step(s, Ev { kind: 2, val: 0 }).queue_len == 0,
{}

} // verus!

fn main() {}

