import type { UsageReport, UsageSourceRegistration } from "@getpaseo/plugin/server";
import { unavailable, windowFromUsedPct } from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import { gatewayKeyRegistered, readGatewayKey } from "./gateway-key";

const amount = z.union([z.number(), z.string().trim().min(1).transform(Number)]).pipe(z.number().nonnegative());
const credits = z.object({
  token_pass: z.object({
    granted: amount.pipe(z.number().positive()),
    remaining: amount,
    resets_at: z.iso.datetime({ offset: true }).nullish(),
  }),
});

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
    const parsed = credits.safeParse(await response.json());
    if (!parsed.success) return unavailable({ kind: "no_quota", detail: "Token Pass 월간 한도를 확인할 수 없습니다." });
    // Gateway balance and the five-hour window are separate from this monthly grant.
    const { granted, remaining, resets_at } = parsed.data.token_pass;
    const used = Math.max(0, (granted - remaining) / granted);
    return {
      status: "available",
      windows: [windowFromUsedPct({
        id: "monthly", label: "월간", shortLabel: "", summary: true,
        utilizationPct: Math.round(used * 10000) / 100, resetsAt: resets_at,
      })],
    };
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
