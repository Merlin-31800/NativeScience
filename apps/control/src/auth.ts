import { createNexusAuth } from "./authFactory";
import { Pool } from "pg";
import nodemailer from "nodemailer";

export function required(name: string): string {
  const value = process.env[name];
  if (!value || value.includes("replace_"))
    throw new Error(`Missing or placeholder environment variable: ${name}`);
  return value;
}
export const pool = new Pool({ connectionString: required("DATABASE_URL") });
const origin = required("PUBLIC_ORIGIN");
if (!origin.startsWith("https://") && process.env.NODE_ENV !== "test")
  throw new Error("PUBLIC_ORIGIN must use HTTPS");
const secret = required("BETTER_AUTH_SECRET");
if (secret.length < 32)
  throw new Error("BETTER_AUTH_SECRET must contain at least 32 characters");
const mailer = nodemailer.createTransport({
  host: required("SMTP_HOST"),
  port: Number(process.env.SMTP_PORT ?? 465),
  secure: process.env.SMTP_SECURE !== "false",
  auth: { user: required("SMTP_USER"), pass: required("SMTP_PASSWORD") },
});
async function mail(
  email: string,
  subject: string,
  url: string,
): Promise<void> {
  await mailer.sendMail({
    from: required("SMTP_FROM"),
    to: email,
    subject,
    text: `${subject}\n\n${url}\n\n如果这不是您的操作，请忽略此邮件。`,
  });
}
export const auth = createNexusAuth({
  origin,
  secret,
  database: pool,
  sendMail: mail,
});
