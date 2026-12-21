import { createHash, randomUUID } from "node:crypto";
import {
  linkSync,
  lstatSync,
  realpathSync,
  renameSync,
  type Stats,
  unlinkSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathKey } from "../workspaces/routing";

export const sourceSignature = (stat: Stats) =>
  [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");

export function sourceVersion(file: string, stat: Stats, bytes: Buffer) {
  return createHash("sha256")
    .update(JSON.stringify([file, sourceSignature(stat)]))
    .update(bytes)
    .digest("hex");
}

function matches(file: string, expected: Stats, linked = false) {
  const current = lstatSync(file, { throwIfNoEntry: false });
  if (!current?.isFile()) return false;
  // Exclusive creation changes ctime on the temporary hard link. Verify
  // ownership before cleanup even if another writer reused its name.
  if (linked)
    return (
      current.nlink > 1 &&
      current.dev === expected.dev &&
      current.ino === expected.ino
    );
  return sourceSignature(current) === sourceSignature(expected);
}

// Stage beside the source, then revalidate the whole original and authorization.
// No await between the final checks and publication. Only local "save as" and
// copy operations can request exclusive creation (no original file).
export async function publishSourceFile(
  file: string,
  original: Stats | undefined,
  data: Buffer,
  authorize: () => void,
  verify?: () => Promise<unknown>,
) {
  const parent = dirname(file);
  const temp = join(parent, ".source-" + randomUUID() + ".tmp");
  function checkParent() {
    authorize();
    if (pathKey(realpathSync(parent)) !== pathKey(parent))
      throw Object.assign(new Error("FORBIDDEN"), { code: "FORBIDDEN" });
  }
  checkParent();
  const handle = await open(temp, "wx", 0o600);
  let prepared: Stats | undefined;
  let linked = false;
  try {
    try {
      checkParent();
      await handle.writeFile(data);
      if (original) await handle.chmod(original.mode & 0o777);
      await handle.sync();
    } finally {
      try {
        prepared = await handle.stat();
      } finally {
        await handle.close();
      }
    }
    await verify?.();
    checkParent();
    if (!matches(temp, prepared) || (original && !matches(file, original)))
      throw Object.assign(new Error("CONFLICT"), { code: "CONFLICT" });
    if (original) {
      renameSync(temp, file);
      prepared = undefined;
    } else {
      linkSync(temp, file);
      linked = true;
    }
  } finally {
    try {
      if (
        prepared &&
        pathKey(realpathSync(parent)) === pathKey(parent) &&
        matches(temp, prepared, linked)
      )
        unlinkSync(temp);
    } catch {
      /* Never remove a replacement created by another writer. */
    }
  }
}
