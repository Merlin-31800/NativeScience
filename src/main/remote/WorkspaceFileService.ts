import { constants, type Stats } from "node:fs";
import { access, lstat, open, opendir, realpath } from "node:fs/promises";
import { dirname, join, normalize, extname, isAbsolute } from "node:path";
import { createHash } from "node:crypto";
import { PNG } from "image-size/types/png";
import { JPG } from "image-size/types/jpg";
import { GIF } from "image-size/types/gif";
import { WEBP } from "image-size/types/webp";
import { SandboxGuard } from "../agent/sandbox/SandboxGuard";
import { pathKey, serializeWorkspaceOps } from "../workspaces/routing";
import {
  publishSourceFile,
  sourceVersion,
  sourceSignature as version,
} from "./publishSourceFile";
import {
  FILE_IMAGE_LIMIT,
  FILE_LIST_PAGE,
  FILE_LIST_SCAN_LIMIT,
  FILE_TEXT_LIMIT,
  remoteFileListSchema,
  remoteFileReadSchema,
  remoteFileWriteSchema,
  remoteFilePathSchema,
  type RemoteDirectory,
  type RemoteFile,
  type RemoteFileEntry,
} from "../../shared/remoteFiles";

const fail = (code: string, message: string): never => {
  throw Object.assign(new Error(message), { code });
};
const canonical = (path: string) =>
  process.platform === "win32"
    ? normalize(path).toLowerCase()
    : normalize(path);
const writeInOrder = serializeWorkspaceOps();
const hasControls = (value: string) =>
  /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value);
const mixedEndings = (value: string) =>
  /\r(?!\n)/.test(value) ||
  (value.includes("\r\n") && /(^|[^\r])\n/.test(value));
const images = [
  [PNG, "image/png"],
  [JPG, "image/jpeg"],
  [GIF, "image/gif"],
  [WEBP, "image/webp"],
] as const;
function imageFormat(data: Buffer) {
  return images.find(([parser]) => {
    try {
      return parser.validate(data);
    } catch {
      return false;
    }
  });
}
const identity = (value: Stats) => [value.dev, value.ino].join(":");
const kind = (stat: {
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
  isFile(): boolean;
}): RemoteFileEntry["kind"] =>
  stat.isSymbolicLink()
    ? "symlink"
    : stat.isDirectory()
      ? "directory"
      : stat.isFile()
        ? "file"
        : "other";
const language = (path: string) =>
  ({
    ".ts": "TypeScript",
    ".tsx": "TSX",
    ".js": "JavaScript",
    ".jsx": "JSX",
    ".json": "JSON",
    ".md": "Markdown",
    ".mdx": "MDX",
    ".py": "Python",
    ".rs": "Rust",
    ".go": "Go",
    ".css": "CSS",
    ".html": "HTML",
    ".svg": "SVG",
    ".yml": "YAML",
    ".yaml": "YAML",
    ".sh": "Shell",
    ".ps1": "PowerShell",
    ".sql": "SQL",
    ".toml": "TOML",
  })[extname(path).toLowerCase()] ?? "文本";

/** Browsing stays read-only. Edits require a separate live grant from Main. */
export class WorkspaceFileService {
  /** Reuses the file browser's boundary for Git, including deleted paths. */
  async inspectOptional(
    workspace: string,
    relative: string,
  ): Promise<{ signature: string; bytes?: number; regular?: boolean }> {
    remoteFilePathSchema.parse(relative);
    try {
      const target = await this.target(workspace, relative);
      return {
        signature: version(target.stat),
        bytes: target.stat.size,
        regular: target.stat.isFile(),
      };
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes((error as any).code) || !relative)
        throw error;
      const parent = relative.split("/").slice(0, -1).join("/");
      const ancestor = await this.inspectOptional(workspace, parent);
      return { signature: `missing:${ancestor.signature}` };
    }
  }
  private async target(workspace: string, relative: string) {
    remoteFilePathSchema.parse(relative);
    const root = await realpath(workspace);
    const sandbox = new SandboxGuard({
      workspaceRoot: root,
      allowTempDirs: false,
    });
    const paths = [root];
    for (const part of relative.split("/").filter(Boolean))
      paths.push(join(paths.at(-1)!, part));
    const chain: Stats[] = [];
    for (const path of paths) {
      if (
        !sandbox.validateFileTarget(path).passed ||
        !sandbox.validateFileTarget(join(path, "__preview__")).passed
      )
        fail("FORBIDDEN", "该路径受保护，请在电脑端查看");
      const stat = await lstat(path);
      if (stat.isSymbolicLink()) fail("FORBIDDEN", "不跟随符号链接或目录联接");
      chain.push(stat);
    }
    const path = paths.at(-1)!;
    if (canonical(await realpath(path)) !== canonical(path))
      fail("FORBIDDEN", "路径已改变或超出工作区");
    return { root, path, stat: chain.at(-1)!, chain };
  }
  private async unchanged(
    workspace: string,
    path: string,
    before: Awaited<ReturnType<WorkspaceFileService["target"]>>,
  ) {
    const after = await this.target(workspace, path);
    if (
      canonical(after.root) !== canonical(before.root) ||
      after.chain.length !== before.chain.length ||
      after.chain.some(
        (stat, index) => version(stat) !== version(before.chain[index]),
      )
    )
      fail("CONFLICT", "文件或目录已变化，请刷新后重试");
    return after;
  }
  async list(raw: unknown): Promise<RemoteDirectory> {
    const p = remoteFileListSchema.parse(raw);
    try {
      const target = await this.target(p.workspace, p.path);
      if (!target.stat.isDirectory()) fail("NOT_DIRECTORY", "该路径不是目录");
      const entries: Array<{ name: string; kind: RemoteFileEntry["kind"] }> =
        [];
      let limited = false;
      const directory = await opendir(target.path);
      let scanned = 0;
      for await (const item of directory) {
        if (++scanned > FILE_LIST_SCAN_LIMIT) {
          limited = true;
          break;
        }
        if (
          (!p.showHidden && item.name.startsWith(".")) ||
          !remoteFilePathSchema.safeParse(item.name).success
        )
          continue;
        entries.push({ name: item.name, kind: kind(item) });
      }
      entries.sort(
        (a, b) =>
          Number(b.kind === "directory") - Number(a.kind === "directory") ||
          a.name.localeCompare(b.name, "en", {
            numeric: true,
            sensitivity: "variant",
          }) ||
          (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
      );
      const digest = createHash("sha256")
        .update(
          JSON.stringify([
            target.root,
            p.path,
            p.showHidden,
            version(target.stat),
            entries,
          ]),
        )
        .digest("hex");
      const offset = p.cursor ? Number(p.cursor.split(".")[1]) : 0;
      if (
        p.cursor &&
        (p.cursor.split(".")[0] !== digest || offset > entries.length)
      )
        fail("CONFLICT", "目录已变化，请刷新目录后继续");
      const page: RemoteFileEntry[] = [];
      for (const entry of entries.slice(offset, offset + FILE_LIST_PAGE)) {
        const path = p.path ? `${p.path}/${entry.name}` : entry.name;
        const stat = await lstat(join(target.path, entry.name));
        const sandbox = new SandboxGuard({
          workspaceRoot: target.root,
          allowTempDirs: false,
        });
        const protectedPath =
          !sandbox.validateFileTarget(join(target.path, entry.name)).passed ||
          !sandbox.validateFileTarget(
            join(target.path, entry.name, "__preview__"),
          ).passed;
        page.push({
          name: entry.name,
          path,
          kind: kind(stat),
          bytes: stat.isFile() ? stat.size : undefined,
          updatedAt: stat.mtimeMs,
          ...(protectedPath ? { protected: true } : {}),
        });
      }
      await this.unchanged(p.workspace, p.path, target);
      return {
        path: p.path,
        entries: page,
        limited,
        ...(offset + FILE_LIST_PAGE < entries.length
          ? { nextCursor: `${digest}.${offset + FILE_LIST_PAGE}` }
          : {}),
      };
    } catch (error) {
      return this.translate(error);
    }
  }
  async read(raw: unknown): Promise<RemoteFile> {
    const p = remoteFileReadSchema.parse(raw);
    try {
      const target = await this.target(p.workspace, p.path);
      if (!target.stat.isFile())
        fail("UNSUPPORTED_FILE", "该项不是普通文件，无法预览");
      const meta = {
        path: p.path,
        bytes: target.stat.size,
        updatedAt: target.stat.mtimeMs,
      };
      if (target.stat.size > FILE_IMAGE_LIMIT) {
        await this.unchanged(p.workspace, p.path, target);
        return {
          ...meta,
          kind: "unsupported",
          reason:
            "文件过大：文本预览上限 256 KiB，图片上限 512 KiB，请在电脑端查看。",
        };
      }
      const handle = await open(
        target.path,
        constants.O_RDONLY |
          (constants.O_NOFOLLOW ?? 0) |
          (constants.O_NONBLOCK ?? 0),
      );
      let data: Buffer;
      try {
        const before = await handle.stat();
        if (!before.isFile() || version(before) !== version(target.stat))
          fail("CONFLICT", "文件已变化，请重新打开");
        const buffer = Buffer.alloc(FILE_IMAGE_LIMIT + 1);
        let total = 0;
        while (total < buffer.length) {
          const { bytesRead } = await handle.read(
            buffer,
            total,
            buffer.length - total,
            total,
          );
          if (!bytesRead) break;
          total += bytesRead;
        }
        const after = await handle.stat();
        const current = await this.unchanged(p.workspace, p.path, target);
        if (
          version(before) !== version(after) ||
          identity(current.stat) !== identity(after) ||
          total !== before.size
        )
          fail("CONFLICT", "读取期间文件已变化，请重试");
        data = buffer.subarray(0, total);
      } finally {
        await handle.close();
      }
      const image = imageFormat(data);
      if (image) {
        const [parser, mime] = image;
        try {
          const { width, height } = parser.calculate(data);
          if (
            !Number.isSafeInteger(width) ||
            !Number.isSafeInteger(height) ||
            width <= 0 ||
            height <= 0 ||
            width > 8192 ||
            height > 8192 ||
            width * height > 16777216
          )
            return {
              ...meta,
              kind: "unsupported",
              reason: "图片尺寸超过手机预览范围，请在电脑端查看。",
            };
          return {
            ...meta,
            kind: "image",
            mime,
            data: data.toString("base64"),
            width,
            height,
          };
        } catch {
          return {
            ...meta,
            kind: "unsupported",
            reason: "图片格式损坏或暂不支持。",
          };
        }
      }
      if (data.length > FILE_TEXT_LIMIT)
        return {
          ...meta,
          kind: "unsupported",
          reason: "文本超过 256 KiB，请在电脑端查看。",
        };
      let content: string;
      try {
        content = new TextDecoder("utf-8", { fatal: true }).decode(data);
      } catch {
        return {
          ...meta,
          kind: "unsupported",
          reason: "此文件为二进制或非 UTF-8 编码，请在电脑端查看。",
        };
      }
      if (hasControls(content))
        return {
          ...meta,
          kind: "unsupported",
          reason: "此文件为二进制，暂不支持预览。",
        };
      let editable =
        target.stat.nlink === 1 &&
        !!(target.stat.mode & 0o222) &&
        isAbsolute(p.workspace) &&
        pathKey(p.workspace) === pathKey(target.root) &&
        !/(^|\/)\.git(\/|$)/i.test(p.path) &&
        !mixedEndings(content);
      if (editable) {
        try {
          await access(target.path, constants.W_OK);
          await access(dirname(target.path), constants.W_OK);
        } catch {
          editable = false;
        }
        await this.unchanged(p.workspace, p.path, target);
      }
      return {
        ...meta,
        kind: "text",
        content,
        ...(editable
          ? { version: sourceVersion(target.path, target.stat, data) }
          : {}),
        language: language(p.path),
        markdown: /\.(md|markdown)$/i.test(p.path),
      };
    } catch (error) {
      return this.translate(error);
    }
  }
  async write(raw: unknown, stillAllowed: () => boolean): Promise<RemoteFile> {
    const parsed = remoteFileWriteSchema.safeParse(raw);
    if (!parsed.success) {
      if (
        parsed.error.issues.some(
          (issue) => issue.code === "too_big" && issue.path[0] === "content",
        )
      )
        fail("TOO_LARGE", "编辑后的文件超过 256 KiB");
      return fail("INVALID_REQUEST", "文件路径、版本或内容无效");
    }
    const p = parsed.data;
    const query = { workspace: p.workspace, path: p.path };
    const authorize = () => {
      if (!stillAllowed()) fail("FORBIDDEN", "电脑已撤销文件编辑权限");
    };
    const original = async () => {
      authorize();
      const current = await this.read(query);
      if (current.kind !== "text")
        return fail("CONFLICT", "文件格式已变化，请重新打开");
      if (!current.version) fail("FORBIDDEN", "此文件仅支持只读预览");
      if (current.version !== p.version)
        fail("CONFLICT", "文件已变化，请重新打开");
      return current;
    };
    return writeInOrder(async () => {
      try {
        const current = await original();
        // The preview decoder elides a leading UTF-8 BOM. Restore it on disk
        // without requiring the phone's textarea to preserve invisible bytes.
        const bom = current.bytes !== Buffer.byteLength(current.content);
        const lf = p.content.replace(/\r\n/g, "\n");
        const content = current.content.includes("\r\n")
          ? lf.replace(/\n/g, "\r\n")
          : lf;
        const bytes = Buffer.from((bom ? "\uFEFF" : "") + content);
        if (bytes.length > FILE_TEXT_LIMIT)
          fail("TOO_LARGE", "编辑后的文件超过 256 KiB");
        if (
          hasControls(content) ||
          lf.includes("\r") ||
          imageFormat(bytes) ||
          new TextDecoder().decode(bytes) !== content
        )
          fail("UNSUPPORTED_FILE", "仅支持有效的 UTF-8 文本");
        authorize();
        if (content === current.content) return current;
        const target = await this.target(p.workspace, p.path);
        await publishSourceFile(
          target.path,
          target.stat,
          bytes,
          authorize,
          original,
        );
        const saved = await this.read(query);
        authorize();
        if (saved.kind !== "text" || saved.content !== content)
          fail("CONFLICT", "保存后文件已被其他应用修改，请重新打开");
        return saved;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR" || code === "NOT_FOUND")
          fail("CONFLICT", "原文件已移动或删除，请重新打开");
        if (code === "EACCES" || code === "EROFS" || code === "EPERM")
          fail("FORBIDDEN", "电脑无法写入此文件");
        return this.translate(error);
      }
    });
  }
  private translate(error: unknown): never {
    const e = error as { code?: string };
    if (e.code === "ENOENT" || e.code === "ENOTDIR")
      fail("NOT_FOUND", "文件或目录已不存在");
    if (e.code === "EACCES" || e.code === "EPERM")
      fail("FORBIDDEN", "没有读取此路径的权限");
    if (e.code === "ELOOP") fail("FORBIDDEN", "不跟随符号链接");
    throw error;
  }
}
