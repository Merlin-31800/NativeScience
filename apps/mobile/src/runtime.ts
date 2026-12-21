import * as Crypto from "expo-crypto";
import * as SecureStore from "./storage";
import { MobileReviewStore } from "./MobileReviewStore";
import { reviewDeviceId, reviewPersistence } from "./reviewPersistence";
import Constants from "expo-constants";
import { createAuthClient } from "better-auth/react";
import { expoClient } from "@better-auth/expo/client";
import nacl from "tweetnacl";
import { generateKeyPair, exportPublicKey } from "@getpaseo/relay/e2ee";
import { RemoteCloud } from "../../../src/shared/remoteCloud";
import { toHex, deviceProof } from "../../../src/shared/remoteIdentity";
import type { RemoteDevice } from "../../../src/shared/remoteProtocol";

nacl.setPRNG((array, count) => array.set(Crypto.getRandomBytes(count)));
export const origin = String(
  Constants.expoConfig?.extra?.controlOrigin ?? "",
).replace(/\/$/, "");
export const auth = origin
  ? createAuthClient({
      baseURL: origin,
      plugins: [
        expoClient({
          scheme: "nexus-mobile",
          storagePrefix: "nexus",
          storage: SecureStore,
        }),
      ],
    })
  : undefined;
let currentIdentity: PhoneIdentity | undefined;
export const cloud = origin
  ? new RemoteCloud(
      origin,
      async (): Promise<Record<string, string>> => {
        const cookie = await auth?.getCookie();
        return cookie ? { Cookie: cookie } : {};
      },
      (method, path, body) =>
        currentIdentity
          ? deviceProof(
              currentIdentity.device.id,
              currentIdentity.secretKey,
              method,
              path,
              body,
              Crypto.randomUUID(),
            )
          : {},
    )
  : undefined;
export interface PhoneIdentity {
  device: RemoteDevice;
  secretKey: string;
  reviewDeviceId?: string;
}
let localReviews: { deviceId: string; store: MobileReviewStore } | undefined;
export function reviewsFor(deviceId: string) {
  if (localReviews?.deviceId !== deviceId) {
    localReviews = {
      deviceId,
      store: new MobileReviewStore(
        SecureStore,
        deviceId,
        reviewPersistence(deviceId),
      ),
    };
  }
  return localReviews.store;
}
export async function forgetIdentity(
  userId: string,
  phoneId: string,
): Promise<void> {
  const suffix = userId.replace(/[^a-zA-Z0-9._-]/g, "_");
  // A damaged review cache must not keep a revoked device signed in.
  try {
    await reviewsFor(await reviewDeviceId(userId, origin, phoneId)).forget();
  } catch {
    console.warn("Failed to clear local Git comments during device reset");
  }
  localReviews = undefined;
  await SecureStore.deleteItemAsync(`nexus.identity.${suffix}`);
  await SecureStore.deleteItemAsync(`nexus.pins.${suffix}`);
  await SecureStore.deleteItemAsync(`nexus.pending.${phoneId}`);
  currentIdentity = undefined;
}
export async function identity(userId: string): Promise<PhoneIdentity> {
  const key = `nexus.identity.${userId.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
  const previous = await SecureStore.getItemAsync(key);
  if (previous) {
    const saved: PhoneIdentity = JSON.parse(previous);
    currentIdentity = saved;
    return {
      ...saved,
      reviewDeviceId: await reviewDeviceId(userId, origin, saved.device.id),
    };
  }
  const sign = nacl.sign.keyPair(),
    box = generateKeyPair();
  const value: PhoneIdentity = {
    device: {
      id: Crypto.randomUUID(),
      name: "我的手机",
      kind: "phone",
      publicKey: exportPublicKey(box.publicKey),
      signingKey: toHex(sign.publicKey),
    },
    secretKey: toHex(sign.secretKey),
  };
  await SecureStore.setItemAsync(key, JSON.stringify(value));
  currentIdentity = value;
  return {
    ...value,
    reviewDeviceId: await reviewDeviceId(userId, origin, value.device.id),
  };
}
export async function pins(userId: string): Promise<Record<string, string>> {
  return JSON.parse(
    (await SecureStore.getItemAsync(
      `nexus.pins.${userId.replace(/[^a-zA-Z0-9._-]/g, "_")}`,
    )) ?? "{}",
  );
}
export async function pin(
  userId: string,
  hostId: string,
  publicKey: string,
): Promise<void> {
  const previous = await pins(userId);
  if (previous[hostId] && previous[hostId] !== publicKey)
    throw new Error("电脑身份已改变，请在电脑端重新授权并重新安装本手机身份");
  await SecureStore.setItemAsync(
    `nexus.pins.${userId.replace(/[^a-zA-Z0-9._-]/g, "_")}`,
    JSON.stringify({ ...previous, [hostId]: publicKey }),
  );
}
