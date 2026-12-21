import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_UPLOAD_BYTES,
  UPLOAD_CHUNK_BYTES,
  uploadCancelSchema,
  uploadChunkSchema,
  uploadListSchema,
  type UploadChunk,
} from "../src/shared/remoteUpload";
import {
  phoneUploads,
  resolveMobileAttachments,
} from "../src/main/remote/PhoneUploads";

const permit = () => true;
const block = 192 * 1024;
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/ZAAAAABJRU5ErkJggg==",
  "base64",
);
const hash = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");
function chunk(
  bytes = Buffer.from("abc"),
  name = "研究记录.txt",
  uploadId = randomUUID(),
  offset = 0,
): UploadChunk {
  return {
    sessionId: "session-1",
    workspaceId: "workspace-1",
    uploadId,
    name,
    size: bytes.length,
    offset,
    data: bytes.subarray(offset, offset + block).toString("base64"),
  };
}
function cancellation({ workspaceId, sessionId, uploadId }: UploadChunk) {
  return { workspaceId, sessionId, uploadId };
}
let base: string, workspace: string, folder: string;
let host: object;
const send = (input: UploadChunk, allowed = permit) =>
  phoneUploads(host).upload(input, workspace, "phone", allowed);
beforeEach(async () => {
  host = {};
  const root = resolve("tests/.tmp");
  await mkdir(root, { recursive: true });
  base = await mkdtemp(join(root, "phone-upload-"));
  workspace = join(base, "workspace");
  folder = join(workspace, "Mobile uploads");
  await mkdir(workspace);
});
afterEach(async () => {
  vi.useRealTimers();
  if (base.startsWith(resolve("tests/.tmp/phone-upload-")))
    await rm(base, { recursive: true, force: true });
});

describe("mobile upload admission and delivery", () => {
  it("accepts only safe file names, bounded canonical Base64 and exact chunk boundaries", async () => {
    expect(UPLOAD_CHUNK_BYTES).toBe(block);
    expect(MAX_UPLOAD_BYTES).toBe(20 * 1024 * 1024);
    const input = chunk();
    for (const name of [
      "报告.PDF",
      "表 格.xlsx",
      "essay.docx",
      "图像.HEIC",
      "代码.py",
      "README.md",
    ]) {
      expect(
        uploadChunkSchema.safeParse({ ...input, name }).success,
        name,
      ).toBe(true);
    }
    for (const name of [
      "../a.txt",
      "C:\\a.txt",
      "a/b.txt",
      ".env.txt",
      "a:b.md",
      "aux.txt",
      "LPT1 .txt",
      "a.txt ",
      "a\n.png",
      "隐".repeat(60) + ".md",
      "x.exe",
      "x.txt\u202egnp.png",
    ]) {
      expect(
        uploadChunkSchema.safeParse({ ...input, name }).success,
        name,
      ).toBe(false);
    }
    for (const change of [
      { path: workspace },
      { uploadId: ".." },
      { workspaceId: "a/b" },
      { sessionId: "" },
      { size: 0 },
      { size: MAX_UPLOAD_BYTES + 1 },
      { size: 4 },
      { offset: 1 },
      { data: "YQ==" },
      { data: "?@!!" },
      { data: "YR==", size: 1 },
      { data: "YQ==\n", size: 1 },
      { size: block + 1, data: Buffer.alloc(block + 1).toString("base64") },
    ])
      expect(uploadChunkSchema.safeParse({ ...input, ...change }).success).toBe(
        false,
      );
    await expect(send({ ...input, data: "YWJ?" })).rejects.toMatchObject({
      code: "INVALID_REQUEST",
    });
    expect(await readdir(workspace)).toEqual([]);
  });

  it("never publishes partial files, resumes duplicate chunks and atomically acknowledges a single completion", async () => {
    const bytes = Buffer.alloc(block + 7, 42);
    const id = randomUUID();
    const name = "研究报告.pdf";
    const first = chunk(bytes, name, id);
    const last = chunk(bytes, name, id, block);
    await expect(send(last)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await send(first)).toEqual({ received: block });
    expect(await send(first)).toEqual({ received: block });
    expect(await readdir(workspace)).toEqual([]);
    const [result, replay] = await Promise.all([send(last), send(last)]);
    const relativePath = "Mobile uploads/" + id + "/" + name;
    expect(result).toEqual({
      received: bytes.length,
      attachment: {
        id,
        name,
        size: bytes.length,
        sha256: hash(bytes),
        relativePath,
      },
    });
    expect(replay).toEqual(result);
    expect(await send(first)).toEqual(result);
    expect(await send(last)).toEqual(result);
    expect(await readdir(join(folder, id))).toEqual([name]);
    expect(hash(await readFile(join(workspace, relativePath)))).toBe(
      hash(bytes),
    );
    await expect(
      send({ ...last, data: Buffer.alloc(7).toString("base64") }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(
      await resolveMobileAttachments(workspace, [result.attachment!], permit),
    ).toEqual([]);
  });

  it("binds transfers to phone, workspace, session, name and content", async () => {
    const bytes = Buffer.alloc(block + 1);
    const id = randomUUID();
    const first = chunk(bytes, "a.txt", id),
      last = chunk(bytes, "a.txt", id, block);
    await send(first);
    for (const altered of [
      { ...first, data: Buffer.alloc(block, 99).toString("base64") },
      { ...last, name: "b.txt" },
      { ...last, sessionId: "other" },
      { ...last, workspaceId: "other" },
    ])
      await expect(send(altered)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      phoneUploads(host).upload(last, workspace, "other", permit),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      phoneUploads(host).upload(last, base, "phone", permit),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(send(last, () => false)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(await readdir(workspace)).toEqual([]);
  });

  it("expires abandoned buffers and bounds simultaneous incomplete transfers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const bytes = Buffer.alloc(block + 1);
    const id = randomUUID();
    const first = chunk(bytes, "a.txt", id);
    await send(first);
    for (let n = 1; n < 8; n++) await send(chunk(bytes));
    await expect(send(chunk(bytes))).rejects.toMatchObject({
      code: "WORKSPACE_BUSY",
    });
    vi.advanceTimersByTime(5 * 60_000 + 1);
    await expect(send(chunk(bytes, "a.txt", id, block))).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(await send(first)).toEqual({ received: block });
    expect(await readdir(workspace)).toEqual([]);
  });

  it("rejects more than 40 MiB of buffered uploads even with fewer than eight peers", async () => {
    const first = { ...chunk(Buffer.alloc(block)), size: MAX_UPLOAD_BYTES };
    await send(first);
    await send({ ...first, uploadId: randomUUID() });
    await expect(send(chunk())).rejects.toMatchObject({
      code: "WORKSPACE_BUSY",
    });
    expect(await readdir(workspace)).toEqual([]);
  });

  it("only lets the owner cancel and immediately releases capacity for a different phone", async () => {
    const first = { ...chunk(Buffer.alloc(block)), size: MAX_UPLOAD_BYTES };
    const second = { ...first, uploadId: randomUUID() };
    await send(first);
    await send(second);
    const writer = phoneUploads(host);
    const request = cancellation(first);
    const other = () => writer.upload(chunk(), workspace, "other", permit);
    await expect(other()).rejects.toMatchObject({ code: "WORKSPACE_BUSY" });
    expect(writer.cancel(request, workspace, "other")).toBe(false);
    expect(writer.cancel(request, base, "phone")).toBe(false);
    expect(
      writer.cancel({ ...request, workspaceId: "other" }, workspace, "phone"),
    ).toBe(false);
    expect(
      writer.cancel({ ...request, sessionId: "other" }, workspace, "phone"),
    ).toBe(false);
    await expect(other()).rejects.toMatchObject({ code: "WORKSPACE_BUSY" });
    expect(writer.cancel(request, workspace, "phone")).toBe(true);
    expect(writer.cancel(request, workspace, "phone")).toBe(false);
    expect(writer.cancel(cancellation(second), workspace, "phone")).toBe(true);
    await expect(send(first)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(other()).resolves.toMatchObject({ received: 3 });
    expect(uploadCancelSchema.safeParse(request).success).toBe(true);
    expect(
      uploadCancelSchema.safeParse({ ...request, path: workspace }).success,
    ).toBe(false);
    expect(
      uploadCancelSchema.safeParse({ ...request, uploadId: "bad" }).success,
    ).toBe(false);
  });

  it("blocks reordered first chunks only for the cancelling owner and expires the marker", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const writer = phoneUploads(host);
    const first = chunk(Buffer.alloc(block + 1));
    expect(writer.cancel(cancellation(first), workspace, "phone")).toBe(false);
    await expect(send(first)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await writer.upload(first, workspace, "other", permit)).toEqual({
      received: block,
    });
    vi.advanceTimersByTime(5 * 60_000 + 1);
    expect(await send(first)).toEqual({ received: block });
    expect(await readdir(workspace)).toEqual([]);
  });

  it("does not cancel publishing files or erase finished receipts", async () => {
    const input = chunk();
    const cancel = () =>
      phoneUploads(host).cancel(cancellation(input), workspace, "phone");
    const writing = send(input);
    expect(cancel()).toBe(false);
    const result = await writing;
    expect(cancel()).toBe(false);
    expect(await send(input)).toEqual(result);
    expect(
      await readFile(join(workspace, result.attachment!.relativePath), "utf8"),
    ).toBe("abc");
  });

  it("refuses pre-existing targets, switched roots, junctions and protected directories", async () => {
    const input = chunk();
    const dir = join(folder, input.uploadId);
    await mkdir(dir, { recursive: true });
    const file = join(dir, input.name);
    await writeFile(file, "original");
    await expect(send(input)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await readFile(file, "utf8")).toBe("original");
    const bytes = Buffer.alloc(block + 1),
      id = randomUUID();
    await send(chunk(bytes, "a.txt", id));
    await rename(folder, join(workspace, "previous"));
    await mkdir(folder);
    await expect(send(chunk(bytes, "a.txt", id, block))).rejects.toMatchObject({
      code: "CONFLICT",
    });
    const other = join(base, "other");
    await mkdir(other);
    await rename(folder, join(workspace, "replaced"));
    await symlink(
      other,
      folder,
      process.platform === "win32" ? "junction" : "dir",
    );
    await expect(send(chunk())).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await readdir(other)).toEqual([]);
    const protectedPath = join(base, ".ssh");
    await mkdir(protectedPath);
    await expect(
      phoneUploads(host).upload(chunk(), protectedPath, "phone", permit),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("rechecks live access before publication and cleans up its staging file", async () => {
    const input = chunk();
    const dir = join(folder, input.uploadId);
    const allowed = () =>
      !existsSync(dir) ||
      !readdirSync(dir).some((name) => name.endsWith(".tmp"));
    await expect(send(input, allowed)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(existsSync(dir)).toBe(false);
    await expect(send(chunk(), () => false)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("only resolves verified workspace images, never raw data or caller-supplied paths", async () => {
    const image = (await send(chunk(png, "Pixel.PNG"))).attachment!;
    const fake = (await send(chunk(Buffer.from("not a photo"), "fake.png")))
      .attachment!;
    expect(fake.mimeType).toBeUndefined();
    expect(image.mimeType).toBe("image/png");
    const path = join(workspace, image.relativePath);
    expect(
      await resolveMobileAttachments(workspace, [fake, image], permit),
    ).toEqual([
      {
        id: image.id,
        name: image.name,
        size: png.length,
        type: "image",
        mimeType: "image/png",
        path,
      },
    ]);
    for (const list of [
      [image, image],
      [{ ...image, path }],
      [{ ...image, dataUrl: "data:image/png;base64,abcd" }],
      [{ ...image, relativePath: path }],
      [{ ...image, relativePath: "../Pixel.PNG" }],
      [{ ...image, id: randomUUID() }],
      Array.from({ length: 6 }, () => {
        const id = randomUUID();
        return {
          ...image,
          id,
          relativePath: "Mobile uploads/" + id + "/" + image.name,
        };
      }),
    ]) {
      expect(uploadListSchema.safeParse(list).success).toBe(false);
    }
    await expect(
      resolveMobileAttachments(workspace, [image], () => false),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      resolveMobileAttachments(
        workspace,
        [{ ...fake, mimeType: "image/png" }],
        permit,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await link(path, join(base, "copy"));
    await expect(
      resolveMobileAttachments(workspace, [image], permit),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await unlink(join(base, "copy"));
    await writeFile(path, Buffer.alloc(image.size));
    await expect(
      resolveMobileAttachments(workspace, [image], permit),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await unlink(path);
    await expect(
      resolveMobileAttachments(workspace, [image], permit),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("blocks a directory replaced with a junction before dispatch, even with matching bytes", async () => {
    const receipt = (await send(chunk())).attachment!;
    const parent = join(folder, receipt.id);
    const outside = join(base, "outside");
    await rename(parent, outside);
    await symlink(
      outside,
      parent,
      process.platform === "win32" ? "junction" : "dir",
    );
    await expect(
      resolveMobileAttachments(workspace, [receipt], permit),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      resolveMobileAttachments(
        workspace,
        [{ ...receipt, relativePath: outside }],
        permit,
      ),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  });

  it("keeps images above 5 MiB on disk and accepts the exact limit", async () => {
    const bytes = Buffer.concat([
      png,
      Buffer.alloc(5 * 1024 * 1024 + 1 - png.length),
    ]);
    for (const size of [bytes.length - 1, bytes.length]) {
      const id = randomUUID();
      const data = bytes.subarray(0, size);
      let result;
      for (let offset = 0; offset < size; offset += block)
        result = await send(chunk(data, "large.png", id, offset));
      const receipt = result!.attachment!;
      const inline = size === 5 * 1024 * 1024;
      expect(receipt.mimeType).toBe(inline ? "image/png" : undefined);
      expect(
        await resolveMobileAttachments(workspace, [receipt], permit),
      ).toHaveLength(inline ? 1 : 0);
    }
  });
});
