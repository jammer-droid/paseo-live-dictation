import assert from "node:assert/strict";
import { test } from "node:test";
import { require } from "./test-loader.mjs";

const { correctDictation, correctionModels } = require("../server/correction.ts");
const { configureGatewayKey } = require("../server/gateway-key.ts");

test("key setup keeps the value out of argv and verifies storage without returning it", async () => {
  const sample = "vck_test.fixture+/=" + "a".repeat(260);
  const calls = [];
  const saved = await configureGatewayKey(async (file, args, stdin) => {
    calls.push(file);
    assert.ok(!args.join(" ").includes(sample));
    if (file.endsWith("osascript")) {
      assert.match(args[1], /with hidden answer/);
      return sample;
    }
    if (stdin) {
      assert.deepEqual(args, ["-i"]);
      assert.ok(stdin.endsWith(`-X ${Buffer.from(sample).toString("hex")}\n`));
      return "";
    }
    assert.equal(args[0], "find-generic-password");
    return sample;
  });
  assert.equal(saved, "keyStored");
  assert.deepEqual(calls, ["/usr/bin/osascript", "/usr/bin/security", "/usr/bin/security"]);
});

test("invalid input never reaches security; failed verification never reports success", async () => {
  for (const value of ["", "test_only_fixture\nhelp", "test_only_fixture extra"]) {
    let calls = 0;
    assert.equal(await configureGatewayKey(async () => { calls++; return value; }), "keyInvalid");
    assert.equal(calls, 1);
  }
  assert.equal(await configureGatewayKey(async (file) =>
    file.endsWith("osascript") ? "test_only_fixture" : ""), "keyVerifyFailed");
});

test("key setup identifies the failing stage without forwarding diagnostics", async () => {
  for (const [index, expected] of ["keyDialogFailed", "keyWriteFailed", "keyVerifyFailed"].entries()) {
    let step = 0;
    assert.equal(await configureGatewayKey(async () => {
      if (step++ === index) throw new Error("private diagnostic");
      return "test_only_fixture";
    }), expected);
  }
});
const input = { agentId: "active", text: "파세오로 보내 줘" };
const env = { key: "mock", env: {} };
const unavailable = { message: "Dictation correction unavailable." };
const success = { finish_reason: "stop", message: { content: "  Paseo로 보내 줘  " } };

function timeline(refetch) {
  return { paseo: { agents: { ref(agentId) {
    return { timeline: { refetch: (options) => refetch(agentId, options) } };
  } } } };
}

const empty = timeline(async (agentId) => ({ agentId, entries: [] }));
const gateway = async () => Response.json({ choices: [success] });

test("catalog returns only eligible language models and their advertised efforts", async () => {
  const model = {
    id: "deepseek/deepseek-v4.1-flash", name: "DeepSeek", type: "language",
    model_eligibility: { status: "eligible" },
    reasoning_options: [{ type: "toggle" }, { type: "effort", values: ["none", "low", "high", "max"] }],
  };
  const result = await correctionModels("mock", async (url, init) => {
    assert.equal(url, "https://ai-gateway.vercel.sh/v1/models?include_availability");
    assert.equal(init.headers.Authorization, "Bearer mock");
    assert.equal(init.redirect, "error");
    return Response.json({ data: [
      model, { ...model, type: "image" }, { ...model, model_eligibility: { status: "ineligible" } },
      { ...model, model_eligibility: undefined },
      { ...model, id: "new/chat", name: "New", reasoning_options: undefined },
      { ...model, id: "zai/glm-5.4", name: "GLM", reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }] },
    ] });
  });
  assert.deepEqual(result.models, [
    { id: model.id, name: model.name, efforts: ["none", "low", "high", "max"] },
    { id: "new/chat", name: "New", efforts: [] },
    { id: "zai/glm-5.4", name: "GLM", efforts: ["low", "high", "max"] },
  ]);
  await assert.rejects(correctionModels("mock", async () => { throw new Error("private"); }), /^Error: Gateway model list unavailable\.$/);
});

test("correction uses the saved system prompt and keeps the transcript separate", async () => {
  const { dictationSettings } = require("../shared/dictation.ts");
  const { defaultCorrectionPrompt } = require("../shared/correction.ts");
  const custom = "기술 용어만 고치세요.\n원문에 없는 내용을 추가하지 마세요.";
  for (const [values, expected] of [
    [{}, defaultCorrectionPrompt],
    [{ correctionPrompt: custom }, custom],
    [{ correctionPrompt: null }, defaultCorrectionPrompt],
  ]) {
    const { correctionPrompt } = dictationSettings.schema.parse(values);
    let messages;
    await correctDictation(input, empty, { ...env, prompt: correctionPrompt }, async (_, init) => {
      messages = JSON.parse(init.body).messages;
      return gateway();
    });
    assert.deepEqual(messages[0], { role: "system", content: expected });
    assert.deepEqual(JSON.parse(messages[1].content), { context: [], text: input.text });
  }
  assert.equal(dictationSettings.schema.safeParse({ correctionPrompt: "  " }).success, false);
});

test("models without effort levels use the provider defaults", async () => {
  await correctDictation(input, empty, { ...env, model: "new/chat", effort: null }, async (_, init) => {
    const body = JSON.parse(init.body);
    assert.equal(body.model, "new/chat");
    assert.equal(body.reasoning_effort, undefined);
    assert.equal(body.temperature, undefined);
    return gateway();
  });
});

test("saved model and reasoning level reach the gateway with room for reasoning", async () => {
  await correctDictation(input, empty, { ...env, model: "moonshotai/kimi-k3", effort: "high" }, async (_, init) => {
    const body = JSON.parse(init.body);
    assert.equal(body.model, "moonshotai/kimi-k3");
    assert.equal(body.reasoning_effort, "high");
    assert.equal(body.temperature, undefined);
    assert.ok(body.max_tokens >= 2048);
    return gateway();
  });
});

test("sends only bounded text from the requested agent's recent messages", async () => {
  const context = timeline(async (agentId, options) => {
    assert.equal(agentId, "active");
    assert.equal(options.direction, "tail");
    assert.equal(options.projection, "canonical");
    return { agentId, entries: [
      { item: { type: "user_message", text: "older" } },
      { item: { type: "user_message", text: "name: Paseo", images: ["image"] } },
      { item: { type: "reasoning", text: "private" } },
      { item: { type: "tool_call", text: "tool" } },
      { item: { type: "assistant_message", text: "OK" } },
    ] };
  });
  const result = await correctDictation(input, context, {
    ...env, env: { LIVE_DICTATION_CONTEXT_ENTRIES: "5", LIVE_DICTATION_CONTEXT_CHARS: "7" },
  }, async (url, init) => {
    assert.equal(url, "https://ai-gateway.vercel.sh/v1/chat/completions");
    assert.equal(init.method, "POST");
    assert.equal(init.headers.Authorization, "Bearer mock");
    const body = JSON.parse(init.body);
    assert.equal(body.model, "deepseek/deepseek-v4.1-flash");
    assert.equal(body.reasoning_effort, "none");
    assert.deepEqual(body.providerOptions.gateway.only, ["token-pass"]);
    assert.equal(body.tools, undefined);
    assert.deepEqual(body.messages.map((m) => m.role), ["system", "user"]);
    assert.deepEqual(JSON.parse(body.messages[1].content), {
      context: [{ role: "user", text: "Paseo" }, { role: "assistant", text: "OK" }], text: input.text,
    });
    return gateway();
  });
  assert.deepEqual(result, { text: "Paseo로 보내 줘" });
});

test("ten actual messages survive a full page of tools, in conversation order", async () => {
  const cursor = { epoch: "chat", seq: 100 };
  const message = n => ({ item: { type: n % 2 ? "user_message" : "assistant_message", text: `m${n}` } });
  const pages = [];
  const source = timeline(async (agentId, options) => {
    pages.push(options.direction);
    if (options.direction === "tail") return {
      agentId, hasOlder: true, startCursor: cursor,
      entries: Array.from({ length: options.limit }, () => ({ item: { type: "tool_call", result: "private" } })),
    };
    assert.deepEqual(options.cursor, cursor);
    return { agentId, epoch: "chat", hasOlder: true, startCursor: { ...cursor, seq: 80 }, entries: [
      ...Array.from({ length: 12 }, (_, i) => message(i)),
      { item: { type: "assistant_message", text: "  " } },
      { item: { type: "reasoning", text: "private" } },
      { item: { type: "notification", message: "private" } },
    ] };
  });
  let received;
  await correctDictation(input, source, env, async (_, init) => {
    received = JSON.parse(JSON.parse(init.body).messages[1].content).context;
    return gateway();
  });
  assert.deepEqual(pages, ["tail", "before"]);
  assert.deepEqual(received, Array.from({ length: 10 }, (_, i) => ({
    role: i % 2 ? "user" : "assistant", text: `m${i + 2}`,
  })));
});

test("the newest 6000 characters win across page boundaries", async () => {
  const source = timeline(async (agentId, { direction }) => ({
    agentId, epoch: "chat", hasOlder: direction === "tail", startCursor: { epoch: "chat", seq: 100 },
    entries: direction === "tail"
      ? [{ item: { type: "assistant_message", text: "나".repeat(5998) } }]
      : [{ item: { type: "user_message", text: "discard앞말" } }],
  }));
  let received;
  await correctDictation(input, source, env, async (_, init) => {
    received = JSON.parse(JSON.parse(init.body).messages[1].content).context;
    return gateway();
  });
  assert.deepEqual(received.map(m => m.text.length), [2, 5998]);
  assert.equal(received[0].text, "앞말");
});

test("context can be disabled and the gateway model overridden", async () => {
  const result = await correctDictation(input, {}, {
    ...env, env: { LIVE_DICTATION_CONTEXT_CHARS: "0", LIVE_DICTATION_CORRECTION_MODEL: "provider/model" },
  }, async (_, init) => {
    const body = JSON.parse(init.body);
    assert.equal(body.model, "provider/model");
    assert.deepEqual(JSON.parse(body.messages[1].content).context, []);
    return gateway();
  });
  assert.equal(result.text, success.message.content.trim());
});

test("missing key, failed timeline and mismatched agent never reach the gateway", async () => {
  let calls = 0;
  const request = () => { calls++; return gateway(); };
  await assert.rejects(correctDictation(input, {}, { key: "", env: { AI_GATEWAY_API_KEY: "unrelated" } }, request), /Missing Live Dictation/);
  for (const page of [{ agentId: "other", entries: [] }, { agentId: "active", error: "private", entries: [] }]) {
    await assert.rejects(correctDictation(input, timeline(async () => page), env, request), unavailable);
  }
  assert.equal(calls, 0);
});

test("gateway errors, empty, truncated or tool responses fail without leaking details", async () => {
  for (const request of [
    async () => { throw new Error("private"); },
    async () => new Response("private", { status: 500 }),
    async () => new Response("invalid JSON"),
    ...[
      { ...success, finish_reason: "length" },
      { ...success, message: { content: " " } },
      { ...success, message: { content: "private", tool_calls: [{}] } },
    ].map((choice) => async () => Response.json({ choices: [choice] })),
  ]) {
    await assert.rejects(correctDictation(input, empty, env, request), unavailable);
  }
});

test("only a safe error category crosses the RPC for rejected credentials", async () => {
  for (const status of [401, 403]) {
    const reply = await correctDictation(input, empty, env, async () => new Response("private", { status }));
    assert.deepEqual(reply, { error: "authFailed" });
  }
});

test("deadline covers both a stalled timeline and a stalled gateway", async () => {
  const settings = { ...env, env: { LIVE_DICTATION_CORRECTION_TIMEOUT_MS: "100" } };
  const stalled = Promise.withResolvers();
  let calls = 0;
  await assert.rejects(correctDictation(input, timeline(() => stalled.promise), settings, () => {
    calls++;
    return gateway();
  }), unavailable);
  stalled.resolve({ agentId: "active", entries: [] });
  let signal;
  await assert.rejects(correctDictation(input, empty, settings, (_, init) => {
    signal = init.signal;
    return Promise.withResolvers().promise;
  }), unavailable);
  assert.equal(signal.aborted, true);
  assert.equal(calls, 0);
});
