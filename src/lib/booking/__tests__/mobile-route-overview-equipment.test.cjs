const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
test("Route overview selects equipment summary", () => {
  const source = fs.readFileSync("src/app/mobile/route-overview/page.tsx", "utf8");
  assert.match(source, /\.select\("[^"]*items_summary[^"]*"\)/);
});
test("Route overview renders nonempty equipment summary", () => {
  const source = fs.readFileSync("src/app/mobile/route-overview/RouteOverviewClient.tsx", "utf8");
  assert.ok(source.includes("stop.items_summary?.trim()"));
  assert.ok(source.includes("{stop.items_summary.trim()}"));
  assert.ok(source.includes("whitespace-pre-line"));
});
