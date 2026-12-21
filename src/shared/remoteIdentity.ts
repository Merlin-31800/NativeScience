import nacl from "tweetnacl";

export const toHex = (value: Uint8Array): string =>
  Array.from(value, (b) => b.toString(16).padStart(2, "0")).join("");
export function fromHex(value: string): Uint8Array {
  if (!/^(?:[a-f0-9]{2})+$/i.test(value))
    throw new Error("Invalid key encoding");
  return Uint8Array.from(value.match(/../g)!, (pair) => parseInt(pair, 16));
}
export function comparisonCode(
  hostId: string,
  hostKey: string,
  phoneId: string,
  phoneKey: string,
): string {
  const digest = nacl.hash(
    new TextEncoder().encode(
      JSON.stringify([hostId, hostKey, phoneId, phoneKey]),
    ),
  );
  return String(
    ((digest[0] << 16) | (digest[1] << 8) | digest[2]) % 1000000,
  ).padStart(6, "0");
}
export function signChallenge(
  hostId: string,
  phoneId: string,
  nonce: string,
  secretKey: string,
): string {
  return toHex(
    nacl.sign.detached(
      new TextEncoder().encode(JSON.stringify([hostId, phoneId, nonce])),
      fromHex(secretKey),
    ),
  );
}
export function verifyChallenge(
  hostId: string,
  phoneId: string,
  nonce: string,
  signature: string,
  publicKey: string,
): boolean {
  try {
    return nacl.sign.detached.verify(
      new TextEncoder().encode(JSON.stringify([hostId, phoneId, nonce])),
      fromHex(signature),
      fromHex(publicKey),
    );
  } catch {
    return false;
  }
}
export function deviceProof(
  deviceId: string,
  secretKey: string,
  method: string,
  path: string,
  body: unknown,
  nonce: string,
): Record<string, string> {
  const time = String(Date.now());
  const payload = JSON.stringify([
    deviceId,
    method,
    path,
    time,
    nonce,
    body ?? null,
  ]);
  return {
    "X-Nexus-Device": deviceId,
    "X-Nexus-Time": time,
    "X-Nexus-Nonce": nonce,
    "X-Nexus-Signature": toHex(
      nacl.sign.detached(new TextEncoder().encode(payload), fromHex(secretKey)),
    ),
  };
}
