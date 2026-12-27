import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { require } from "./test-loader.mjs";

const { DictationController } = require("../client/controller.ts");

async function setup(prompt, focus) {
  let push, close, result;
  const writes = [], owner = {};
  const controller = new DictationController({
    subscribe(_, __, event, options) {
      push = event;
      close = options.onClosed;
      return Object.assign(() => {}, { ready: Promise.resolve() });
    },
    async rpc() { return { ok: true }; },
  });
  const ready = controller.start({
    prompt,
    insertText(text) { writes.push(text); },
    setPrompt(text) { writes.push(text); },
    focus: focus && (() => { writes.push("focus"); return focus; }),
  }, owner, (ok, finalPrompt) => { result = { ok, finalPrompt }; });
  push({ type: "started" });
  await ready;
  return {
    writes,
    text: text => push({ type: "text", text }),
    revise: (old, text) => push({ type: "revise", old, text }),
    observe: prompt => controller.observePrompt(owner, prompt),
    enter(prompt, start, end = start) {
      controller.detach(owner, prompt, start, end);
      void controller.stop();
    },
    finish() { close({}); return result; },
  };
}

test("Enter before speech replaces the selection in memory, ignoring the next draft", async () => {
  const x = await setup("ask this now");
  x.enter("ask this now", 4, 8);
  x.observe("");
  x.observe("next draft");
  x.text("Paseo");
  x.text(" please");
  assert.deepEqual(x.finish(), { ok: true, finalPrompt: "ask Paseo please now" });
  assert.deepEqual(x.writes, []);
});

test("pending focus cannot insert after Enter, even after stream close", async () => {
  const focus = Promise.withResolvers();
  const x = await setup("ask now", focus.promise);
  x.text("Paris");
  x.text(" please");
  x.enter("ask now", 3);
  x.revise("Paris", "Paseo");
  x.text("!");
  assert.deepEqual(x.finish(), { ok: true, finalPrompt: "ask Paseo please! now" });
  focus.resolve();
  await tick();
  assert.deepEqual(x.writes, ["focus", "focus"]);
});

test("a visible first insert awaiting observation is not repeated with the queued words", async () => {
  const x = await setup("ask now");
  x.text("Paseo");
  x.text(" please");
  x.enter("ask Paseo now", 9);
  assert.deepEqual(x.finish(), { ok: true, finalPrompt: "ask Paseo please now" });
  assert.deepEqual(x.writes, [" Paseo"]);
});

test("the last rendered prompt cannot overwrite pending words or a late revision", async () => {
  const x = await setup("ask.");
  x.text("Paris");
  x.observe("ask Paris.");
  x.text(" please");
  x.enter("ask Paris.", 0);
  x.observe("ask Paris please.");
  x.revise("Paris", "Paseo");
  x.text("!");
  assert.deepEqual(x.finish(), { ok: true, finalPrompt: "ask Paseo please!." });
  assert.deepEqual(x.writes, [" Paris", "ask Paris please."]);
});
