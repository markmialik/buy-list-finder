/*
 * fake-supabase.js - stands in for the real Supabase API during the browser tests.
 *
 * The page talks to Supabase through supabase-js, which is just HTTPS underneath. These
 * tests catch those requests and answer them the way the real server would, so no real
 * account and no network are needed, and nothing in the real database can be touched.
 *
 * It answers the small part of the API this app actually uses:
 *   - sign in, sign out, who am I            (/auth/v1/...)
 *   - items: read, add, change, delete       (/rest/v1/items)
 *   - settings: read, change                 (/rest/v1/settings)
 *   - set_item_order                         (/rest/v1/rpc/set_item_order)
 *
 * It is deliberately strict: a request that the real server would refuse (a column that
 * does not exist, a wrong password, no sign-in) is refused here too, so a test cannot
 * pass against a mistake the real site would hit.
 */
"use strict";

// The columns an owner is allowed to send. The real database has rules that stop the page
// from writing the research columns; this list is how the fake enforces the same thing.
const OWNER_FIELDS = new Set([
  "name", "search_on", "status", "priority", "category", "condition",
  "min_price", "max_price", "distance_mi", "what_counts", "ebay_alert", "fb_alert",
  "my_target", "my_notes",
]);
const AGENT_FIELDS = new Set([
  "suggested_target", "usual_price", "sold_low", "sold_high", "sales_found",
  "confidence", "research_notes", "researched_at", "researched_by",
]);
const ITEM_COLUMNS = new Set([
  ...OWNER_FIELDS, ...AGENT_FIELDS, "id", "list_order", "created_at", "updated_at",
]);

const EMAIL = "tester@example.com";
const PASSWORD = "right-password";

function makeFake(seed, options = {}) {
  const state = {
    items: JSON.parse(JSON.stringify(seed.items || [])),
    settings: JSON.parse(JSON.stringify(seed.settings || { id: 1, default_fb_radius_mi: 40 })),
    signedIn: false,
    nextId: Math.max(0, ...(seed.items || []).map((i) => i.id)) + 1,
    calls: [],          // every request, for a test to look at afterwards
    refused: [],        // the ones the fake turned down, with the reason
  };

  const json = (body, status = 200, headers = {}) => ({
    status,
    contentType: "application/json",
    headers: { "access-control-allow-origin": "*", ...headers },
    body: JSON.stringify(body),
  });
  const refuse = (what, status, body) => {
    state.refused.push(`${status} ${what}: ${JSON.stringify(body).slice(0, 160)}`);
    return json(body, status);
  };

  const session = () => ({
    access_token: "test-token", token_type: "bearer", expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: "test-refresh",
    user: { id: "11111111-1111-4111-8111-111111111111", email: EMAIL, aud: "authenticated",
            role: "authenticated", app_metadata: {}, user_metadata: {} },
  });

  // ----- the bits of PostgREST this app uses -----
  function filtersOf(url) {
    const out = [];
    for (const [key, value] of url.searchParams) {
      if (["select", "order", "limit", "offset", "columns", "on_conflict"].includes(key)) continue;
      const m = /^(eq|neq|gt|lt|gte|lte|is)\.(.*)$/.exec(value);
      if (m) out.push({ column: key, op: m[1], value: m[2] });
    }
    return out;
  }
  const matches = (row, f) => {
    const have = row[f.column];
    if (f.op === "eq") return String(have) === f.value;
    if (f.op === "is") return f.value === "null" ? have === null || have === undefined : String(have) === f.value;
    if (f.op === "neq") return String(have) !== f.value;
    return true;
  };
  function sorted(rows, url) {
    const order = url.searchParams.getAll("order").join(",");
    if (!order) return rows;
    const keys = order.split(",").filter(Boolean).map((part) => {
      const bits = part.split(".");
      return { column: bits[0], down: bits.includes("desc"), nullsFirst: bits.includes("nullsfirst") };
    });
    return [...rows].sort((a, b) => {
      for (const k of keys) {
        const x = a[k.column], y = b[k.column];
        const xNull = x === null || x === undefined, yNull = y === null || y === undefined;
        if (xNull || yNull) {
          if (xNull && yNull) continue;
          return (xNull ? 1 : -1) * (k.nullsFirst ? -1 : 1);
        }
        if (x === y) continue;
        return (x < y ? -1 : 1) * (k.down ? -1 : 1);
      }
      return 0;
    });
  }

  async function handle(route) {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    state.calls.push(`${method} ${path}${url.search}`);

    if (method === "OPTIONS") {
      return route.fulfill({ status: 204, headers: {
        "access-control-allow-origin": "*", "access-control-allow-headers": "*",
        "access-control-allow-methods": "GET,POST,PATCH,DELETE,OPTIONS" } });
    }

    // ---------- sign in / out ----------
    if (path.startsWith("/auth/v1/token")) {
      const body = request.postDataJSON() || {};
      if (body.grant_type === "refresh_token") return route.fulfill(json(session()));
      if (body.email !== EMAIL || body.password !== PASSWORD) {
        return route.fulfill(refuse("sign in", 400,
          { error: "invalid_grant", error_description: "Invalid login credentials",
            message: "Invalid login credentials" }));
      }
      state.signedIn = true;
      return route.fulfill(json(session()));
    }
    if (path.startsWith("/auth/v1/logout")) { state.signedIn = false; return route.fulfill({ status: 204 }); }
    if (path.startsWith("/auth/v1/user")) {
      if (!state.signedIn) return route.fulfill(refuse("who am I", 401, { message: "invalid claim" }));
      if (method === "PUT") return route.fulfill(json(session().user));
      return route.fulfill(json(session().user));
    }

    // Everything below needs a signed-in session, exactly like the real rules.
    const auth = request.headers()["authorization"] || "";
    if (!auth.includes("test-token") || !state.signedIn) {
      return route.fulfill(refuse(`${method} ${path}`, 401,
        { code: "42501", message: "JWT expired or missing" }));
    }

    // ---------- the list order function ----------
    if (path === "/rest/v1/rpc/set_item_order") {
      const ids = (request.postDataJSON() || {}).ordered_ids;
      if (!Array.isArray(ids)) return route.fulfill(refuse("set_item_order", 400,
        { message: "ordered_ids must be an array" }));
      ids.forEach((id, at) => {
        const row = state.items.find((i) => String(i.id) === String(id));
        if (row) row.list_order = at + 1;
      });
      return route.fulfill(json(null));
    }

    const table = path.replace("/rest/v1/", "");
    if (table !== "items" && table !== "settings") {
      return route.fulfill(refuse(`${method} ${table}`, 404,
        { message: `relation "public.${table}" does not exist` }));
    }
    const prefer = request.headers()["prefer"] || "";
    const wantsOne = (request.headers()["accept"] || "").includes("pgrst.object");
    const rowsOf = () => (table === "items" ? state.items : [state.settings]);
    const picked = () => rowsOf().filter((row) => filtersOf(url).every((f) => matches(row, f)));
    const answer = (rows) => {
      if (!wantsOne) return route.fulfill(json(rows));
      if (rows.length === 1) return route.fulfill(json(rows[0]));
      if (rows.length === 0 && prefer.includes("return=representation") === false) {
        return route.fulfill(json(null, 200));   // maybeSingle with nothing found
      }
      return route.fulfill(refuse("single row", 406,
        { message: `JSON object requested, multiple (or no) rows returned` }));
    };

    if (method === "GET") return answer(sorted(picked(), url));

    const sent = request.postDataJSON() || {};
    const fields = Array.isArray(sent) ? sent[0] : sent;
    for (const key of Object.keys(fields || {})) {
      if (table === "items" && !ITEM_COLUMNS.has(key)) {
        return route.fulfill(refuse(`${method} items`, 400,
          { code: "PGRST204", message: `Could not find the '${key}' column of 'items' in the schema cache` }));
      }
      if (table === "items" && AGENT_FIELDS.has(key)) {
        return route.fulfill(refuse(`${method} items`, 403,
          { code: "42501", message: `the page may not write ${key}` }));
      }
    }

    if (method === "POST") {
      // The database puts a new item at place 1 and pushes everything else down.
      const row = { id: state.nextId++, list_order: 1, created_at: new Date().toISOString(),
                    updated_at: new Date().toISOString(), name: "", search_on: "both",
                    status: "hunting", priority: "normal", condition: "any", ...fields };
      if (row.list_order === 1) for (const other of state.items) {
        if (other.list_order !== null && other.list_order !== undefined) other.list_order += 1;
      }
      state.items.push(row);
      return answer([row]);
    }
    if (method === "PATCH") {
      const rows = picked();
      for (const row of rows) Object.assign(row, fields, { updated_at: new Date().toISOString() });
      return answer(rows);
    }
    if (method === "DELETE") {
      const rows = picked();
      state[table === "items" ? "items" : "settings"] = table === "items"
        ? state.items.filter((row) => !rows.includes(row)) : state.settings;
      return answer(rows.map((r) => ({ id: r.id })));
    }
    return route.fulfill(refuse(`${method} ${table}`, 405, { message: "not allowed" }));
  }

  return { handle, state, EMAIL, PASSWORD };
}

module.exports = { makeFake, EMAIL, PASSWORD };
