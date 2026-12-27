import type { RpcInput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { defaultCorrectionModel, defaultCorrectionPrompt, effortId, modelId, type correctionRpc } from "../shared/correction";

const eligibleModel = z.object({
  type: z.literal("language"),
  model_eligibility: z.object({ status: z.literal("eligible") }),
  id: modelId,
  name: z.string().trim().min(1).max(160),
  reasoning_options: z.array(z.object({ type: z.string(), values: z.array(effortId).optional() })).catch([]),
});

// The plain catalog includes models the registered Token Pass key cannot use.
export async function correctionModels(key: string, request = fetch) {
  try {
    const response = await request("https://ai-gateway.vercel.sh/v1/models?include_availability", {
      headers: { Authorization: `Bearer ${key}` },
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error();
    const { data } = z.object({ data: z.array(z.unknown()) }).parse(await response.json());
    const models = data.flatMap((item) => {
      const model = eligibleModel.safeParse(item);
      if (!model.success) return [];
      const { id, name, reasoning_options } = model.data;
      const efforts = reasoning_options.find((option) => option.type === "effort")?.values;
      return [{ id, name, efforts: efforts ?? [] }];
    });
    return { models };
  } catch {
    throw new Error("Gateway model list unavailable.");
  }
}

const completion = z.object({
  choices: z.array(z.object({
    finish_reason: z.literal("stop"),
    message: z.object({
      content: z.string().trim().min(1).max(12_000),
      tool_calls: z.array(z.never()).nullish(),
      refusal: z.null().optional(),
    }),
  })).length(1),
});

function bounded(value: string | undefined, fallback: number, min: number, max: number) {
  const n = Number(value);
  return value?.trim() && Number.isInteger(n) ? Math.max(min, Math.min(max, n)) : fallback;
}

async function recentContext(
  paseo: PluginHandlerContext["paseo"], agentId: string, limit: number, remaining: number, signal: AbortSignal,
) {
  const context: { role: "user" | "assistant"; text: string }[] = [];
  if (!limit || !remaining) return context;
  const { timeline } = paseo.agents.ref(agentId);
  let cursor: { epoch: string; seq: number } | undefined;
  // Pages count all events; only non-empty conversation messages spend the context budget.
  while (true) {
    signal.throwIfAborted();
    const page = await timeline.refetch({
      direction: cursor ? "before" : "tail", cursor, limit: 64, projection: "canonical",
    });
    if (page.agentId !== agentId || page.error || page.reset || page.staleCursor || page.gap ||
        (cursor && page.epoch !== cursor.epoch)) throw new Error("Timeline unavailable");
    for (let i = page.entries.length - 1; i >= 0; i--) {
      const { item } = page.entries[i];
      if (item.type !== "user_message" && item.type !== "assistant_message") continue;
      const text = item.text.trim().slice(-remaining);
      if (!text) continue;
      context.unshift({ role: item.type === "user_message" ? "user" : "assistant", text });
      remaining -= text.length;
      if (!remaining || context.length === limit) return context;
    }
    if (!page.hasOlder || !page.startCursor) return context;
    if (cursor && page.startCursor.seq >= cursor.seq) throw new Error("Timeline did not advance");
    cursor = page.startCursor;
  }
}

type CorrectionOptions = {
  key: string; model?: string; effort?: string | null; prompt?: string | null; env?: NodeJS.ProcessEnv;
};

function resolvedModel({ env = process.env, model }: CorrectionOptions) {
  return env.LIVE_DICTATION_CORRECTION_MODEL?.trim() || model || defaultCorrectionModel;
}

export async function correctDictation(
  { agentId, text }: RpcInput<typeof correctionRpc>,
  { paseo }: PluginHandlerContext,
  options: CorrectionOptions,
  request = fetch,
) {
  return correctTranscript(text, options, resolvedModel(options), request, { paseo, agentId });
}

// The OpenAI speech request has no trusted conversation identity.
export async function correctSpeech(text: string, options: () => Promise<CorrectionOptions | null>, request = fetch) {
  const start = Date.now();
  let model = "unknown";
  let status = "failed";
  let returned = text;
  try {
    const config = await options();
    if (!config) {
      status = "skipped";
      return text;
    }
    const id = resolvedModel(config);
    if (id.length <= 160 && /^[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9._-]*$/i.test(id)) model = id;
    const result = await correctTranscript(text, config, id, request);
    if (result.text !== undefined) {
      returned = result.text;
      status = returned === text ? "unchanged" : "corrected";
    }
    return returned;
  } finally {
    // The speech endpoint returns the original on exceptions. Never log provider diagnostics.
    console.log(`live-dictation: mobile correction model=${model} status=${status} elapsed=${Date.now() - start}ms input=${text.length} returned=${returned.length}`);
  }
}

async function correctTranscript(
  text: string,
  { key, model: selected, effort = "none", prompt, env = process.env }: CorrectionOptions,
  model: string,
  request: typeof fetch,
  conversation?: { paseo: PluginHandlerContext["paseo"]; agentId: string },
) {
  if (!key) throw new Error("Missing Live Dictation Gateway key.");
  const reasoning = model === (selected ?? defaultCorrectionModel) ? effort ?? undefined : undefined;
  const limit = bounded(env.LIVE_DICTATION_CONTEXT_ENTRIES, 10, 0, 100);
  const chars = bounded(env.LIVE_DICTATION_CONTEXT_CHARS, 6_000, 0, 12_000);
  const timeout = bounded(env.LIVE_DICTATION_CORRECTION_TIMEOUT_MS, 10_000, 100, 25_000);
  const controller = new AbortController();
  const { signal } = controller;

  async function correct() {
    const context = conversation
      ? await recentContext(conversation.paseo, conversation.agentId, limit, chars, signal)
      : [];
    signal.throwIfAborted();
    const response = await request("https://ai-gateway.vercel.sh/v1/chat/completions", {
      method: "POST",
      signal,
      redirect: "error",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        providerOptions: { gateway: { only: ["token-pass"] } },
        reasoning_effort: reasoning,
        temperature: reasoning === "none" ? 0 : undefined,
        // Reasoning and the final transcript share the completion budget.
        max_tokens: Math.min(8_192, text.length * 3 + (reasoning === "none" ? 256 : 2048)),
        messages: [
          { role: "system", content: prompt ?? defaultCorrectionPrompt },
          { role: "user", content: JSON.stringify({ context, text }) },
        ],
      }),
    });
    if (response.status === 401 || response.status === 403) return { error: "authFailed" as const };
    if (!response.ok) throw new Error("Gateway unavailable");
    const { choices } = completion.parse(await response.json());
    return { text: choices[0].message.content };
  }

  // Timeline refetch has no abort signal. Bound the whole RPC and prevent a late fetch.
  const deadline = delay(timeout, undefined, { signal }).then(() => {
    throw new Error("Correction timed out");
  });
  try {
    return await Promise.race([correct(), deadline]);
  } catch {
    // Never forward timeline data, provider responses or request headers to the client.
    throw new Error("Dictation correction unavailable.");
  } finally {
    controller.abort();
  }
}
