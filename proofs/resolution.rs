// Verus proof: webServer resolution & owner proxy in dsh-rpc-fix (lib/index.js).
// Mirrors `reflectGet`, `resolveWebServer`, and `withWebServer` lookup traps.
// Integer encoding: service instance handle 0 = unavailable/undefined (or threw),
// nonzero = concrete webServer/service instance identity.

use vstd::prelude::*;

verus! {

/// `reflectGet(ctxLike, 'webServer')`:
/// try ctx.reflect.get -> ctx.get -> direct property read, falling through on
/// throw or `undefined` (0), never letting a broken accessor abort resolution.
spec fn reflect_get(r: nat, g: nat, p: nat) -> nat {
    if r != 0 { r } else if g != 0 { g } else if p != 0 { p } else { 0 }
}

/// `resolveWebServer(owner)` (post-fix):
/// owner scope first (respects caller isolate('webServer')), then cached instance,
/// then captured webCtx's service, then rootCtx's service.
spec fn resolve_web(owner_v: nat, cached: nat, webctx_v: nat, root_v: nat) -> nat {
    if owner_v != 0 { owner_v }
    else if cached != 0 { cached }
    else if webctx_v != 0 { webctx_v }
    else if root_v != 0 { root_v }
    else { 0 }
}

/// `withWebServer` property trap for `prop === 'webServer'`.
spec fn proxy_web_prop(web: nat) -> nat { web }

/// `withWebServer` `get` method trap: `get('webServer')` returns `web` directly
/// (covers 0.3.0-rc.x `owner.get("webServer")`), other names delegate to owner.get.
spec fn proxy_get(web: nat, base_get: nat, name_is_webserver: bool) -> nat {
    if name_is_webserver { web } else { base_get }
}

/// T1: reflect.get wins when it yields a service.
proof fn reflect_first_wins(r: nat, g: nat, p: nat)
    requires r != 0,
    ensures reflect_get(r, g, p) == r,
{}

/// T2: undefined (or throwing) reflect.get falls through to ctx.get, not to 0.
proof fn reflect_undefined_falls_through_to_get(r: nat, g: nat, p: nat)
    requires r == 0 && g != 0,
    ensures reflect_get(r, g, p) == g,
{}

/// T3: both methods failing (throw/undefined) fall through to direct property read.
proof fn methods_missing_fallthrough_to_property(r: nat, g: nat, p: nat)
    requires r == 0 && g == 0,
    ensures reflect_get(r, g, p) == p,
{}

/// T4: resolution returns 0 iff all three lookups yielded nothing.
proof fn reflect_none_iff_all_zero(r: nat, g: nat, p: nat)
    ensures (reflect_get(r, g, p) == 0) <==> (r == 0 && g == 0 && p == 0),
{}

/// T5: a throwing property read (0) never yields a nonzero fake handle.
proof fn reflect_never_invents_handle(r: nat, g: nat, p: nat)
    ensures reflect_get(r, g, p) == 0 || reflect_get(r, g, p) == r
        || reflect_get(r, g, p) == g || reflect_get(r, g, p) == p,
{}

/// T6: caller's own owner-scope webServer always beats cached/captured/root sources.
proof fn resolve_owner_priority(owner_v: nat, cached: nat, webctx_v: nat, root_v: nat)
    requires owner_v != 0,
    ensures resolve_web(owner_v, cached, webctx_v, root_v) == owner_v,
{}

/// T7: resolveWebServer finds a service whenever ANY source can supply one (no lost early scope).
proof fn resolve_total_when_any_source_available(owner_v: nat, cached: nat, webctx_v: nat, root_v: nat)
    requires owner_v != 0 || cached != 0 || webctx_v != 0 || root_v != 0,
    ensures resolve_web(owner_v, cached, webctx_v, root_v) != 0,
{}

/// T8: resolveWebServer returns 0 iff every source is absent (never invents or drops).
proof fn resolve_none_iff_all_sources_absent(owner_v: nat, cached: nat, webctx_v: nat, root_v: nat)
    ensures
        (resolve_web(owner_v, cached, webctx_v, root_v) == 0)
            <==> (owner_v == 0 && cached == 0 && webctx_v == 0 && root_v == 0),
{}

/// T9: property `proxy.webServer` and method `proxy.get('webServer')` resolve identically.
proof fn property_and_get_agree(web: nat, base_get: nat)
    requires web != 0,
    ensures proxy_web_prop(web) == web && proxy_get(web, base_get, true) == web,
{}

/// T10: non-webServer `get(name)` calls pass through unchanged (no service shadowing).
proof fn non_web_get_passthrough(web: nat, base_get: nat)
    ensures proxy_get(web, base_get, false) == base_get,
{}

} // verus!

fn main() {}

