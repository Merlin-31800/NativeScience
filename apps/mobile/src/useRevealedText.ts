import { useLayoutEffect, useState } from "react";
import { AppState } from "react-native";
import { useReducedMotion } from "./useReducedMotion";
import {
  advanceReveal,
  revealFrame,
  revealTarget,
  visiblePrefix,
} from "./textReveal";

/** Mounted only for the last live text block. Attachment and reconnection
 * paint the authoritative snapshot; only uninterrupted additions are paced. */
export function useRevealedText(content: string, enabled: boolean) {
  const reduced = useReducedMotion();
  const [active, setActive] = useState(
    () => AppState.currentState === "active",
  );
  useLayoutEffect(() => {
    const listener = AppState.addEventListener("change", (state) =>
      setActive(state === "active"),
    );
    return () => listener?.remove();
  }, []);
  const pace =
    enabled &&
    active &&
    !reduced &&
    typeof requestAnimationFrame === "function";
  const [current, setCurrent] = useState(() =>
    revealTarget(null, content, pace),
  );
  const next = revealTarget(current, content, pace);
  if (next !== current) setCurrent(next);
  const pending = next.offset < next.target.length;

  // Keep a single clock across target updates. Cancelling and restarting on
  // each incoming packet could starve the clock during a busy stream.
  useLayoutEffect(() => {
    if (!pending) return;
    let previous: number | null = null;
    let cancelled = false;
    const tick = (now: number) => {
      if (cancelled) return;
      const frame = revealFrame(previous, now);
      request = requestAnimationFrame(tick);
      if (!frame) return;
      previous = frame.at;
      setCurrent((state) => advanceReveal(state, frame.elapsed));
    };
    let request = requestAnimationFrame(tick);
    return () => {
      cancelled = true;
      cancelAnimationFrame(request);
    };
  }, [pending]);
  return visiblePrefix(next);
}
