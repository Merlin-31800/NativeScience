import type { EncryptedChannel } from "@getpaseo/relay/e2ee";
import type { RemoteReply } from "../../shared/remoteProtocol";

// Both WebSocket hops in apps/control/src/server.ts enforce this wire limit.
export const RELAY_MAX_PAYLOAD = 2 * 1024 * 1024;

export function encodeRemoteReply(
  reply: RemoteReply,
  channel: Pick<EncryptedChannel, "outboundWireByteLength">,
  canResync: boolean,
): string | undefined {
  const text = JSON.stringify(reply);
  if (channel.outboundWireByteLength(text) <= RELAY_MAX_PAYLOAD) return text;
  if (reply.type === "response") {
    const error = {
      code: "PAYLOAD_TOO_LARGE",
      message: "内容超过远程传输上限，请在电脑端查看。",
    };
    // RemoteBridge rolls back the subscription before sending the error.
    if (!reply.error) throw Object.assign(new Error(error.message), error);
    // Invalid requests can echo an unvalidated, oversized ID.
    return JSON.stringify({
      type: "response",
      id: reply.id.length <= 36 ? reply.id : "",
      error,
    });
  }
  if (reply.type === "events" && canResync && reply.batch.length) {
    // Each batch belongs to one RemoteBridge slot. Never forward a partial
    // batch: even its last item may change permissions or finish the run.
    const notice = JSON.stringify({
      type: "syncRequired",
      sessionId: reply.batch[0].sessionId,
      subscriptionId: reply.subscriptionId,
    });
    if (channel.outboundWireByteLength(notice) <= RELAY_MAX_PAYLOAD)
      return notice;
  }
  // Older clients recover their cursor only via a new connection.
  return undefined;
}
