import { expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import {
  createNexusAuth,
  getMigrations,
} from "../apps/control/src/authFactory";

it("real Better Auth migrates PostgreSQL, requires email verification, authenticates and revokes sessions on password reset (mail captured locally)", async () => {
  const db = new PGlite();
  await db.waitReady;
  const mails: Array<{ email: string; url: string }> = [];
  // pg wire/connection facade only; SQL, schema, hashing and auth handlers are real.
  const pool = {
    connect: async () => ({
      query: async (sql: string, params?: unknown[]) => {
        const result = await db.query(sql, params);
        return { rows: result.rows, rowCount: result.affectedRows };
      },
      release: () => {},
    }),
    end: async () => {},
  };
  const origin = "http://localhost:19483";
  const auth = createNexusAuth({
    origin,
    secret: "local-auth-integration-".repeat(4),
    database: pool as any,
    sendMail: async (email, _subject, url) => {
      mails.push({ email, url });
    },
  });
  try {
    const migration = await getMigrations(auth.options);
    await migration.runMigrations();
    const request = (path: string, value: unknown) =>
      auth.handler(
        new Request(origin + "/api/auth" + path, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: origin },
          body: JSON.stringify(value),
        }),
      );
    const credentials = {
      email: "mobile@example.test",
      password: "Strong-test-password-123",
    };
    const signup = await request("/sign-up/email", {
      ...credentials,
      name: "Mobile test",
      callbackURL: origin + "/verified",
    });
    expect(signup.status).toBe(200);
    expect(mails.length).toBe(1);
    const unverified = await request("/sign-in/email", credentials);
    expect(unverified.status).toBe(403);
    const verify = await auth.handler(new Request(mails[0].url));
    expect([200, 302]).toContain(verify.status);
    const login = await request("/sign-in/email", credentials);
    expect(login.status).toBe(200);
    const token = login.headers.get("set-auth-token");
    expect(token).toBeTruthy();
    const session = await auth.api.getSession({
      headers: new Headers({ Authorization: `Bearer ${token}` }),
    });
    expect(session?.user.emailVerified).toBe(true);
    const recovery = await request("/request-password-reset", {
      email: credentials.email,
      redirectTo: origin + "/reset-password",
    });
    expect(recovery.status).toBe(200);
    const resetUrl = new URL(mails.at(-1)!.url);
    const resetToken = resetUrl.pathname.split("/").at(-1)!;
    const reset = await request("/reset-password", {
      token: resetToken,
      newPassword: "Changed-test-password-456",
    });
    expect(reset.status).toBe(200);
    expect(
      await auth.api.getSession({
        headers: new Headers({ Authorization: `Bearer ${token}` }),
      }),
    ).toBeNull();
    expect((await request("/sign-in/email", credentials)).status).toBe(401);
    const limited = await request("/sign-in/email", {
      ...credentials,
      password: "Changed-test-password-456",
    });
    expect(limited.status).toBe(429);
    await new Promise((resolve) =>
      setTimeout(
        resolve,
        Number(limited.headers.get("X-Retry-After")) * 1000 + 50,
      ),
    );
    const changed = await request("/sign-in/email", {
      ...credentials,
      password: "Changed-test-password-456",
    });
    expect(changed.status).toBe(200);
  } finally {
    await db.close();
  }
}, 30000);
