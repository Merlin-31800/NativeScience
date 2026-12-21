import type { ReviewPersistence } from "./MobileReviewStore";

// Native clients already have a durable phone identity and use SecureStore.
export async function reviewDeviceId(
  _owner: string,
  _server: string,
  phoneId: string,
) {
  return phoneId;
}
export function reviewPersistence(
  _deviceId: string,
): ReviewPersistence | undefined {
  return undefined;
}
