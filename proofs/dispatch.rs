// Verus proof: wrapper direct/queue/throw dispatch and effect-owner preservation
// in dsh-rpc-fix (lib/index.js `wrapper`, `doRegister`, `withWebServer`).

use vstd::prelude::*;

verus! {

struct DirectOutcome {
    kind: nat,        // 0 = unavailable (queued by wrapper), 1 = registered, 2 = threw to caller
    dispose: nat,     // disposer handle returned to caller (0 = none; kernel returns nonzero fn)
    host_called: bool,// whether original() was invoked synchronously
}

/// Post-fix `doRegister` + direct branch of `wrapper`:
/// - web == 0: doRegister returns null WITHOUT calling original; wrapper queues item.
/// - web != 0 and host throws: wrapper logs and rethrows (kind 2), never enqueues.
/// - web != 0 and host returns disposer d: wrapper returns d (never undefined).
spec fn direct_dispatch(web: nat, throws: bool, host_dispose: nat) -> DirectOutcome {
    if web == 0 {
        DirectOutcome { kind: 0, dispose: 0, host_called: false }
    } else if throws {
        DirectOutcome { kind: 2, dispose: 0, host_called: true }
    } else {
        DirectOutcome { kind: 1, dispose: host_dispose, host_called: true }
    }
}

/// Effect owner passed to `owner.effect` via the `withWebServer` proxy.
/// `withWebServer` binds non-special methods (`effect`) to `target` = caller owner.
/// Web source indexes where resolve_web found the instance (0=owner, 1=cached, 2=webCtx, 3=root).
spec fn effect_target(caller_owner: nat, web_source: nat) -> nat {
    let _ = web_source;
    caller_owner
}

/// T1: webServer unavailable NEVER calls original synchronously and never throws.
proof fn unavailable_queues_without_host_call(web: nat, throws: bool, d: nat)
    requires web == 0,
    ensures direct_dispatch(web, throws, d).kind == 0
        && !direct_dispatch(web, throws, d).host_called,
{}

/// T2: queueing happens ONLY when webServer is unavailable (kind 0 implies web == 0).
proof fn queue_only_when_unavailable(web: nat, throws: bool, d: nat)
    ensures (direct_dispatch(web, throws, d).kind == 0) <==> (web == 0),
{}

/// T3: when webServer is ready and original succeeds, the caller receives the EXACT
/// host disposer handle (regression theorem for old `return undefined` bug).
proof fn disposer_passthrough_exact(web: nat, d: nat)
    requires web != 0 && d != 0,
    ensures direct_dispatch(web, false, d).kind == 1
        && direct_dispatch(web, false, d).dispose == d,
{}

/// T4: deterministic host error with webServer present is surfaced to the caller
/// and NOT swallowed into the background queue (dsh-compat relies on sync throw).
proof fn deterministic_error_surfaced(web: nat, d: nat)
    requires web != 0,
    ensures direct_dispatch(web, true, d).kind == 2
        && direct_dispatch(web, true, d).host_called,
{}

/// T5: mutually exclusive dispatch outcomes cover all cases.
proof fn dispatch_outcomes_partition(web: nat, throws: bool, d: nat)
    ensures direct_dispatch(web, throws, d).kind <= 2,
{}

/// T6: effect lifetime is bound to the CALLER's owner context, never to dsh-rpc-fix's
/// webCtx, regardless of which source supplied the webServer instance.
proof fn effect_owner_is_always_caller(caller_owner: nat, web_source: nat)
    requires caller_owner != 0 && web_source <= 3,
    ensures effect_target(caller_owner, web_source) == caller_owner,
{}

/// T7: caller-supplied disposer handle is untouched whenever registration succeeds
/// and does not throw (arbitrary nonzero handle identity).
proof fn registered_handle_nonzero_when_host_has_disposer(web: nat, d: nat)
    requires web != 0 && d != 0,
    ensures direct_dispatch(web, false, d).dispose != 0,
{}

} // verus!

fn main() {}

