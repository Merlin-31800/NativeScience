import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  Animated,
  AppState,
  Keyboard,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View,
} from "react-native";
import { Text } from "./Typography";
import { themedStyles, useTheme } from "./Theme";
import Svg, {
  Circle,
  Defs,
  RadialGradient,
  Rect,
  Stop,
} from "react-native-svg";
import { Glass, Icon } from "./Glass";
import { t } from "./mobileText";
import { useReducedMotion } from "./useReducedMotion";

type Speech =
  typeof import("expo-speech-recognition").ExpoSpeechRecognitionModule;
type Props = {
  onTranscript(text: string): void;
  disabled?: boolean;
  preview?: boolean;
};

const inBackground = () => AppState.currentState === "background";

// Only a deliberate microphone press may request permission or start recognition.
function useDictation(
  disabled: boolean,
  onFinal: (text: string) => void,
  onError: (message: string) => void,
) {
  const [phase, setPhase] = useState<
    "idle" | "preparing" | "listening" | "finishing"
  >("idle");
  const [interim, setInterim] = useState("");
  const cancel = useRef<(() => void) | null>(null);
  const stop = useRef<(() => void) | null>(null);
  const reset = useCallback(() => {
    cancel.current?.();
    setInterim("");
    setPhase("idle");
  }, []);

  useLayoutEffect(() => {
    if (disabled) reset();
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "background") reset();
    });
    return () => {
      sub?.remove();
      cancel.current?.();
    };
  }, [disabled, reset]);

  async function toggle() {
    if (disabled || inBackground()) return;
    if (cancel.current) {
      if (stop.current) stop.current();
      else reset();
      return;
    }
    let module: Speech | undefined;
    let requested = false;
    let finishing: ReturnType<typeof setTimeout> | undefined;
    const subs: { remove(): void }[] = [];
    const dispose = () => {
      cancel.current = null;
      stop.current = null;
      clearTimeout(finishing);
      subs.forEach((sub) => sub.remove());
      if (requested) {
        try {
          module?.abort();
        } catch {
          /* The system may already have closed the session. */
        }
      }
    };
    cancel.current = dispose;
    const current = () => cancel.current === dispose;
    const fail = (message: string) => {
      if (!current()) return;
      reset();
      onError(message);
    };
    setPhase("preparing");
    try {
      // Keeping this lazy lets an older client without the module use text chat.
      module = require("expo-speech-recognition")
        .ExpoSpeechRecognitionModule as Speech;
      if (!module.isRecognitionAvailable())
        return fail(t("Speech unavailable"));
      if (Platform.OS !== "web") {
        const permission = await module.requestPermissionsAsync();
        if (!current()) return;
        if (!permission.granted) return fail(t("Allow speech access"));
      }
      if (inBackground()) return reset();
      // Calling start() only requests capture. Until "start", another press
      // cancels the request instead of trying to flush a partial result.
      subs.push(
        module.addListener("start", () => {
          if (!current() || stop.current) return;
          if (inBackground()) return reset();
          setPhase("listening");
          stop.current = () => {
            if (finishing !== undefined) return;
            setPhase("finishing");
            finishing = setTimeout(() => fail(t("No speech detected")), 4000);
            try {
              module?.stop();
            } catch {
              fail(t("Speech unavailable"));
            }
          };
        }),
      );
      subs.push(
        module.addListener("result", ({ isFinal, results }) => {
          if (!current()) return;
          if (inBackground()) return reset();
          if (!stop.current && Platform.OS !== "web") return;
          const text = results[0]?.transcript.trim();
          if (!text) return;
          if (!isFinal) return setInterim(text);
          reset();
          onFinal(text);
        }),
      );
      subs.push(
        module.addListener("error", ({ error }) => {
          if (error === "not-allowed") fail(t("Allow speech access"));
          else if (error === "no-speech" || error === "speech-timeout")
            fail(t("No speech detected"));
          else fail(t("Speech unavailable"));
        }),
      );
      subs.push(
        module.addListener("end", () => {
          requested = false;
          fail(t("No speech detected"));
        }),
      );
      requested = true;
      module.start({ lang: "zh-CN", interimResults: true, continuous: false });
    } catch {
      fail(t("Speech unavailable"));
    }
  }
  return { phase, interim, toggle, reset };
}

function Breath({ orb, animate }: { orb: boolean; animate: boolean }) {
  const s = useStyles();
  const { dark } = useTheme();
  const value = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (!animate) {
      value.setValue(0);
      return;
    }
    const step = (toValue: number) =>
      Animated.timing(value, {
        toValue,
        duration: orb ? 1100 : 600,
        useNativeDriver: Platform.OS !== "web",
      });
    const animation = Animated.loop(Animated.sequence([step(1), step(0)]));
    animation.start();
    return () => animation.stop();
  }, [animate, orb, value]);
  const scale = value.interpolate({
    inputRange: [0, 1],
    outputRange: [orb ? 0.94 : 1, 1.08],
  });
  const opacity = value.interpolate({
    inputRange: [0, 1],
    outputRange: [orb ? 0.88 : 1, 1],
  });
  return (
    <Animated.View
      style={[orb ? s.orb : s.activeMic, { opacity, transform: [{ scale }] }]}
    >
      {orb ? (
        <Svg width="100%" height="100%" viewBox="0 0 136 136">
          <Defs>
            <RadialGradient id="voiceGlow" cx="35%" cy="35%" r="70%">
              <Stop offset="0" stopColor="#93c5fd" />
              <Stop offset=".55" stopColor="#3b82f6" />
              <Stop offset="1" stopColor="#1d4ed8" />
            </RadialGradient>
          </Defs>
          <Circle cx="68" cy="68" r="68" fill="url(#voiceGlow)" />
        </Svg>
      ) : (
        <Icon name="stop" color={dark ? "#fda4a4" : "#dc2626"} />
      )}
    </Animated.View>
  );
}

export function VoiceControls({
  onTranscript,
  disabled = false,
  preview = false,
}: Props) {
  const s = useStyles();
  const { colors } = useTheme();
  const [live, setLive] = useState(false);
  const [finalText, setFinalText] = useState("");
  const [error, setError] = useState("");
  const { height } = useWindowDimensions();
  const reduced = useReducedMotion();
  const { phase, interim, toggle, reset } = useDictation(
    disabled || preview,
    (value) => {
      if (live) setFinalText(value);
      else onTranscript(value);
    },
    (message) => {
      setFinalText("");
      setError(message);
      setLive(true);
    },
  );

  const recording = phase === "listening";
  const active = phase !== "idle";
  const draft = !active && !error && !preview && !disabled ? finalText : "";
  const status =
    phase === "preparing"
      ? t("Preparing dictation")
      : phase === "finishing"
        ? t("Finishing dictation")
        : recording
          ? t("Listening")
          : t("Live voice");

  function close() {
    reset();
    setLive(false);
    setFinalText("");
    setError("");
  }
  function listen() {
    if (preview) return setLive(true);
    setError("");
    if (!active) setFinalText("");
    void toggle();
  }
  const mic = (
    <Pressable
      testID={live ? "voice-panel-mic" : "voice-mic"}
      accessibilityRole="button"
      accessibilityLabel={
        phase === "preparing"
          ? t("Cancel dictation")
          : phase === "finishing"
            ? status
            : recording
              ? t("Stop dictation")
              : t("Dictate")
      }
      accessibilityState={{ busy: active && !recording }}
      disabled={disabled || phase === "finishing"}
      onPress={listen}
      style={({ pressed }) => [s.touch, pressed && !reduced && s.pressed]}
    >
      {recording ? (
        <Breath orb={false} animate={!reduced} />
      ) : (
        <Icon name={phase === "preparing" ? "close" : "mic"} />
      )}
    </Pressable>
  );
  return (
    <View style={s.actions}>
      {!live ? mic : <View style={s.touch} />}
      <Pressable
        testID="voice-live"
        accessibilityRole="button"
        accessibilityLabel={t("Live voice")}
        disabled={disabled || active}
        onPress={() => {
          Keyboard.dismiss();
          setLive(true);
        }}
        style={({ pressed }) => [s.touch, pressed && !reduced && s.pressed]}
      >
        <View style={s.wave}>
          <Icon name="wave" size={21} color={colors.muted} />
        </View>
      </Pressable>
      {live && (
        <Modal
          transparent
          animationType={reduced ? "none" : "fade"}
          onRequestClose={close}
        >
          <Glass variant="voice" testID="voice-panel" style={s.panel}>
            <View pointerEvents="none" style={StyleSheet.absoluteFill}>
              <Svg width="100%" height="100%">
                <Defs>
                  <RadialGradient id="voiceSky" cx="50%" cy="80%" r="68%">
                    <Stop offset="0" stopColor="#4f86f7" stopOpacity=".28" />
                    <Stop offset="1" stopColor={colors.canvas} />
                  </RadialGradient>
                </Defs>
                <Rect width="100%" height="100%" fill="url(#voiceSky)" />
              </Svg>
            </View>
            <View style={[s.content, height < 600 && s.compact]}>
              <View style={s.status}>
                <Text style={s.title} accessibilityLiveRegion="polite">
                  {status}
                </Text>
                {draft ? (
                  <ScrollView style={s.transcript}>
                    <Text style={s.hint} accessibilityLiveRegion="polite">
                      {draft}
                    </Text>
                  </ScrollView>
                ) : (
                  <Text
                    numberOfLines={4}
                    style={s.hint}
                    accessibilityLiveRegion={error ? "polite" : "none"}
                  >
                    {error ||
                      (preview
                        ? t("Voice preview")
                        : active
                          ? interim || t("Draft only")
                          : t("Voice hint"))}
                  </Text>
                )}
              </View>
              <Breath orb animate={recording && !reduced} />
              <View style={[s.actions, s.panelActions]}>
                {!preview && mic}
                {draft ? (
                  <Pressable
                    accessibilityRole="button"
                    style={s.insert}
                    onPress={() => {
                      close();
                      onTranscript(draft);
                    }}
                  >
                    <Text style={s.buttonText}>{t("Insert draft")}</Text>
                  </Pressable>
                ) : null}
                <Pressable
                  testID="voice-close"
                  accessibilityRole="button"
                  onPress={close}
                  style={s.end}
                >
                  <Text style={s.buttonText}>{t("End Live voice")}</Text>
                </Pressable>
              </View>
            </View>
          </Glass>
        </Modal>
      )}
    </View>
  );
}
const useStyles = themedStyles((c) => ({
  actions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  panelActions: { flexWrap: "wrap", maxWidth: "100%" },
  touch: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  pressed: { transform: [{ scale: 0.92 }] },
  activeMic: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: "rgba(239,68,68,.14)",
    alignItems: "center",
    justifyContent: "center",
  },
  wave: {
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: "transparent",
    alignItems: "center",
    justifyContent: "center",
  },
  panel: { flex: 1, borderRadius: 0 },
  content: {
    flex: 1,
    alignSelf: "stretch",
    alignItems: "center",
    justifyContent: "space-between",
    paddingTop: 84,
    paddingBottom: 54,
    paddingHorizontal: 12,
    gap: 12,
  },
  compact: { paddingVertical: 22 },
  status: { gap: 6, paddingHorizontal: 12 },
  transcript: { maxHeight: 84 },
  title: {
    textAlign: "center",
    fontSize: 18,
    fontWeight: "600",
    color: c.ink,
  },
  hint: { textAlign: "center", fontSize: 14, lineHeight: 21, color: c.muted },
  orb: {
    height: 136,
    flexShrink: 1,
    aspectRatio: 1,
    borderRadius: 68,
    shadowColor: "#3b82f6",
    shadowRadius: 60,
    shadowOpacity: 0.45,
    shadowOffset: { width: 0, height: 0 },
  },
  insert: {
    borderRadius: 24,
    backgroundColor: c.dark ? "#315fb3" : "#1d4ed8",
    justifyContent: "center",
    paddingHorizontal: 14,
    minHeight: 48,
  },
  end: {
    borderRadius: 24,
    backgroundColor: "#bf3030",
    justifyContent: "center",
    paddingHorizontal: 20,
    minHeight: 48,
  },
  buttonText: { color: "#fff", fontWeight: "600", fontSize: 15 },
}));
