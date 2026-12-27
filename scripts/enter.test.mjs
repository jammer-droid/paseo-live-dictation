import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { require } from "./test-loader.mjs";

const { watchEnter } = require("../client/web.ts");
const { DictationController } = require("../client/controller.ts");
const { correctionRpc } = require("../shared/correction.ts");

async function setup(t, {
  separate = false, otherTab = false, stale = false, context = "agent", buttonLabel = "메시지 보내기", delay = 0,
  attached = false, failSend = false,
} = {}) {
  let keydown, push, close, focused;
  const calls = [], sent = [], response = Promise.withResolvers();
  let frames = 0, pending;
  globalThis.requestAnimationFrame = callback => queueMicrotask(() => {
    if (pending && ++frames >= delay) { field.value = pending; pending = undefined; }
    callback();
  });
  const button = {
    getAttribute(name) { return name === "aria-label" ? buttonLabel : null; },
    matches() { return false; },
    click() { sent.push(field.value); },
  };
  const root = { querySelectorAll() { return [button]; }, querySelector() { return attached ? {} : null; } };
  globalThis.HTMLTextAreaElement = class {
    isConnected = true;
    value = "";
    closest() { return root; }
    getAttribute() { return null; }
  };
  const field = new HTMLTextAreaElement();
  globalThis.document = {
    activeElement: field,
    body: {},
    hasFocus: () => true,
    addEventListener(_, fn) { keydown = fn; },
    removeEventListener() { keydown = null; },
  };
  function press(options = {}) {
    let blocked = false;
    keydown({ target: field, key: "Enter", preventDefault() { blocked = true; }, stopImmediatePropagation() {}, ...options });
    return blocked;
  }
  const owner = {};
  const composer = {
    context,
    get prompt() { return field.value; },
    insertText(text) { field.value += text; controller.observePrompt(owner, field.value); },
    setPrompt(text) {
      if (delay) { pending = text; frames = 0; }
      else field.value = text;
    },
  };
  const sdkInput = separate ? Object.create(composer) : composer;
  const other = { ...composer };
  focused = sdkInput;
  const client = {
    paseo: { agents: { ref: agentId => ({ async send(text, options) {
      assert.equal(agentId, "chat");
      assert.equal(options.activeTurnBehavior, "queue");
      if (failSend) throw new Error("offline");
      sent.push(text);
    } }) } },
    composers: ({ agentId }) => [agentId === "chat" ? sdkInput : agentId === "other" ? other : focused],
    subscribe(_, __, event, options) {
      push = event;
      close = options.onClosed;
      return Object.assign(() => {}, { ready: Promise.resolve() });
    },
    async rpc(method, data) {
      if (method !== correctionRpc) return { ok: true };
      calls.push(data);
      return response.promise;
    },
  };
  const controller = new DictationController(client);
  const hook = watchEnter(client, controller);
  const states = [];
  const unmount = hook.register("chat", state => states.push(state), () => stale ? { ...composer } : composer);
  if (otherTab) hook.register("other", () => {}, () => other);
  t.after(() => hook.dispose());
  assert.equal(press(), false, "keyboard-only prompt passes through");
  const ready = controller.start(composer, owner, hook.begin(composer, owner));
  push({ type: "started" });
  await ready;
  push({ type: "text", text: "파세오" });
  return { press, response, sent, calls, field, controller, hook, owner, states, unmount, switchTab() { focused = { ...composer }; },
    finish() { push({ type: "text", text: " 확인해줘" }); close({}); } };
}

test("a distinct SDK wrapper still binds the React composer to its own chat", async (t) => {
  const x = await setup(t, { separate: true, otherTab: true });
  assert.equal(x.states.at(-1)?.kind, "readyToCorrect");
  x.finish();
  assert.equal(x.press(), true);
  x.response.resolve({ text: "Paseo 확인해줘" });
  await tick();
  assert.deepEqual(x.calls, [{ agentId: "chat", text: "파세오 확인해줘" }]);
  assert.deepEqual(x.sent, ["Paseo 확인해줘"]);
});

test("a stale render can bind the only focused chat", async (t) => {
  const x = await setup(t, { stale: true, separate: true });
  assert.equal(x.states.at(-1)?.kind, "readyToCorrect");
  x.finish();
  assert.equal(x.press(), true);
  x.response.resolve({ text: "Paseo" });
  await tick();
  assert.equal(x.calls[0].agentId, "chat");
});

for (const scenario of [{ stale: true, otherTab: true }, { context: "draft" }]) {
  test(`never guess a chat for ${JSON.stringify(scenario)}`, async (t) => {
    const x = await setup(t, scenario);
    x.finish();
    assert.equal(x.press(), false);
    assert.deepEqual(x.calls, []);
  });
}

test("Enter after stop before the last render uses the complete transcript", async t => {
  const x = await setup(t, { delay: 3 });
  x.finish();
  x.press();
  x.response.resolve({ text: "Paseo 확인해줘" });
  await tick();
  assert.equal(x.calls[0]?.text, "파세오 확인해줘");
  assert.deepEqual(x.sent, ["Paseo 확인해줘"]);
});

for (const step of ["recognition", "correction"]) {
  test(`leaving during ${step} sends only to the original session`, async t => {
    const x = await setup(t);
    x.press();
    if (step === "correction") { x.finish(); await tick(); }
    x.switchTab();
    x.unmount();
    x.hook.clear(x.owner);
    x.field.isConnected = false;
    x.field.value = "새 초안";
    if (step === "recognition") x.finish();
    x.response.resolve({ text: "Paseo 확인해줘" });
    await tick();
    assert.deepEqual(x.calls, [{ agentId: "chat", text: "파세오 확인해줘" }]);
    assert.deepEqual(x.sent, ["Paseo 확인해줘"]);
    assert.equal(x.field.value, "새 초안");
  });
}

test("failed SDK delivery restores the complete draft without retrying", async t => {
  const x = await setup(t, { failSend: true });
  x.press();
  x.finish();
  x.response.resolve({ text: "Paseo" });
  await tick();
  assert.deepEqual(x.sent, []);
  assert.equal(x.field.value, "파세오 확인해줘");
});

test("a delayed editor update with attachments reaches the queue button exactly once", async (t) => {
  const x = await setup(t, { attached: true, delay: 3, buttonLabel: "메시지 대기열에 추가" });
  x.press();
  x.finish();
  x.response.resolve({ text: "Paseo" });
  await tick();
  assert.deepEqual(x.calls, [{ agentId: "chat", text: "파세오 확인해줘" }]);
  assert.deepEqual(x.sent, ["Paseo"]);
});

test("attachments stay with the native editor and never send from a different input", async (t) => {
  for (const changeInput of [true, false]) {
    const x = await setup(t, { attached: true });
    x.finish();
    x.press();
    await tick();
    document.activeElement = changeInput ? new HTMLTextAreaElement() : document.body;
    x.response.resolve({ text: "Paseo" });
    await tick();
    assert.deepEqual(x.sent, changeInput ? [] : ["Paseo"]);
  }
});

test("never click the interrupt button while waiting for send", async (t) => {
  const x = await setup(t, { attached: true, buttonLabel: "에이전트 중단" });
  x.finish();
  x.press();
  x.response.resolve({ text: "Paseo" });
  await tick();
  assert.deepEqual(x.sent, []);
});

test("Enter waits for final words, blocks duplicates and submits only the corrected draft", async (t) => {
  const x = await setup(t);
  for (const key of [{ isComposing: true }, { keyCode: 229 }, { shiftKey: true }, { metaKey: true }]) assert.equal(x.press(key), false);
  assert.equal(x.press(), true);
  assert.equal(x.press(), true);
  await tick();
  assert.equal(x.controller.getState().phase, "finishing");
  assert.deepEqual(x.calls, []);
  x.finish();
  await tick();
  assert.deepEqual(x.calls, [{ agentId: "chat", text: "파세오 확인해줘" }]);
  x.response.resolve({ text: "Paseo 확인해줘" });
  await tick();
  assert.deepEqual(x.sent, ["Paseo 확인해줘"]);
  const report = x.states.at(-1);
  assert.equal(report.kind, "corrected");
  assert.equal(report.before, "파세오 확인해줘");
  assert.equal(report.after, x.sent[0]);
  assert.ok(report.ms >= 0);
});

for (const scenario of ["edit", "switch", "error", "command", "cancel"]) {
  test(`after microphone stop: ${scenario}`, async (t) => {
    const x = await setup(t);
    x.finish();
    assert.equal(x.press(), true);
    await tick();
    if (scenario === "edit") x.field.value = "수정";
    if (scenario === "switch") x.switchTab();
    if (scenario === "cancel") x.hook.cancel("chat");
    if (scenario === "error") x.response.reject(new Error("offline"));
    else x.response.resolve({ text: scenario === "command" ? "/review" : "Paseo" });
    await tick();
    assert.deepEqual(x.sent, scenario === "cancel" ? [] : ["error", "command"].includes(scenario) ? ["파세오 확인해줘"] : ["Paseo"]);
    assert.equal(x.field.value, scenario === "edit" ? "수정" : scenario === "cancel" ? "파세오 확인해줘" : "");
  });
}

for (const [kind, reply] of [
  ["unchanged", { text: "파세오 확인해줘" }],
  ["authFailed", { error: "authFailed" }],
  ["correctionFailed", { text: "/review" }],
]) {
  test(`reports ${kind} without changing the draft`, async (t) => {
    const x = await setup(t);
    x.finish();
    x.press();
    x.response.resolve(reply);
    await tick();
    assert.deepEqual(x.sent, ["파세오 확인해줘"]);
    assert.equal(x.states.at(-1).kind, kind);
  });
}

test("clearing a dictated draft without intercepted Enter reports skipped", async (t) => {
  const x = await setup(t);
  x.finish();
  x.hook.clear(x.owner);
  assert.equal(x.states.at(-1).kind, "skipped");
  assert.deepEqual(x.calls, []);
});

test("cancel while waiting never submits partial dictation", async (t) => {
  const x = await setup(t);
  x.press();
  x.controller.cancel();
  await tick();
  assert.deepEqual(x.calls, []);
  assert.deepEqual(x.sent, []);
});
