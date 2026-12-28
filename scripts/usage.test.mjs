import assert from "node:assert/strict";
import { test } from "node:test";
import { require } from "./test-loader.mjs";

const { tokenPassUsage, fetchTokenPass } = require("../server/usage.ts");
const resets_at = "2027-01-22T08:00:00.000Z";
const credits = token_pass => fetchTokenPass("mock", async () => Response.json({
  balance: "100", total_used: "20", token_pass,
}));

test("one credits request exposes two independently pinnable Token Pass windows", async () => {
  const windowReset = "2026-12-28T13:00:00.000Z";
  let requests = 0;
  const report = await fetchTokenPass("mock", async (url, options) => {
    requests++;
    assert.equal(url, "https://ai-gateway.vercel.sh/v1/credits");
    assert.equal(options.headers.Authorization, "Bearer mock");
    assert.equal(options.redirect, "error");
    return Response.json({ token_pass: {
      granted: "5", remaining: "4.817205677", resets_at,
      window: { limit: "1", used: "0.0057514542", resets_at: windowReset },
    } });
  });
  assert.equal(requests, 1);
  assert.equal(report.status, "available");
  assert.deepEqual(report.windows, [
    { id: "monthly", label: "월간", shortLabel: "월간", summary: true,
      usedPct: 3.66, remainingPct: 96.34, resetsAt: resets_at },
    { id: "five_hour", label: "5시간", shortLabel: "5h", summary: true,
      durationSeconds: 18000, usedPct: 0.58, remainingPct: 99.42, resetsAt: windowReset },
  ]);
});

test("credits are team-wide, not associated with the focused session", async () => {
  assert.deepEqual(await tokenPassUsage.discover({ kind: "session", provider: "omp", env: {} }), []);
  assert.equal((await credits({ granted: "20", remaining: "0" })).windows[0].usedPct, 100);
  assert.equal((await credits({ granted: 20, remaining: 20 })).windows[0].usedPct, 0);
});

test("an absent or invalid window cannot hide the other window or supply its reset", async () => {
  for (const window of [undefined, null, { limit: 0, used: 1 }, { limit: 1, used: null },
    { limit: "1", used: "0x1", resets_at }]) {
    const report = await credits({ granted: 5, remaining: 6, resets_at: null, window });
    assert.deepEqual(report.windows.map(w => [w.id, w.usedPct, w.resetsAt]), [["monthly", 0, null]]);
  }
  for (const pass of [{}, { remaining: 1 }, { granted: 0, remaining: 1 },
    { granted: 5, remaining: null, resets_at }, { granted: 5, remaining: -1 }]) {
    const report = await credits({ ...pass, window: { limit: 1, used: 2, resets_at: null } });
    assert.deepEqual(report.windows.map(w => [w.id, w.usedPct, w.resetsAt]), [["five_hour", 100, null]]);
  }
});

test("neither valid allowance means unavailable, never a guess from gateway credits", async () => {
  for (const pass of [null, { granted: "0", remaining: "0" }, { granted: "5", remaining: null },
    { remaining: "2", window: { limit: "1" } }, { granted: "5", remaining: "" }]) {
    const report = await credits(pass);
    assert.equal(report.status, "unavailable");
    assert.equal(report.problem.kind, "no_quota");
  }
});

test("provider failures do not expose response bodies or request data", async () => {
  for (const status of [401, 403]) {
    const rejected = await fetchTokenPass("mock", async () => new Response("private", { status }));
    assert.deepEqual(rejected, { status: "unavailable", problem: { kind: "rejected", status } });
  }
  for (const request of [async () => { throw new Error("private"); }, async () => new Response("private"),
    async () => new Response("private", { status: 500 })]) {
    const report = await fetchTokenPass("mock", request);
    assert.equal(report.status, "error");
    assert.doesNotMatch(JSON.stringify(report), /private|mock/);
  }
});
