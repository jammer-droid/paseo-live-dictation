import type { PluginClientContext, PluginComposer } from "@getpaseo/plugin/client";
import type { DictationController } from "./controller";
import { correctionRpc } from "../shared/correction";

// Paseo 0.22 uses the same control for sending and stopping an agent. Only invoke a
// known submit action in this editor, never the last button or the interrupt action.
const sendLabels = [
  "메시지 보내기", "메시지 대기열에 추가", "보내고 지시 추가", "보내고 중단",
  "Send message", "Queue message", "Send and steer", "Send and interrupt",
  "メッセージを送信", "メッセージをキューに追加", "送信して指示を追加", "送信して中断",
  "发送消息", "消息排队", "发送并引导", "发送并中断",
];

export type CorrectionStatus =
  | { kind: "correcting" | "skipped" | "readyToCorrect" }
  | { kind: "corrected" | "unchanged" | "authFailed" | "correctionFailed"; before: string; after: string; ms: number };

export interface EnterCorrection {
  begin(input: PluginComposer, owner: object): ((ok: boolean, finalPrompt?: string) => void) | undefined;
  clear(owner: object): void;
}

// Match useComposer() with the pill's useComposers() inside the same React plugin scope.
// The imperative client can wrap the same draft differently. Never route by prompt text.
export function watchEnter(client: PluginClientContext, controller: DictationController) {
  const visible = new Map<string, {
    show(status: CorrectionStatus | null): void;
    input(): PluginComposer | undefined;
  }>();
  type Draft = {
    agentId: string;
    owner: object;
    finished: Promise<boolean>;
    busy: boolean;
    finalPrompt?: string;
    renderedAtClose?: string;
    submitted?: string;
  };
  // The pill and textarea may unmount while recognition or correction is running.
  const pending = new Map<string, Draft>();
  let draft: Draft | undefined;
  const composer = (agentId: string) => client.composers({ agentId })[0];

  async function correct(agentId: string, text: string) {
    visible.get(agentId)?.show({ kind: "correcting" });
    const started = performance.now();
    let result = text;
    let kind: Extract<CorrectionStatus, { ms: number }>["kind"] = "correctionFailed";
    try {
      const reply = await client.rpc(correctionRpc, { agentId, text });
      if ("error" in reply) kind = reply.error;
      else if (reply.text.trim() && !reply.text.trimStart().startsWith("/")) {
        result = reply.text;
        kind = result === text ? "unchanged" : "corrected";
      }
    } catch {
      // Keep the original. Never render the provider's error body or credentials.
    }
    return { kind, before: text, after: result, ms: Math.round(performance.now() - started) };
  }

  async function sendText(job: Draft, field: HTMLTextAreaElement, input: PluginComposer) {
    const { agentId } = job;
    let text = field.value;
    job.submitted = text;
    const recording = controller.isOwner(job.owner);
    if (recording) controller.detach(job.owner, text, field.selectionStart, field.selectionEnd);
    else if (text === job.renderedAtClose) text = job.finalPrompt ?? text;
    draft = undefined;
    pending.set(agentId, job);
    let delivered = false;
    try {
      input.setPrompt("");
      if (recording) void controller.stop();
      const ok = await job.finished;
      if (recording) text = job.finalPrompt ?? text;
      if (!ok || !text.trim() || text.trimStart().startsWith("/") || pending.get(agentId) !== job) return;
      const report = await correct(agentId, text);
      if (pending.get(agentId) !== job) return;
      // Sending is irreversible. Remove the cancel action before handing off to Paseo.
      visible.get(agentId)?.show(null);
      await client.paseo.agents.ref(agentId).send(report.after, { activeTurnBehavior: "queue" });
      delivered = true;
      if (pending.get(agentId) === job) visible.get(agentId)?.show(report);
    } finally {
      if (pending.get(agentId) === job) pending.delete(agentId);
      if (!delivered) {
        const original = composer(agentId);
        if (original && !original.prompt) original.setPrompt(text);
        visible.get(agentId)?.show({ kind: "skipped" });
      }
    }
  }

  // SDK send cannot carry Paseo's native attachment tray. Keep that path in its editor.
  async function submitAttached(job: Draft, field: HTMLTextAreaElement) {
    const { agentId } = job;
    const root = field.closest('[data-testid="message-input-root"]');
    if (!root) return;
    const current = () => {
      if (draft !== job || !field.isConnected || field.closest('[data-testid="message-input-root"]') !== root) return;
      if (document.activeElement !== field && !(document.activeElement === document.body && document.hasFocus())) return;
      const input = composer(agentId);
      return input && input === client.composers({ focused: true })[0] ? input : null;
    };
    if (controller.isOwner(job.owner)) void controller.stop();
    else if (field.value !== job.renderedAtClose) job.finalPrompt = undefined;
    // stop() acknowledges the request, not the final transcript. Wait for subscription close.
    if (!(await job.finished)) return;
    // The SDK snapshot and the native editor can commit on different frames.
    let text: string | undefined;
    for (let frame = 0; frame < 30; frame++) {
      await new Promise(requestAnimationFrame);
      const input = current();
      if (!input) return;
      if (input.prompt && input.prompt === field.value && (!job.finalPrompt || job.finalPrompt === input.prompt)) {
        text = input.prompt;
        break;
      }
    }
    if (!text?.trim() || text.trimStart().startsWith("/")) return;
    const report = await correct(agentId, text);
    const result = report.after;
    const input = current();
    if (input?.prompt !== text || field.value !== text) return;
    if (result !== text) input.setPrompt(result);
    for (let frame = 0; frame < 30; frame++) {
      await new Promise(requestAnimationFrame);
      const latest = current();
      if (!latest || (field.value !== text && field.value !== result)) return;
      if (latest.prompt !== result || field.value !== result) continue;
      const buttons = Array.from(root.querySelectorAll<HTMLElement>('button[aria-label], [role="button"][aria-label]'))
        .filter(el => sendLabels.includes(el.getAttribute("aria-label") ?? ""));
      if (buttons.length !== 1 || buttons[0].matches(':disabled, [aria-disabled="true"]')) continue;
      // Let Paseo handle attachments and queue policy. Never resend after a click.
      draft = undefined;
      buttons[0].click();
      visible.get(agentId)?.show(report);
      return;
    }
  }

  function keydown(event: KeyboardEvent) {
    const job = draft;
    if (event.defaultPrevented || event.key !== "Enter" || event.isComposing || event.keyCode === 229 ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const field = event.target;
    if (!(field instanceof HTMLTextAreaElement) || !field.closest('[data-testid="message-input-root"]') ||
        field.getAttribute("aria-expanded") === "true" || field.value.trimStart().startsWith("/")) return;
    const focused = client.composers({ focused: true })[0];
    if (!focused) return;
    if (!job || composer(job.agentId) !== focused) {
      const prior = [...pending.values()].find(item => composer(item.agentId) === focused);
      if (prior && (!field.value || field.value === prior.submitted || event.repeat)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.repeat || job.busy) return;
    job.busy = true;
    const root = field.closest('[data-testid="message-input-root"]')!;
    const attached = focused.attachments?.length || root.querySelector('[data-testid="composer-attachment-tray"]');
    const sending = attached ? submitAttached(job, field) : sendText(job, field, focused);
    void sending.catch(() => {
      console.warn("[Live Dictation] Could not submit; check the draft.");
    }).finally(() => {
      job.busy = false;
      job.finalPrompt = undefined;
      if (draft === job) visible.get(job.agentId)?.show({ kind: "skipped" });
    });
  }
  document.addEventListener("keydown", keydown, true);
  return {
    register(agentId: string, show: (status: CorrectionStatus | null) => void, input: () => PluginComposer | undefined) {
      visible.set(agentId, { show, input });
      show(null);
      return () => {
        visible.delete(agentId);
        if (draft?.agentId === agentId) draft = undefined;
      };
    },
    cancel(agentId: string) {
      if (pending.delete(agentId)) visible.get(agentId)?.show(null);
      if (draft?.agentId !== agentId) return;
      draft = undefined;
      visible.get(agentId)?.show(null);
    },
    begin(input: PluginComposer, owner: object) {
      if (draft) visible.get(draft.agentId)?.show(null);
      draft = undefined;
      if (input.context !== "agent") return;
      const ids = [...visible.keys()];
      let agentId = ids.find(id => visible.get(id)?.input() === input);
      if (!agentId) {
        const focused = client.composers({ focused: true })[0];
        if (ids.length === 1 && focused && composer(ids[0]) === focused) agentId = ids[0];
      }
      if (!agentId || pending.has(agentId)) return;
      visible.get(agentId)?.show({ kind: "readyToCorrect" });
      let finish!: (ok: boolean) => void;
      const finished = new Promise<boolean>((resolve) => { finish = resolve; });
      const job: Draft = { agentId, owner, finished, busy: false };
      draft = job;
      return (ok: boolean, finalPrompt?: string) => {
        job.finalPrompt = finalPrompt;
        if (!job.busy) job.renderedAtClose = composer(agentId)?.prompt;
        if (!ok && draft === job) {
          draft = undefined;
          visible.get(agentId)?.show(null);
        }
        finish(ok);
      };
    },
    clear(owner: object) {
      if (draft?.owner === owner) {
        visible.get(draft.agentId)?.show({ kind: "skipped" });
        draft = undefined;
      }
    },
    dispose() {
      draft = undefined;
      pending.clear();
      document.removeEventListener("keydown", keydown, true);
    },
  };
}
