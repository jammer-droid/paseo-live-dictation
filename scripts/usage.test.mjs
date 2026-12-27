import assert from "node:assert/strict";
import { test } from "node:test";
import { require } from "./test-loader.mjs";

const { tokenPassUsage, fetchTokenPass } = require("../server/usage.ts");
const resets_at = "2027-01-22T08:00:00.000Z";
const credits = token_pass => fetchTokenPass("mock", async () => Response.json({
  balance: "100", total_used: "20", token_pass,
}));

test("only the monthly Token Pass allowance appears in Paseo Usage", async () => {
  const report = await fetchTokenPass("mock", async (url, options) => {
    assert.equal(url, "https://ai-gateway.vercel.sh/v1/credits");
    assert.equal(options.headers.Authorization, "Bearer mock");
    assert.equal(options.redirect, "error");
    return Response.json({ token_pass: { granted: "5", remaining: "4.825", resets_at, window: { limit: "1", used: "0.5" } } });
  });
  assert.equal(report.status, "available");
  assert.equal(report.windows.length, 1);
  const [monthly] = report.windows;
  assert.equal(monthly.id, "monthly");
  assert.equal(monthly.usedPct, 3.5);
  assert.equal(monthly.remainingPct, 96.5);
  assert.equal(monthly.resetsAt, resets_at);
});

test("credits are team-wide, not associated with the focused session", async () => {
  assert.deepEqual(await tokenPassUsage.discover({ kind: "session", provider: "omp", env: {} }), []);
  assert.equal((await credits({ granted: "20", remaining: "0" })).windows[0].usedPct, 100);
  assert.equal((await credits({ granted: 20, remaining: 20 })).windows[0].usedPct, 0);
});

test("missing allowance never produces a guessed percent, even with a five-hour window", async () => {
  for (const pass of [null, { granted: "0", remaining: "0" }, { granted: "5", remaining: null },
    { remaining: "2", window: { limit: "1" } }, { granted: "5", remaining: "" }]) {
    assert.equal((await credits(pass)).status, "unavailable");
  }
});

test("provider failures do not expose response bodies or request data", async () => {
  const rejected = await fetchTokenPass("mock", async () => new Response("private", { status: 403 }));
  assert.deepEqual(rejected, { status: "unavailable", problem: { kind: "rejected", status: 403 } });
  for (const request of [async () => { throw new Error("private"); }, async () => new Response("private", { status: 500 })]) {
    const report = await fetchTokenPass("mock", request);
    assert.equal(report.status, "error");
    assert.doesNotMatch(JSON.stringify(report), /private|mock/);
  }
});
