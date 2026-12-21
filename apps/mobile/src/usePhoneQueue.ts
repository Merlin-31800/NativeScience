import { useEffect, useMemo, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import * as Crypto from "expo-crypto";
import type { RemoteClient } from "../../../src/shared/RemoteClient";
import { PhoneQueue, emptyQueue, queueReceipt } from "./PhoneQueue";

const emptySnapshot = () => emptyQueue;
const emptySubscribe = () => () => {};
export function usePhoneQueue(
  remote: RemoteClient | undefined,
  sessionId: string,
  workspaceId: string | undefined,
  generation: number | undefined,
  running: boolean,
  owner: object | undefined,
  hostId: string | undefined,
) {
  const controller = useMemo(
    () =>
      remote && sessionId && workspaceId && owner && hostId
        ? new PhoneQueue(
            remote,
            { sessionId, workspaceId },
            Crypto.randomUUID,
            queueReceipt(
              owner,
              JSON.stringify([hostId, workspaceId, sessionId]),
            ),
          )
        : undefined,
    [remote, sessionId, workspaceId, owner, hostId],
  );
  const state = useSyncExternalStore(
    controller?.subscribe ?? emptySubscribe,
    controller?.snapshot ?? emptySnapshot,
  );
  const active = running || !!state.queue.items.length;
  useEffect(() => {
    if (!controller || generation === undefined) return;
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      if (done) return;
      if (
        AppState.currentState !== "background" &&
        AppState.currentState !== "inactive"
      )
        await controller.refresh(true);
      if (!done) timer = setTimeout(poll, active ? 2000 : 12000);
    };
    void poll();
    const sub = AppState.addEventListener("change", (status) => {
      if (status === "active") void controller.refresh(true);
    });
    return () => {
      done = true;
      clearTimeout(timer);
      sub.remove();
    };
  }, [controller, generation, active, running]);
  return { controller, state };
}
