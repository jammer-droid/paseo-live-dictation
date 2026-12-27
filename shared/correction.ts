import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const keyResult = z.enum([
  "keyStored", "keyInvalid", "keyDialogFailed", "keyWriteFailed", "keyVerifyFailed", "keyBusy", "keyMacOnly",
]);
export type KeyResult = z.infer<typeof keyResult>;

export const configureKeyRpc = defineRpc({
  name: "dictation.configure-key",
  input: z.object({}),
  output: z.object({ result: keyResult }),
});

export const defaultCorrectionModel = "deepseek/deepseek-v4.1-flash";
export const modelId = z.string().trim().min(1).max(160);
export const effortId = z.string().regex(/^[a-z][a-z0-9_-]{0,23}$/);

export const correctionModelsRpc = defineRpc({
  name: "dictation.correction-models",
  input: z.object({}),
  output: z.object({
    models: z.array(z.object({
      id: modelId,
      name: z.string().trim().min(1).max(160),
      efforts: z.array(effortId).min(1),
    })),
  }),
});

export const correctionRpc = defineRpc({
  name: "dictation.correct",
  input: z.object({
    agentId: z.string().trim().min(1),
    text: z.string().max(8_000).refine((text) => text.trim().length > 0),
  }),
  output: z.union([
    z.object({ text: z.string().trim().min(1).max(12_000) }),
    z.object({ error: z.literal("authFailed") }),
  ]),
});
