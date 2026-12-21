import { createPublicKey, verify } from "node:crypto";
import { HttpError } from "./repository";
export class DeviceProofVerifier {
  private seen = new Map<string, number>();
  verify(
    headers: Headers,
    publicKey: string,
    method: string,
    path: string,
    body: unknown,
  ): void {
    const deviceId = headers.get("x-nexus-device"),
      time = headers.get("x-nexus-time"),
      nonce = headers.get("x-nexus-nonce"),
      signature = headers.get("x-nexus-signature");
    if (
      !deviceId ||
      !time ||
      !nonce ||
      !signature ||
      !/^[a-f0-9]{128}$/.test(signature) ||
      !/^[a-f0-9]{64}$/.test(publicKey) ||
      !/^[a-f0-9-]{36}$/.test(nonce) ||
      !Number.isFinite(Number(time)) ||
      Math.abs(Date.now() - Number(time)) > 60000
    )
      throw new HttpError(403, "设备凭据无效");
    const key = createPublicKey({
      key: Buffer.concat([
        Buffer.from("302a300506032b6570032100", "hex"),
        Buffer.from(publicKey, "hex"),
      ]),
      format: "der",
      type: "spki",
    });
    const payload = JSON.stringify([
      deviceId,
      method,
      path,
      time,
      nonce,
      body ?? null,
    ]);
    if (!verify(null, Buffer.from(payload), key, Buffer.from(signature, "hex")))
      throw new HttpError(403, "设备签名无效");
    const replayKey = `${deviceId}:${nonce}`;
    if (this.seen.has(replayKey)) throw new HttpError(403, "设备请求已使用");
    if (this.seen.size > 10000)
      for (const [key, expires] of this.seen)
        if (expires < Date.now()) this.seen.delete(key);
    if (this.seen.size > 20000) throw new HttpError(429, "请求过于频繁");
    this.seen.set(replayKey, Date.now() + 120000);
  }
}
