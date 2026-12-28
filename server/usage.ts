import type { UsageReport, UsageSourceRegistration } from "@getpaseo/plugin/server";
import { unavailable, windowFromUsedPct } from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import { gatewayKeyRegistered, readGatewayKey } from "./gateway-key";

const decimal = z.string().trim().regex(/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i).transform(Number);
const amount = z.union([z.number(), decimal]).pipe(z.number().nonnegative());
const limit = amount.pipe(z.number().positive());
const reset = z.iso.datetime({ offset: true }).nullish();
const monthly = z.object({ granted: limit, remaining: amount, resets_at: reset });
const fiveHour = z.object({ limit, used: amount, resets_at: reset });

function percentage(ratio: number) {
  return Math.round(Math.min(1, Math.max(0, ratio)) * 10000) / 100;
}

export async function fetchTokenPass(key: string, request = fetch): Promise<UsageReport> {
  try {
    const response = await request("https://ai-gateway.vercel.sh/v1/credits", {
      headers: { Authorization: `Bearer ${key}` },
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    if (response.status === 401 || response.status === 403) {
      return unavailable({ kind: "rejected", status: response.status });
    }
    if (!response.ok) throw new Error();
    const pass = (await response.json())?.token_pass;
    const month = monthly.safeParse(pass);
    const window = fiveHour.safeParse(pass?.window);
    const windows = [];
    if (month.success) {
      const { granted, remaining, resets_at } = month.data;
      windows.push(windowFromUsedPct({
        id: "monthly", label: "월간", shortLabel: "월간", summary: true,
        utilizationPct: percentage((granted - remaining) / granted), resetsAt: resets_at,
      }));
    }
    if (window.success) {
      const { used, limit, resets_at } = window.data;
      windows.push(windowFromUsedPct({
        id: "five_hour", label: "5시간", shortLabel: "5h", summary: true, durationSeconds: 18000,
        utilizationPct: percentage(used / limit), resetsAt: resets_at,
      }));
    }
    if (!windows.length) return unavailable({ kind: "no_quota", detail: "Token Pass 한도를 확인할 수 없습니다." });
    return { status: "available", windows };
  } catch {
    return { status: "error", error: "Vercel Token Pass 사용량을 불러오지 못했습니다." };
  }
}

export const tokenPassUsage: UsageSourceRegistration = {
  id: "vercel-token-pass",
  label: "Vercel Token Pass",
  input: z.object({}).strict(),
  async discover(scope) {
    if (scope.kind !== "global" || !await gatewayKeyRegistered()) return [];
    return [{ key: "live-dictation-gateway", input: {} }];
  },
  async fetch() {
    return fetchTokenPass(await readGatewayKey());
  },
};
