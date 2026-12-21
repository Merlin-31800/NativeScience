import { readFile } from "node:fs/promises";
import { getMigrations } from "better-auth/db/migration";
import { auth, pool } from "./auth";
const migration = await getMigrations(auth.options);
await migration.runMigrations();
await pool.query(
  await readFile(new URL("./schema.sql", import.meta.url), "utf-8"),
);
await pool.end();
console.log("Account and device migrations completed.");
