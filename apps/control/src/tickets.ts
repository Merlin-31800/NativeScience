import { createHmac, timingSafeEqual, randomUUID } from "node:crypto";
import type { Principal } from "./repository";
export interface Ticket extends Principal {
  hostId: string;
  phoneId?: string;
  role: "server" | "client";
  expires: number;
  nonce: string;
}
export class Tickets {
  constructor(private secret: string) {
    if (secret.length < 32) throw new Error("Ticket secret too short");
  }
  issue(input: Omit<Ticket, "expires" | "nonce">): string {
    const payload = Buffer.from(
      JSON.stringify({
        ...input,
        expires: Date.now() + 60000,
        nonce: randomUUID(),
      }),
    ).toString("base64url");
    return `${payload}.${createHmac("sha256", this.secret).update(payload).digest("base64url")}`;
  }
  verify(raw: string): Ticket {
    const [payload, signature, extra] = raw.split(".");
    if (!payload || !signature || extra) throw new Error("Invalid ticket");
    const expected = createHmac("sha256", this.secret).update(payload).digest();
    const actual = Buffer.from(signature, "base64url");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
      throw new Error("Invalid ticket");
    const value = JSON.parse(
      Buffer.from(payload, "base64url").toString(),
    ) as Ticket;
    if (!Number.isFinite(value.expires) || value.expires < Date.now())
      throw new Error("Expired ticket");
    return value;
  }
}
