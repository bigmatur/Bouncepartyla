const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

function loadRoute(relativePath, options = {}) {
  const filename = path.resolve(process.cwd(), relativePath);
  const source = fs.readFileSync(filename, "utf8");
  assert.match(source, /from "@supabase\/supabase-js"/);
  assert.doesNotMatch(source, /staging-direct-client/);
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021 },
  }).outputText;
  const queries = [];
  const scopedQueries = [];
  const markerCalls = [];
  const colorCalls = [];
  const optionCalls = [];
  const session = {
    auth: { getUser: async () => ({ data: { user: options.invalidToken ? null : { id: "staff-test-user" } }, error: null }) },
    from(table) {
      const call = { table };
      scopedQueries.push(call);
      return {
        select(columns) { call.columns = columns; return this; },
        eq(column, value) { call.eq = [column, value]; return this; },
        in(column, values) { call.in = [column, values]; return Promise.resolve({ data: options.markerRows || [], error: options.scopeError || null }); },
        maybeSingle() { return Promise.resolve({ data: options.visibleBooking || null, error: options.scopeError || null }); },
      };
    },
  };
  const service = {
    from(table) {
      const query = {
        select() { return this; }, eq() { return this; }, order() { return this; }, limit() { return this; },
        maybeSingle() { return Promise.resolve(result()); },
        in() { return Promise.resolve({ data: options.normalMarkerRows || [], error: null }); },
        then(resolve, reject) { return Promise.resolve(result()).then(resolve, reject); },
      };
      const result = () => options.error
        ? { data: null, error: { message: "database error" } }
        : { data: table === "bookings" && relativePath.includes("[id]")
          ? { id: "booking", total_amount: 100 } : (options.normalBookings || []), error: null };
      queries.push(table);
      return query;
    },
  };
  const modules = {
    "next/server": { NextResponse: { json: (body, init) => Response.json(body, init) } },
    "@supabase/supabase-js": { createClient: () => session },
    "@/lib/auth/access": {
      getUnifiedAccess: async () => ({ user: { id: options.actorId || "staff-test-user" }, isActive: !options.inactive, role: options.role || "admin", can: permission => !options.denied && (permission !== "bookings.view_internal_notes" || options.notes !== false) }),
      isStaffRole: role => role === "admin",
    },
    "@/lib/supabase/service": { createServiceClient: () => service },
    "@/lib/booking/operational-option-details": { loadOperationalOptionDetails: async (...args) => { optionCalls.push(args); if (options.optionError) throw new Error("Lookup failed"); return new Map(options.optionResults || []); } },
    "@/lib/booking/booking-marker-colors": { loadBookingMarkerColors: async (db, ids, mode, notes) => { colorCalls.push({ids:Array.from(ids),mode,notes}); assert.equal(db, service); assert.deepEqual(Array.from(ids), ids.length ? [A] : []); return new Map(Array.from(ids, id => [id, "#2f6fa3"])); } },
    "@/lib/booking/booking-marker-icons": { loadBookingMarkerIcons: async (...args) => { markerCalls.push(args); if (options.markerError) throw new Error("Lookup failed"); return { byBookingId: new Map(options.markerResults || []) }; } },

  };
  const exports = {};
  vm.runInNewContext(js, {
    exports, require: (name) => {
      if (!(name in modules)) throw new Error(`Unexpected dependency: ${name}`);
      return modules[name];
    },
    process: { env: { NEXT_PUBLIC_SUPABASE_URL: "https://example.test", NEXT_PUBLIC_SUPABASE_ANON_KEY: "test" } },
    URL, Response,
  }, { filename });
  return { route: exports, queries, scopedQueries, markerCalls, colorCalls, optionCalls, service };
}

const ROUTE = "src/app/api/admin/mobile/bookings/list/route.ts";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
async function request(query, options = {}, authorized = true) {
  const ctx = loadRoute(ROUTE, options);
  const response = await ctx.route.GET(new Request("https://example.test/api?" + query, {
    headers: authorized ? { authorization: "Bearer token" } : {},
  }));
  assert.equal(response.headers.get("cache-control"), "private, no-store, max-age=0");
  return { ...ctx, status: response.status, body: await response.json() };
}

test("Both modes enforce authentication and staff permissions", async () => {
  for (const query of ["optionBookingId=" + A, "markerBookingIds=" + A]) {
    for (const [options, authorized, status] of [
      [{}, false, 401],
      [{ invalidToken: true }, true, 401],
      [{ inactive: true }, true, 403],
      [{ denied: true }, true, 403],
      [{ role: "customer" }, true, 403],
      [{ actorId: "different-user" }, true, 403],
    ]) {
      const r = await request(query, options, authorized);
      assert.equal(r.status, status);
      assert.equal(r.body.success, false);
      assert.equal(r.queries.length + r.scopedQueries.length + r.markerCalls.length + r.optionCalls.length, 0);
    }
  }
});

test("Invalid and conflicting parameters are rejected before database reads", async () => {
  for (const query of [
    "optionBookingId=invalid",
    "markerBookingIds=invalid",
    "optionBookingId=" + A + "&bookingId=" + B,
    "markerBookingIds=" + A + "&eventDate=2026-12-23",
    "optionBookingId=" + A + "&markerBookingIds=" + B,
    "markerBookingIds=" + Array(51).fill(A).join(","),
  ]) {
    const r = await request(query);
    assert.equal(r.status, 400);
    assert.equal(r.queries.length + r.scopedQueries.length + r.markerCalls.length + r.optionCalls.length, 0);
  }
});

test("Option details require a visible booking", async () => {
  for (const [options, status] of [
    [{}, 404],
    [{ visibleBooking: { id: B } }, 404],
    [{ scopeError: { message: "Database error" } }, 503],
  ]) {
    const r = await request("optionBookingId=" + A, options);
    assert.equal(r.status, status);
    assert.equal(r.optionCalls.length, 0);
    assert.equal(r.queries.length, 0);
    assert.deepEqual(Array.from(r.scopedQueries[0].eq), ["id", A]);
    assert.equal(r.scopedQueries[0].table, "bookings");
    assert.equal(r.scopedQueries[0].columns, "id");
  }
});

test("Option details return only the requested booking data", async () => {
  const details = [{ id: "option-1", label: "Pink", text: "Light pink" }];
  const r = await request("optionBookingId=" + A.toUpperCase(), {
    visibleBooking: { id: A }, optionResults: [[A, details], [B, [{ id: "hidden" }]]],
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { success: true, data: { bookingId: A, details } });
  assert.equal(r.optionCalls.length, 1);
  assert.equal(r.optionCalls[0][0], r.service);
  assert.deepEqual(Array.from(r.optionCalls[0][1]), [A]);
  assert.deepEqual(r.optionCalls[0].slice(2), [true, true, true]);
  assert.equal(r.queries.length, 0);
  const failed = await request("optionBookingId=" + A, { visibleBooking: { id: A }, optionError: true });
  assert.equal(failed.status, 503);
  const empty = await request("optionBookingId=" + A, { visibleBooking: { id: A } });
  assert.deepEqual(empty.body, { success: true, data: { bookingId: A, details: [] } });
});

test("Marker mode scopes and deduplicates requested booking IDs", async () => {
  const icons = [{ id: "icon-1", label: "Pink", publicUrl: "https://example.test/icon.png" }];
  const r = await request("markerBookingIds=" + [A.toUpperCase(), A, B].join(","), {
    markerRows: [{ id: A, customers: [{ email: "private@example.test" }], total_amount: 999 }, { id: C }],
    markerResults: [[A, icons], [B, icons], [C, icons]],
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { success: true, data: { bookings: [{ id: A, markerIcons: icons, markerColor: "#2f6fa3" }] } });
  assert.equal(r.scopedQueries.length, 1);
  assert.equal(r.scopedQueries[0].table, "bookings");
  assert.equal(r.scopedQueries[0].in[0], "id");
  assert.deepEqual(Array.from(r.scopedQueries[0].in[1]), [A, B]);
  assert.equal(r.markerCalls.length, 1);
  assert.equal(r.markerCalls[0][0], r.service);
  assert.deepEqual(Array.from(r.markerCalls[0][1], row => row.id), [A]);
  assert.equal(r.queries.length + r.optionCalls.length, 0);
});

test("Marker failures preserve the empty response without exposing data", async () => {
  for (const options of [{ scopeError: { message: "failed" } }, { markerRows: [{ id: A }], markerError: true }, {}]) {
    const r = await request("markerBookingIds=" + A, options);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { success: true, data: { bookings: [] } });
    assert.equal(r.queries.length + r.optionCalls.length, 0);
    if (options.scopeError) assert.equal(r.markerCalls.length, 0);
  }
});

test("Normal list does not invoke modifier enrichment", async () => {
  const r = await request("");
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.data.bookings, []);
  assert.equal(r.markerCalls.length + r.optionCalls.length + r.scopedQueries.length, 0);
  assert.ok(r.queries.includes("bookings"));
});
test("Legacy booking list preserves marker icons", async () => {
  const r = await request("", {normalBookings:[{id:A}], normalMarkerRows:[{id:A}], markerResults:[[A,[{id:"icon-1"}]]]});
  assert.equal(r.status,200); assert.deepEqual(r.body.data.bookings[0].markerIcons,[{id:"icon-1"}]); assert.equal(r.body.data.bookings[0].markerColor,"#2f6fa3"); assert.equal(r.markerCalls.length,1); assert.equal(r.optionCalls.length+r.scopedQueries.length,0); });

test("Booking and calendar marker modes respect notes permissions",async()=>{
  for(const mode of ["bookings","calendar"]) {
    for(const notes of [true,false]) {
      const r=await request("markerBookingIds="+A+"&markerMode="+mode,{markerRows:[{id:A}],notes});
      assert.equal(r.status,200);
      assert.deepEqual(r.colorCalls,[{ids:[A],mode,notes}]);
      assert.equal(r.body.data.bookings[0].markerColor,"#2f6fa3");
    }
  }
});
test("Invalid marker modes are rejected before reads",async()=>{
  for(const mode of ["routes","picking","invalid",""]) {
    const r=await request("markerBookingIds="+A+"&markerMode="+mode);
    assert.equal(r.status,400);
    assert.equal(r.queries.length+r.scopedQueries.length+r.colorCalls.length+r.markerCalls.length,0);
  }
});
test("Legacy marker requests default to bookings mode",async()=>{
  const r=await request("markerBookingIds="+A,{markerRows:[{id:A}],notes:false});
  assert.equal(r.status,200);
  assert.deepEqual(r.colorCalls,[{ids:[A],mode:"bookings",notes:false}]);
});
