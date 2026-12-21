import { betterAuth, type BetterAuthOptions } from "better-auth";
import { expo } from "@better-auth/expo";
import { bearer } from "better-auth/plugins";
export { getMigrations } from "better-auth/db/migration";

export function createNexusAuth(options: {
  database: BetterAuthOptions["database"];
  origin: string;
  secret: string;
  sendMail(email: string, subject: string, url: string): Promise<void>;
}) {
  return betterAuth({
    appName: "NEXUS",
    baseURL: options.origin,
    secret: options.secret,
    database: options.database,
    trustedOrigins: [options.origin, "nexus://", "nexus-mobile://"],
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: async ({ user, url }) =>
        options.sendMail(user.email, "重置 NEXUS 密码", url),
    },
    emailVerification: {
      sendOnSignUp: true,
      sendVerificationEmail: async ({ user, url }) =>
        options.sendMail(user.email, "验证 NEXUS 邮箱", url),
    },
    session: { expiresIn: 60 * 60 * 24 * 7, updateAge: 60 * 60 * 24 },
    rateLimit: { enabled: true, window: 60, max: 30 },
    logger: {
      level: "error",
      log: (level) =>
        console.error(JSON.stringify({ event: "auth_error", level })),
    },
    plugins: [expo(), bearer()],
  });
}
