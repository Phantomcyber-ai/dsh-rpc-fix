// Verus proof: per-registration item lifecycle (queue -> flush -> disposer) in
// dsh-rpc-fix. Mirrors item fields `{ queued/cancelled/dispose }`, `runItemDispose`,
// `wrapper`'s returned disposer closure, and `flushQueue`'s per-item loop body.
//
// Kernel contract relied on: `HostConnectionService#register` returns a function
// disposer on success (`owner.effect(...)` always returns a wrapper function), so
// `host_dispose` is modeled as available iff the route is mounted.

use vstd::prelude::*;

verus! {

#[derive(Clone, Copy, PartialEq, Eq)]
struct Item {
    queued: bool,           // currently present in state.queue
    cancelled: bool,        // caller's disposer has been invoked
    mounted: bool,          // host route is live
    host_dispose: bool,     // unconsumed host disposer handle stored on item
    dispose_calls: nat,     // how many times the host disposer has actually been run
}

/// `runItemDispose(item)`: clears `item.dispose` BEFORE invoking it (idempotency).
spec fn run_item_dispose(it: Item) -> Item {
    Item {
        queued: it.queued,
        cancelled: it.cancelled,
        mounted: if it.host_dispose { false } else { it.mounted },
        host_dispose: false,
        dispose_calls: if it.host_dispose { it.dispose_calls + 1 } else { it.dispose_calls },
    }
}

/// Disposer closure returned by `wrapper` when an item was queued:
/// guard `if (item.cancelled) return;`, splice from queue, runItemDispose, maybe stopPoll.
spec fn cancel_item(it: Item) -> Item {
    if it.cancelled {
        it
    } else {
        run_item_dispose(Item {
            queued: false,
            cancelled: true,
            mounted: it.mounted,
            host_dispose: it.host_dispose,
            dispose_calls: it.dispose_calls,
        })
    }
}

/// One item's processing inside `flushQueue` (item already spliced out of `queue`):
/// - skip if cancelled at loop start;
/// - `doRegister` returns None (can_register=false): push back to retry queue;
/// - throws (throws=true): log and push back to retry queue (unless cancelled during call);
/// - succeeds: store host disposer; if cancelled reentrantly during call, runItemDispose.
spec fn flush_item(it: Item, can_register: bool, throws: bool, cancelled_during_call: bool) -> Item {
    if it.cancelled {
        Item { queued: false, cancelled: true, mounted: it.mounted, host_dispose: it.host_dispose, dispose_calls: it.dispose_calls }
    } else if !can_register || throws {
        Item {
            queued: !cancelled_during_call,
            cancelled: cancelled_during_call,
            mounted: it.mounted,
            host_dispose: it.host_dispose,
            dispose_calls: it.dispose_calls,
        }
    } else {
        let mounted_it = Item {
            queued: false,
            cancelled: cancelled_during_call,
            mounted: true,
            host_dispose: true,
            dispose_calls: it.dispose_calls,
        };
        if cancelled_during_call { run_item_dispose(mounted_it) } else { mounted_it }
    }
}

/// Well-formedness invariant of a queue item.
spec fn item_inv(it: Item) -> bool {
    (it.mounted <==> it.host_dispose) // kernel register returns owner.effect(...) disposer fn
        && (it.host_dispose ==> it.dispose_calls == 0) // disposed handle was cleared before calling
        && it.dispose_calls <= 1
        && (it.cancelled ==> (!it.queued && !it.mounted && !it.host_dispose))
        && (it.mounted ==> !it.queued)
        && (it.queued ==> (!it.mounted && !it.host_dispose && it.dispose_calls == 0))
}

/// T1: fresh queued item (before mount, no cancel) satisfies item_inv.
proof fn fresh_item_inv(it: Item)
    requires
        it.queued && !it.cancelled && !it.mounted && !it.host_dispose && it.dispose_calls == 0,
    ensures item_inv(it),
{}

/// T2: cancelling a queued item removes it from the queue and leaves it unmounted.
proof fn cancel_removes_from_queue_and_unmounts(it: Item)
    requires item_inv(it) && it.queued && !it.mounted,
    ensures
        !cancel_item(it).queued && !cancel_item(it).mounted
            && cancel_item(it).cancelled && item_inv(cancel_item(it)),
{}

/// T3: disposer is idempotent — calling cancel any finite number of times never
/// calls the host disposer more than once and never re-queues the item.
spec fn cancel_many(it: Item, n: nat) -> Item
    decreases n,
{
    if n == 0 { it } else { cancel_many(cancel_item(it), (n - 1) as nat) }
}

proof fn cancel_many_cancelled_noop(c: Item, k: nat)
    requires item_inv(c) && c.cancelled,
    ensures
        cancel_many(c, k).queued == c.queued,
        cancel_many(c, k).cancelled == c.cancelled,
        cancel_many(c, k).mounted == c.mounted,
        cancel_many(c, k).host_dispose == c.host_dispose,
        cancel_many(c, k).dispose_calls == c.dispose_calls,
        item_inv(cancel_many(c, k)),
    decreases k,
{
    if k > 0 {
        let c1 = cancel_item(c);
        assert(c1.queued == c.queued && c1.cancelled == c.cancelled);
        assert(c1.mounted == c.mounted && c1.host_dispose == c.host_dispose);
        assert(c1.dispose_calls == c.dispose_calls);
        cancel_many_cancelled_noop(c1, (k - 1) as nat);
    }
}

proof fn cancel_idempotent_all_n(it: Item, n: nat)
    requires item_inv(it),
    ensures
        item_inv(cancel_many(it, n)),
        cancel_many(it, n).dispose_calls <= 1,
        (n >= 1 ==> (!cancel_many(it, n).queued && cancel_many(it, n).cancelled)),
    decreases n,
{
    if n > 0 {
        assert(cancel_item(it).cancelled);
        assert(!cancel_item(it).queued);
        assert(!cancel_item(it).mounted);
        assert(!cancel_item(it).host_dispose);
        assert(cancel_item(it).dispose_calls <= 1);
        assert(item_inv(cancel_item(it)));
        cancel_many_cancelled_noop(cancel_item(it), (n - 1) as nat);
    }
}

/// T4: an item cancelled BEFORE flush is never mounted by that flush (no zombie mount).
proof fn cancelled_item_never_mounts_on_flush(it: Item, can_reg: bool, throws: bool, during: bool)
    requires item_inv(it) && it.cancelled,
    ensures
        !flush_item(it, can_reg, throws, during).mounted
            && !flush_item(it, can_reg, throws, during).queued
            && flush_item(it, can_reg, throws, during).dispose_calls == it.dispose_calls,
{}

/// T5: after a successful flush, calling the returned disposer unmounts the host
/// route — regression theorem for old disposer-only-splices-queue bug.
proof fn dispose_after_flush_unmounts_route(it: Item, can_reg: bool)
    requires item_inv(it) && it.queued && !it.cancelled && can_reg,
    ensures
        !flush_item(it, true, false, false).queued
            && flush_item(it, true, false, false).mounted,
        !cancel_item(flush_item(it, true, false, false)).mounted
            && cancel_item(flush_item(it, true, false, false)).dispose_calls == 1
            && item_inv(cancel_item(flush_item(it, true, false, false))),
{}

/// T6: transient failure (unavailable or throw) retains an uncancelled item for
/// retry without mounting or losing its existing disposer state.
proof fn transient_failure_retains_for_retry(it: Item, can_reg: bool, throws: bool)
    requires item_inv(it) && it.queued && !it.cancelled && (!can_reg || throws),
    ensures
        flush_item(it, can_reg, throws, false).queued
            && flush_item(it, can_reg, throws, false).mounted == it.mounted
            && item_inv(flush_item(it, can_reg, throws, false)),
{}

/// T7: reentrant cancellation during original() immediately disposes the freshly
/// mounted route, leaving no ghost route behind.
proof fn reentrant_cancel_leaves_no_ghost_route(it: Item, can_reg: bool)
    requires item_inv(it) && it.queued && !it.cancelled,
    ensures
        item_inv(flush_item(it, can_reg, false, true))
            && !flush_item(it, can_reg, false, true).queued
            && (can_reg ==> !flush_item(it, can_reg, false, true).mounted),
{
    if can_reg {
        assert(flush_item(it, true, false, true).mounted == false);
        assert(flush_item(it, true, false, true).dispose_calls == 1);
    }
}

/// T8: flush output always satisfies item_inv whenever input is a queued item
/// (items in `queue` have never been mounted yet: it.queued ==> !it.mounted).
proof fn flush_preserves_item_inv(it: Item, can_reg: bool, throws: bool, during: bool)
    requires item_inv(it) && it.queued,
    ensures item_inv(flush_item(it, can_reg, throws, during)),
{}

} // verus!

fn main() {}

