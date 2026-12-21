import { createHash } from "node:crypto";
import {
  constants,
  lstatSync,
  mkdirSync,
  realpathSync,
  rmdirSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { extname, isAbsolute, join, resolve } from "node:path";
import { PNG } from "image-size/types/png";
import { JPG } from "image-size/types/jpg";
import { GIF } from "image-size/types/gif";
import { WEBP } from "image-size/types/webp";
import {
  UPLOAD_CHUNK_BYTES,
  UPLOAD_DIRECTORY,
  uploadCancelSchema,
  uploadChunkSchema,
  uploadListSchema,
  type UploadCancel,
  type UploadChunk,
  type UploadedAttachment,
  type UploadResult,
} from "../../shared/remoteUpload";
import type { ChatAttachment } from "../../shared/types";
import { MAX_INLINE_IMAGE_BYTES } from "../agent/providers/LLMProvider";
import { SandboxGuard } from "../agent/sandbox/SandboxGuard";
import { pathKey } from "../workspaces/routing";
import { publishSourceFile, sourceSignature } from "./publishSourceFile";

const EXPIRY_MS = 5 * 60_000;
const MAX_PENDING = 8;
const MAX_BUFFERED_BYTES = 40 * 1024 * 1024;
const MAX_RECEIPTS = 128;
const sha256 = (data: Buffer) =>
  createHash("sha256").update(data).digest("hex");
type Grant = () => boolean;
function fail(code: string): never {
  throw Object.assign(new Error(code), { code });
}
function authorize(allowed: Grant) {
  if (!allowed()) fail("FORBIDDEN");
}
// Never forward OS errors containing absolute paths to the phone.
function translate(error: unknown): never {
  switch ((error as NodeJS.ErrnoException)?.code) {
    case "ENOENT":
    case "ENOTDIR":
      return fail("NOT_FOUND");
    case "EACCES":
    case "EPERM":
    case "ELOOP":
    case "EROFS":
    case "FORBIDDEN":
      return fail("FORBIDDEN");
    case "EEXIST":
    case "CONFLICT":
      return fail("CONFLICT");
    default:
      return fail("IO_ERROR");
  }
}

const imageTypes = {
  ".png": [PNG, "image/png"],
  ".jpg": [JPG, "image/jpeg"],
  ".jpeg": [JPG, "image/jpeg"],
  ".gif": [GIF, "image/gif"],
  ".webp": [WEBP, "image/webp"],
} as const;
function imageMime(name: string, data: Buffer) {
  const type =
    imageTypes[extname(name).toLowerCase() as keyof typeof imageTypes];
  if (!type || data.length > MAX_INLINE_IMAGE_BYTES) return;
  try {
    const [parser, mime] = type;
    if (!parser.validate(data)) return;
    const { width, height } = parser.calculate(data);
    if (width > 0 && height > 0) return mime;
  } catch {
    // Unsupported or damaged images remain ordinary workspace files.
  }
}

// Check every component, including a workspace or upload folder replaced by
// another real directory between chunks. Never create missing parents recursively.
function directory(path: string, expected?: string) {
  const stat = lstatSync(path, { bigint: true });
  if (
    !stat.isDirectory() ||
    pathKey(realpathSync.native(path)) !== pathKey(path)
  )
    fail("FORBIDDEN");
  const key = [stat.dev, stat.ino].join(":");
  if (expected && expected !== key) fail("CONFLICT");
  return key;
}
function location(workspace: string, id: string, name: string) {
  if (!isAbsolute(workspace)) fail("FORBIDDEN");
  const root = resolve(workspace);
  const folder = join(root, UPLOAD_DIRECTORY);
  const parent = join(folder, id);
  const file = join(parent, name);
  const guard = new SandboxGuard({ workspaceRoot: root, allowTempDirs: false });
  if (
    !guard.validateFileTarget(file).passed ||
    /(^|[\\/])\.git([\\/]|$)/i.test(root)
  )
    fail("FORBIDDEN");
  const rootId = directory(root);
  let folderId = lstatSync(folder, { throwIfNoEntry: false })
    ? directory(folder)
    : undefined;
  let parentId: string | undefined;
  const check = () => {
    directory(root, rootId);
    if (folderId) directory(folder, folderId);
    if (parentId) directory(parent, parentId);
  };
  function prepare(create: boolean) {
    check();
    if (create && !folderId && !lstatSync(folder, { throwIfNoEntry: false }))
      mkdirSync(folder, 0o700);
    folderId = directory(folder, folderId);
    if (create) mkdirSync(parent, 0o700);
    parentId = directory(parent);
    check();
  }
  return { file, parent, prepare, check };
}

async function publish(
  target: ReturnType<typeof location>,
  input: UploadChunk,
  bytes: Buffer,
  allowed: Grant,
): Promise<UploadResult> {
  const { uploadId: id, name, size } = input;
  const mimeType = imageMime(name, bytes);
  const attachment: UploadedAttachment = {
    id,
    name,
    size,
    sha256: sha256(bytes),
    relativePath: [UPLOAD_DIRECTORY, id, name].join("/"),
    ...(mimeType ? { mimeType } : {}),
  };
  try {
    authorize(allowed);
    target.prepare(true);
    try {
      await publishSourceFile(target.file, undefined, bytes, () => {
        authorize(allowed);
        target.check();
      });
    } catch (error) {
      try {
        target.check();
        rmdirSync(target.parent);
      } catch {
        /* Never remove a replacement or a non-empty directory. */
      }
      throw error;
    }
    return { received: size, attachment };
  } catch (error) {
    return translate(error);
  }
}

function ownerKey(p: UploadCancel, workspace: string, phoneId: string) {
  return JSON.stringify([
    phoneId,
    p.sessionId,
    p.workspaceId,
    pathKey(workspace),
    p.uploadId,
  ]);
}

interface Transfer {
  owner: string;
  name: string;
  size: number;
  target: ReturnType<typeof location>;
  buffer?: Buffer;
  received: number;
  hashes: string[];
  result?: Promise<UploadResult>;
  timer?: NodeJS.Timeout;
}

class PhoneUploads {
  private readonly transfers = new Map<string, Transfer>();
  private readonly cancelled = new Map<string, NodeJS.Timeout>();

  cancel(input: UploadCancel, workspace: string, phoneId: string): boolean {
    const parsed = uploadCancelSchema.safeParse(input);
    if (!parsed.success || !phoneId || !isAbsolute(workspace))
      fail("INVALID_REQUEST");
    const key = parsed.data.uploadId.toLowerCase();
    const owner = ownerKey(parsed.data, workspace, phoneId);
    const item = this.transfers.get(key);
    if (item && (item.owner !== owner || item.result)) return false;
    if (item) {
      clearTimeout(item.timer);
      this.transfers.delete(key);
    }

    // The cancellation may overtake the first chunk while the bridge checks
    // grants. Retain only a bounded, owner-specific marker, never the payload.
    if (!this.cancelled.has(owner)) {
      if (this.cancelled.size >= MAX_RECEIPTS) {
        const [oldest, timer] = this.cancelled.entries().next().value!;
        clearTimeout(timer);
        this.cancelled.delete(oldest);
      }
      const timer = setTimeout(() => this.cancelled.delete(owner), EXPIRY_MS);
      this.cancelled.set(owner, timer.unref());
    }
    return !!item;
  }

  private expire(id: string, item: Transfer) {
    clearTimeout(item.timer);
    item.timer = setTimeout(() => this.transfers.delete(id), EXPIRY_MS);
    item.timer.unref();
  }

  private reserve(size: number) {
    const entries = Array.from(this.transfers.entries());
    const pending = entries.filter(([, item]) => item.buffer);
    if (
      pending.length >= MAX_PENDING ||
      pending.reduce((used, [, item]) => used + item.buffer!.length, size) >
        MAX_BUFFERED_BYTES
    )
      fail("WORKSPACE_BUSY");
    if (entries.length - pending.length >= MAX_RECEIPTS) {
      const [id, oldest] = entries.find(([, item]) => !item.buffer)!;
      clearTimeout(oldest.timer);
      this.transfers.delete(id);
    }
  }

  async upload(
    input: UploadChunk,
    workspace: string,
    phoneId: string,
    allowed: Grant,
  ): Promise<UploadResult> {
    authorize(allowed);
    const parsed = uploadChunkSchema.safeParse(input);
    if (!parsed.success || !phoneId || !isAbsolute(workspace))
      fail("INVALID_REQUEST");
    const p = parsed.data;
    const key = p.uploadId.toLowerCase();
    const owner = ownerKey(p, workspace, phoneId);
    if (this.cancelled.has(owner)) fail("CONFLICT");
    let item = this.transfers.get(key);
    if (!item) {
      if (p.offset !== 0) fail("CONFLICT");
      this.reserve(p.size);
      try {
        item = {
          owner,
          name: p.name,
          size: p.size,
          target: location(workspace, p.uploadId, p.name),
          buffer: Buffer.allocUnsafe(p.size),
          received: 0,
          hashes: [],
        };
      } catch (error) {
        return translate(error);
      }
      this.transfers.set(key, item);
    }
    if (
      item.owner !== owner ||
      item.name !== p.name ||
      item.size !== p.size ||
      p.offset > item.received
    )
      fail("CONFLICT");
    const bytes = Buffer.from(p.data, "base64");
    const digest = sha256(bytes);
    if (p.offset < item.received) {
      if (item.hashes[p.offset / UPLOAD_CHUNK_BYTES] !== digest)
        fail("CONFLICT");
      if (item.result) return item.result;
    } else {
      bytes.copy(item.buffer!, p.offset);
      item.hashes.push(digest);
      item.received += bytes.length;
    }
    if (item.received < p.size) {
      this.expire(key, item);
      return { received: item.received };
    }
    // Install the promise before yielding so duplicate final frames share one write.
    clearTimeout(item.timer);
    item.result = publish(item.target, p, item.buffer!, allowed);
    try {
      const result = await item.result;
      item.buffer = undefined;
      this.expire(key, item);
      return result;
    } catch (error) {
      this.transfers.delete(key);
      throw error;
    }
  }
}

const writers = new WeakMap<object, PhoneUploads>();
export function phoneUploads(host: object) {
  let writer = writers.get(host);
  if (!writer) {
    writer = new PhoneUploads();
    writers.set(host, writer);
  }
  return writer;
}

/** Reopen even path-only documents at dispatch time. Queued work can outlive
 * an upload receipt and must not silently consume a changed workspace file. */
export async function resolveMobileAttachments(
  workspace: string,
  items: UploadedAttachment[],
  allowed: Grant,
): Promise<ChatAttachment[]> {
  const parsed = uploadListSchema.safeParse(items);
  if (!parsed.success) fail("INVALID_REQUEST");
  if (!parsed.data.length) return [];
  authorize(allowed);
  const images: ChatAttachment[] = [];
  const checks: Array<() => void> = [];
  try {
    for (const item of parsed.data) {
      authorize(allowed);
      const target = location(workspace, item.id, item.name);
      target.prepare(false);
      const stat = () => {
        target.check();
        const value = lstatSync(target.file);
        if (
          !value.isFile() ||
          value.nlink !== 1 ||
          pathKey(realpathSync.native(target.file)) !== pathKey(target.file)
        )
          fail("FORBIDDEN");
        if (value.size !== item.size) fail("CONFLICT");
        return sourceSignature(value);
      };
      const version = stat();
      const bytes = Buffer.allocUnsafe(item.size);
      const handle = await open(
        target.file,
        constants.O_RDONLY |
          (constants.O_NOFOLLOW ?? 0) |
          (constants.O_NONBLOCK ?? 0),
      );
      try {
        if (sourceSignature(await handle.stat()) !== version) fail("CONFLICT");
        authorize(allowed);
        let offset = 0;
        while (offset < bytes.length) {
          const read = await handle.read(
            bytes,
            offset,
            bytes.length - offset,
            offset,
          );
          if (!read.bytesRead) fail("CONFLICT");
          offset += read.bytesRead;
        }
        if (sourceSignature(await handle.stat()) !== version) fail("CONFLICT");
      } finally {
        await handle.close();
      }
      authorize(allowed);
      const mimeType = imageMime(item.name, bytes);
      if (sha256(bytes) !== item.sha256 || mimeType !== item.mimeType)
        fail("CONFLICT");
      checks.push(() => {
        if (stat() !== version) fail("CONFLICT");
      });
      if (mimeType) {
        images.push({
          id: item.id,
          type: "image",
          name: item.name,
          size: item.size,
          mimeType,
          path: target.file,
        });
      }
    }
    for (const check of checks) check();
    authorize(allowed);
    return images;
  } catch (error) {
    return translate(error);
  }
}
