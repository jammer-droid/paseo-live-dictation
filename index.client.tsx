import { messages, useMessages } from "./client/i18n";
import { ComposerPill, ScrollView } from "@getpaseo/plugin/client/ui";
import { useComposers, useSettings, type PluginClientContext, type PluginComposerPillItemProps } from "@getpaseo/plugin/client";
import { dictationSettings, fieldsRpc } from "./shared/dictation";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { watchEnter, type CorrectionStatus } from "./client/web";
import { Platform, Text } from "react-native";
import { DictationController } from "./client/controller";
import { correctionDiff, type DraftSpan } from "./client/correction-diff";
import { createDictateItem, TOGGLE_ACTION } from "./client/dictate-item";
import { activeField, setAllowed, watchFields } from "./client/fields";
import { fieldButton, toggleField } from "./client/field-button";
import { LivePanel } from "./client/live-panel";
import { ModelPicker } from "./client/model-picker";
import { createSettingsScreen } from "./client/settings-screen";

export default function contribute(client: PluginClientContext) {
  const controller = new DictationController(client);
  const correction = Platform.OS === "web" ? watchEnter(client, controller) : undefined;
  const cleanups = [
    client.addComposerItem({ id: "dictate", Component: createDictateItem(controller, correction) }),
    // Paseo's own dictation is Mod+D and voice mode Mod+Shift+D. The composer item handles it.
    // `run` covers a plugin's own screen, where no composer is open.
    client.addAction({
      id: TOGGLE_ACTION,
      title: messages.message("toggle"),
      context: "global",
      run: () => {
        const field = activeField();
        if (field) toggleField(controller, field);
      },
    }),
    client.addKeybinding({ action: TOGGLE_ACTION, combo: "Mod+Alt+D" }),
    client.addSettingsScreen({
      id: "settings",
      title: "Live Dictation",
      icon: "AudioLines",
      Component: createSettingsScreen(controller),
    }),
  ];

  // The live row sits in the pill track right above the composer.
  function LivePill({ theme, layout, openPopover, agentId }: PluginComposerPillItemProps) {
    const state = useSyncExternalStore(controller.subscribe, controller.getState);
    const chosen = useSettings(dictationSettings);
    const enabled = chosen.status === "ready" && chosen.values.correctOnEnter;
    const { t } = useMessages();
    const [notice, setNotice] = useState<{ agentId: string; status: CorrectionStatus } | null>(null);
    const [input] = useComposers({ agentId });
    const latest = useRef(input);
    useLayoutEffect(() => { latest.current = input; }, [input]);
    useLayoutEffect(() => {
      if (!enabled || !correction) return;
      const unregister = correction.register(agentId, status => setNotice(status ? { agentId, status } : null), () => latest.current);
      return () => {
        unregister();
        setNotice(null);
      };
    }, [enabled, agentId]);
    const status = enabled && notice?.agentId === agentId ? notice.status : null;
    useEffect(() => {
      if (!status || status.kind === "correcting" || status.kind === "readyToCorrect") return;
      const timer = setTimeout(() => setNotice(null), 15_000);
      return () => clearTimeout(timer);
    }, [status]);
    if (status?.kind === "correcting") {
      return <ComposerPill icon="X" label={t("correcting")} onPress={() => correction?.cancel(agentId)} />;
    }
    if (state.phase === "idle" && status) {
      if (!("ms" in status)) {
        return <ComposerPill icon="Info" label={t(status.kind)} onPress={() => setNotice(null)} />;
      }
      const ok = status.kind === "corrected" || status.kind === "unchanged";
      const label = `${t(status.kind)} · ${status.ms} ms`;
      return <ComposerPill icon={ok ? "Check" : "TriangleAlert"} label={label}
        onPress={() => openPopover(({ theme }) => {
          const { fontSize: sizes }: typeof theme & { fontSize?: { sm: number; base: number } } = theme;
          const heading = { color: theme.colors.foregroundMuted, fontSize: sizes?.sm ?? 12 };
          const body = { color: theme.colors.foreground, fontSize: sizes?.base ?? 14 };
          const diff = status.kind === "corrected" ? correctionDiff(status.before, status.after) : null;
          function highlight(spans: DraftSpan[], textDecorationLine: "line-through" | "underline") {
            const style = { ...body, textDecorationLine, fontWeight: "600" as const };
            return spans.map(({ text, changed }, i) => changed ? <Text key={i} style={style}>{text}</Text> : text);
          }
          return (
            <ScrollView style={{ maxHeight: 400 }} contentContainerStyle={{ padding: 14, gap: 8 }}>
              <Text style={heading}>{label}</Text>
              <Text style={heading}>{t("originalDraft")}</Text>
              <Text selectable style={body} accessibilityLabel={status.before}>
                {diff ? highlight(diff.before, "line-through") : status.before}
              </Text>
              {diff && <>
                <Text style={heading}>{t("correctedDraft")}</Text>
                <Text selectable style={body} accessibilityLabel={status.after}>
                  {highlight(diff.after, "underline")}
                </Text>
              </>}
            </ScrollView>
          );
        })} />;
    }
    if (state.phase === "idle" || layout.platform !== "web") return null;
    return (
      <LivePanel
        state={state}
        correctionLabel={enabled ? t(status?.kind === "readyToCorrect" ? "aiReady" : "aiInactive") : undefined}
        theme={theme}
        chosenModel={chosen.status === "ready" ? chosen.values.model : null}
        onStop={() => void controller.stop()}
        onCancel={() => controller.cancel()}
        onPickModel={() => openPopover(ModelPicker)}
      />
    );
  }
  cleanups.push(client.addComposerPillItem({ id: "live", title: "Live Dictation", Component: LivePill }));

  if (Platform.OS === "web") {
    cleanups.push(watchFields(), fieldButton(controller, () => client.rpc(fieldsRpc, {}).then(setAllowed)));
  }

  // Other plugins can dictate into their own fields with this. Mira's side question box does.
  // docs/for-plugins.md describes it, so change it only by adding, and raise `version` when you do.
  // Desktop only: a phone uses its own microphone instead of the host's.
  const shared = globalThis as unknown as Record<symbol, unknown>;
  const key = Symbol.for("june-oh.live-dictation");
  const { getState, subscribe } = controller;
  const door = {
    version: 1,
    getState,
    subscribe,
    start: controller.start.bind(controller),
    stop: controller.stop.bind(controller),
    cancel: controller.cancel.bind(controller),
  };
  if (Platform.OS === "web") shared[key] = door;

  return () => {
    if (shared[key] === door) delete shared[key];
    correction?.dispose();
    controller.cancel();
    for (const cleanup of cleanups) cleanup();
  };
}
