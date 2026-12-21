import { useSyncExternalStore } from "react";
import { AccessibilityInfo, Platform } from "react-native";

// Use a single OS listener even when every row mounts an animated button.
const listeners = new Set<() => void>();
let subscription: { remove(): void } | undefined;
let reduced = true;

function subscribe(notify: () => void) {
  if (!listeners.size) reduced = snapshot();
  listeners.add(notify);
  if (listeners.size === 1) {
    let awaitingInitial = true;
    const update = (value: boolean) => {
      awaitingInitial = false;
      if (value === reduced) return;
      reduced = value;
      listeners.forEach((listener) => listener());
    };
    const events = AccessibilityInfo.addEventListener(
      "reduceMotionChanged",
      update,
    );
    void AccessibilityInfo.isReduceMotionEnabled().then(
      (value) => {
        if (awaitingInitial) update(value);
      },
      () => {},
    );
    subscription = {
      remove() {
        awaitingInitial = false;
        events?.remove();
      },
    };
  }
  return () => {
    listeners.delete(notify);
    if (!listeners.size) {
      subscription?.remove();
      subscription = undefined;
      reduced = true;
    }
  };
}

function snapshot() {
  return !listeners.size &&
    Platform.OS === "web" &&
    typeof window !== "undefined"
    ? (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? true)
    : reduced;
}

export function useReducedMotion(): boolean {
  return useSyncExternalStore(subscribe, snapshot, () => true);
}
