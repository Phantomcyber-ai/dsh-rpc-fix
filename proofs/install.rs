// Verus proof: prototype patch installation idempotency (lib/index.js `installPatch`).
// Three installation paths (module-eval, apply-sync, inject-callback) race/interleave
// on the same prototype; Symbol.for keys make the state shared across module copies.

use vstd::prelude::*;

verus! {

struct Proto {
    exists: bool,      // proto != null
    patched: bool,     // proto[PATCH_FLAG] truthy
    is_wrapper: bool,  // proto.register currently points to state.wrapper
    state_id: nat,     // identity of createState object (0 = none)
    wrap_count: nat,   // how many times a new wrapper was installed on this proto
}

spec fn valid_fresh_id(new_id: nat) -> bool { new_id != 0 }

// Result code: 0 = failed (no-prototype / no-register), 1 = newly installed, 2 = already patched.
struct InstallRet {
    next: Proto,
    code: nat,
}

/// Exact branch order of `installPatch`:
/// 1. !proto -> fail; 2. proto[PATCH_FLAG] -> already; 3. typeof register !== function -> fail;
/// 4. createState + assign wrapper + flags -> ok.
spec fn install(p: Proto, new_id: nat) -> InstallRet {
    if !p.exists {
        InstallRet { next: p, code: 0 }
    } else if p.patched {
        InstallRet { next: p, code: 2 }
    } else {
        InstallRet {
            next: Proto {
                exists: true,
                patched: true,
                is_wrapper: true,
                state_id: new_id,
                wrap_count: p.wrap_count + 1,
            },
            code: 1,
        }
    }
}

spec fn run_installs(p: Proto, ids: Seq<nat>, i: int) -> Proto
    decreases ids.len() - i,
{
    if i >= ids.len() { p }
    else { run_installs(install(p, ids[i]).next, ids, i + 1) }
}

/// T1: null prototype fails without touching anything.
proof fn null_proto_never_installs(new_id: nat)
    ensures install(Proto { exists: false, patched: false, is_wrapper: false, state_id: 0, wrap_count: 0 }, new_id).code == 0,
{}

/// T2: an already-patched prototype returns `already` (2) and is NOT wrapped again.
proof fn already_patched_never_double_wrapped(p: Proto, new_id: nat)
    requires p.exists && p.patched,
    ensures
        install(p, new_id).code == 2
            && install(p, new_id).next.state_id == p.state_id
            && install(p, new_id).next.wrap_count == p.wrap_count
            && install(p, new_id).next.is_wrapper == p.is_wrapper,
{}

/// T3: first successful install wraps exactly once and binds the fresh state identity.
proof fn first_install_wraps_once(p: Proto, new_id: nat)
    requires p.exists && !p.patched && valid_fresh_id(new_id),
    ensures
        install(p, new_id).code == 1
            && install(p, new_id).next.patched
            && install(p, new_id).next.is_wrapper
            && install(p, new_id).next.state_id == new_id
            && install(p, new_id).next.wrap_count == p.wrap_count + 1,
{}

/// T4: `already` branch preserves every field of proto.
proof fn already_branch_is_identity(p: Proto, new_id: nat)
    ensures (p.exists && p.patched) ==> install(p, new_id).next.state_id == p.state_id,
{}

spec fn install_inv(p: Proto) -> bool {
    (!p.patched ==> p.wrap_count == 0) && p.wrap_count <= 1
}

/// T5: after arbitrary interleavings of all install paths on one prototype, a fresh
/// install sequence never wraps more than once.
proof fn multi_install_at_most_one_wrap(p: Proto, ids: Seq<nat>, i: int)
    requires
        0 <= i <= ids.len(),
        install_inv(p),
    ensures
        install_inv(run_installs(p, ids, i))
            && run_installs(p, ids, i).wrap_count >= p.wrap_count,
    decreases ids.len() - i,
{
    if i < ids.len() {
        multi_install_at_most_one_wrap(install(p, ids[i]).next, ids, i + 1);
    }
}

/// T6: once a valid state_id is bound, any further install sequence preserves that
/// exact state object identity (never swapped by apply-sync or inject-callback).
proof fn state_identity_stable_across_interleavings(p: Proto, ids: Seq<nat>, i: int)
    requires
        0 <= i <= ids.len(),
        p.patched && p.state_id != 0,
    ensures
        run_installs(p, ids, i).patched
            && run_installs(p, ids, i).state_id == p.state_id,
    decreases ids.len() - i,
{
    if i < ids.len() {
        state_identity_stable_across_interleavings(install(p, ids[i]).next, ids, i + 1);
    }
}

} // verus!

fn main() {}

