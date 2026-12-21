import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { join, relative, isAbsolute, sep } from "node:path";
import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { registerChildProcess } from "../agent/runtime/ProcessSupervisor";
import { WorkspaceFileService } from "./WorkspaceFileService";
import {
  remoteFilePathSchema,
  FILE_TEXT_LIMIT,
} from "../../shared/remoteFiles";
import {
  GIT_CHANGE_LIMIT,
  GIT_DIFF_LIMIT,
  GIT_DIFF_LINES,
  gitStatusSchema,
  gitDiffSchema,
  diffLines,
  type GitStatus,
  type GitChange,
  type GitDiff,
} from "../../shared/remoteGit";

const fail = (code: string, message: string): never => {
  throw Object.assign(new Error(message), { code });
};
const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const decode = (data: Buffer) =>
  new TextDecoder("utf-8", { fatal: true }).decode(data);
type DesktopMode = "uncommitted" | "base" | "all";
type DesktopStatus = GitStatus & { baseBranch?: string; mergeBase?: string };
interface Comparison {
  mode: "base" | "all";
  baseBranch: string;
  ref: string;
  tip: string;
  mergeBase: string;
  head: string;
}
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const revisions = (cmp: Comparison) =>
  cmp.mode === "base" ? [cmp.mergeBase, cmp.head] : [cmp.mergeBase];
const baseArgs = [
  "--no-optional-locks",
  "--no-replace-objects",
  "--literal-pathspecs",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
  "-c",
  "core.quotePath=false",
  "-c",
  "core.pager=cat",
  "-c",
  "diff.external=",
  "-c",
  "diff.suppressBlankEmpty=false",
];

/** Read commands only; never accepts Git arguments, refs or absolute targets from the phone. */
export class WorkspaceGitService {
  private files = new WorkspaceFileService();
  private active = 0;
  private deadlines = new AsyncLocalStorage<number>();
  private async bounded<T>(operation: () => Promise<T>): Promise<T> {
    if (this.active >= 4)
      return fail("GIT_BUSY", "Git 查询繁忙，请稍后刷新重试");
    this.active++;
    try {
      return await this.deadlines.run(Date.now() + 20000, operation);
    } finally {
      this.active--;
    }
  }
  private async run(
    cwd: string,
    args: string[],
    overrides: string[] = [],
    maxBuffer = 1024 * 1024,
  ) {
    const remaining =
      (this.deadlines.getStore() ?? Date.now() + 7000) - Date.now();
    if (remaining <= 0) return fail("GIT_LIMIT", "Git 查询超时，请在电脑查看");
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !key.toUpperCase().startsWith("GIT_"),
      ),
    );
    Object.assign(env, {
      GIT_OPTIONAL_LOCKS: "0",
      GIT_LITERAL_PATHSPECS: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_NO_LAZY_FETCH: "1",
      GIT_PAGER: "cat",
      LC_ALL: "C",
    });
    return new Promise<{ code: number; out: Buffer; err: string }>(
      (resolve, reject) => {
        const child = execFile(
          "git",
          [...baseArgs, ...overrides, ...args],
          {
            cwd,
            env,
            windowsHide: true,
            encoding: "buffer",
            timeout: Math.min(7000, remaining),
            maxBuffer,
          },
          (error, out, err) => {
            const e = error as NodeJS.ErrnoException & { killed?: boolean };
            if (e?.code === "ENOENT")
              return reject(
                Object.assign(
                  new Error("电脑未安装 Git，或 Git 不在 PATH 中"),
                  { code: "GIT_UNAVAILABLE" },
                ),
              );
            if (e?.killed || e?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
              return reject(
                Object.assign(
                  new Error("Git 查询超时或结果过大，请缩小工作区或在电脑查看"),
                  { code: "GIT_LIMIT" },
                ),
              );
            resolve({
              code: error ? Number(e.code) || 1 : 0,
              out,
              err: err.toString("utf8"),
            });
          },
        );
        registerChildProcess(child, {
          kind: "task",
          taskId: "mobile-git-read",
        });
      },
    );
  }
  private async context(workspace: string) {
    const cwd = await realpath(workspace);
    const rootResult = await this.run(cwd, ["rev-parse", "--show-toplevel"]);
    if (rootResult.code)
      fail(
        /not a git repository/i.test(rootResult.err)
          ? "NOT_REPOSITORY"
          : "GIT_ERROR",
        "当前工作区无法读取 Git 仓库，请在电脑检查目录与权限",
      );
    const root = await realpath(decode(rootResult.out).trim());
    const prefix = relative(root, cwd).split(sep).join("/");
    if (prefix.startsWith("../") || prefix === ".." || isAbsolute(prefix))
      fail("FORBIDDEN", "工作区不在此仓库中");
    const filters = await this.run(cwd, [
      "config",
      "--null",
      "--name-only",
      "--get-regexp",
      String.raw`^filter\..*\.(clean|process|required)$`,
    ]);
    if (filters.code > 1) fail("GIT_ERROR", "无法安全读取 Git 配置");
    const overrides: string[] = [];
    for (const key of decode(filters.out).split("\0").filter(Boolean)) {
      if (
        !/^filter\..+\.(clean|process|required)$/.test(key) ||
        /[\x00-\x1f]/.test(key)
      )
        fail("GIT_ERROR", "Git 过滤器配置不支持只读预览");
      overrides.push(
        "-c",
        `${key}=${key.endsWith(".required") ? "false" : ""}`,
      );
    }
    if (overrides.join("").length > 16000)
      fail("GIT_LIMIT", "Git 过滤器配置过多");
    return { cwd, root, prefix, overrides };
  }
  private async state(
    ctx: Awaited<ReturnType<WorkspaceGitService["context"]>>,
  ) {
    const [head, index] = await Promise.all([
      this.run(ctx.cwd, ["rev-parse", "--verify", "HEAD"]),
      this.run(ctx.cwd, ["rev-parse", "--git-path", "index"]),
    ]);
    if (index.code) fail("GIT_ERROR", "无法读取 Git 索引位置");
    const indexPath = decode(index.out).trim();
    let indexVersion = "missing";
    try {
      const s = await lstat(
        isAbsolute(indexPath) ? indexPath : join(ctx.cwd, indexPath),
      );
      indexVersion = [s.ino, s.size, s.mtimeMs, s.ctimeMs].join(":");
    } catch (error) {
      if ((error as any).code !== "ENOENT") throw error;
    }
    return [head.code ? "unborn" : decode(head.out).trim(), indexVersion];
  }
  // Resolve only exact local or remote tracking branches. A renderer-supplied
  // name never becomes a Git argument, option, revision expression or path.
  private async comparison(cwd: string, mode: DesktopMode, requested?: string): Promise<Comparison> {
    if ((mode !== "base" && mode !== "all") ||
        (requested !== undefined && (typeof requested !== "string" || requested.length > 1024 || requested.startsWith("-"))))
      return fail("GIT_BASE", "请选择有效的基线分支");
    const [head, refs] = await Promise.all([
      this.run(cwd, ["rev-parse", "--verify", "HEAD"]),
      this.run(cwd, ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(HEAD)%00%(upstream)%00%(symref)", "refs/heads", "refs/remotes"]),
    ]);
    const current = decode(head.out).trim();
    if (head.code || !oid.test(current)) return fail("GIT_BASE", "尚无提交，无法比较基线");
    if (refs.code) return fail("GIT_BASE", "无法读取本地分支");
    const branches = new Map<string, string>();
    let remoteDefault = "", upstream = "";
    for (const line of decode(refs.out).split("\n")) {
      const [ref, tip, active, tracked, target] = line.split("\0");
      if (!ref || !oid.test(tip)) continue;
      if (ref === "refs/remotes/origin/HEAD") remoteDefault = target;
      if (active === "*") upstream = tracked;
      if (!target) branches.set(ref, tip);
    }
    const choices = requested
      ? [`refs/heads/${requested}`, `refs/remotes/${requested}`]
      : [remoteDefault, "refs/heads/main", "refs/heads/master", "refs/remotes/origin/main", "refs/remotes/origin/master", upstream];
    const ref = choices.find(name => branches.has(name));
    if (!ref) return fail("GIT_BASE", "未找到基线，请选择本地分支或已获取的远程分支");
    const tip = branches.get(ref)!;
    const common = await this.run(cwd, ["merge-base", current, tip]);
    const mergeBase = decode(common.out).trim();
    if (common.code || !oid.test(mergeBase))
      return fail("GIT_BASE", "未找到共同提交，请选择其他基线或检查本地历史");
    return { mode, baseBranch: ref.replace(/^refs\/(heads|remotes)\//, ""), ref, tip, head: current, mergeBase };
  }

  // Convert name-status records into the same shape as porcelain v1 so the
  // existing path boundary, limits, rename checks and versioning still apply.
  private async comparedRows(
    ctx: Awaited<ReturnType<WorkspaceGitService["context"]>>,
    cmp: Comparison,
  ): Promise<string[]> {
    const [diff, extra] = await Promise.all([
      this.run(ctx.cwd, [
        "diff", "--name-status", "-z", "--no-relative", "--no-ext-diff", "--no-textconv",
        "--find-renames=50%", "--ignore-submodules=all", ...revisions(cmp), "--", ".",
      ], ctx.overrides),
      cmp.mode === "all" ? this.run(ctx.cwd, [
        "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=all", "--", ".",
      ], ctx.overrides) : undefined,
    ]);
    if (diff.code || extra?.code) return fail("GIT_ERROR", "无法读取基线变更");
    const rows: string[] = [];
    const conflicts = new Set<string>();
    const untracked: string[] = [];
    if (extra) {
      const entries = decode(extra.out).split("\0");
      for (let i = 0; i < entries.length; i++) {
        const xy = entries[i].slice(0, 2);
        if (xy === "??") untracked.push(entries[i]);
        else if (xy.includes("U") || xy === "AA" || xy === "DD") conflicts.add(entries[i].slice(3));
        if (/[RC]/.test(xy)) i++;
      }
    }
    const tokens = decode(diff.out).split("\0");
    for (let i = 0; i < tokens.length && tokens[i];) {
      const flag = tokens[i++][0];
      const old = /[RC]/.test(flag) ? tokens[i++] : undefined;
      const path = tokens[i++];
      if (!path) return fail("GIT_ERROR", "无法解析基线变更");
      if (conflicts.delete(path)) rows.push("UU " + path);
      else {
        rows.push(" " + flag + " " + path);
        if (old) rows.push(old);
      }
    }
    for (const path of conflicts) rows.push("UU " + path);
    return rows.concat(untracked);
  }

  private async collect(
    ctx: Awaited<ReturnType<WorkspaceGitService["context"]>>,
    cmp?: Comparison,
  ): Promise<DesktopStatus> {
    const before = await this.state(ctx);
    if (cmp && before[0] !== cmp.head) return fail("CONFLICT", "当前提交已变化，请刷新");
    let raw: string[];
    if (cmp) raw = await this.comparedRows(ctx, cmp);
    else {
      const result = await this.run(ctx.cwd, [
        "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=all", "--", ".",
      ], ctx.overrides);
      if (result.code) fail("GIT_ERROR", "Git 状态读取失败，请在电脑检查仓库");
      raw = decode(result.out).split("\0");
    }
    const changes: GitChange[] = [];
    let omitted = 0,
      limited = false;
    const local = (path: string) => {
      const value = ctx.prefix
        ? path.startsWith(ctx.prefix + "/")
          ? path.slice(ctx.prefix.length + 1)
          : undefined
        : path;
      return value !== undefined &&
        value &&
        remoteFilePathSchema.safeParse(value).success
        ? value
        : undefined;
    };
    for (let i = 0; i < raw.length; i++) {
      const record = raw[i];
      if (!record) continue;
      const xy = record.slice(0, 2),
        path = local(record.slice(3));
      const oldRaw = /[RC]/.test(xy) ? raw[++i] : undefined;
      const oldPath = oldRaw ? local(oldRaw) : undefined;
      if (!path) {
        omitted++;
        continue;
      }
      if (changes.length >= GIT_CHANGE_LIMIT) {
        limited = true;
        continue;
      }
      let blocked: string | undefined,
        signature = "blocked";
      try {
        const info = await this.files.inspectOptional(ctx.cwd, path);
        signature = info.signature;
        if (info.regular === false) blocked = "目录或子模块暂不支持差异预览";
        if (oldRaw && !oldPath) blocked = "原路径不在已开放工作区内";
        if (oldPath) await this.files.inspectOptional(ctx.cwd, oldPath);
      } catch (error) {
        if (/符号链接|目录联接/.test((error as Error).message)) {
          omitted++;
          continue;
        }
        blocked = "路径受保护或为符号链接，请在电脑查看";
      }
      const areas: Array<[GitChange["area"], string]> =
        xy === "??"
          ? [["untracked", "?"]]
          : xy.includes("U") || ["AA", "DD"].includes(xy)
            ? [["working", "U"]]
            : [
                ...(xy[0] !== " "
                  ? [["staged", xy[0]] as [GitChange["area"], string]]
                  : []),
                ...(xy[1] !== " "
                  ? [["working", xy[1]] as [GitChange["area"], string]]
                  : []),
              ];
      for (const [area, status] of areas) {
        if (changes.length >= GIT_CHANGE_LIMIT) {
          limited = true;
          continue;
        }
        changes.push({
          path,
          ...(oldPath ? { oldPath } : {}),
          area,
          status,
          version: hash([before, path, oldPath, xy, signature, ...(cmp ? [cmp] : [])]),
          ...(blocked ? { blocked } : {}),
        });
      }
    }
    if (hash(before) !== hash(await this.state(ctx)))
      fail("CONFLICT", "Git 索引或 HEAD 已变化，请刷新");
    if (cmp) {
      const latest = await this.run(ctx.cwd, ["rev-parse", "--verify", "--end-of-options", cmp.ref]);
      if (latest.code || decode(latest.out).trim() !== cmp.tip)
        fail("CONFLICT", "基线已变化，请刷新");
    }
    const branch = await this.run(ctx.cwd, [
      "symbolic-ref",
      "--quiet",
      "--short",
      "HEAD",
    ]);
    return {
      ...(cmp && {baseBranch: cmp.baseBranch, mergeBase: cmp.mergeBase}),
      branch: branch.code
        ? `分离 HEAD · ${before[0].slice(0, 8)}`
        : decode(branch.out).trim(),
      changes,
      limited,
      omitted,
      readOnly: true,
    };
  }
  async status(raw: unknown): Promise<GitStatus> {
    const p = gitStatusSchema.parse(raw);
    return this.bounded(async () =>
      this.collect(await this.context(p.workspace)),
    );
  }
  async diff(raw: unknown): Promise<GitDiff> {
    return this.bounded(() => this.preview(raw));
  }
  async desktopStatus(raw: unknown, mode: DesktopMode, base?: string): Promise<DesktopStatus> {
    if (mode === "uncommitted") return this.status(raw);
    const p = gitStatusSchema.parse(raw);
    return this.bounded(async () => {
      const ctx = await this.context(p.workspace);
      return this.collect(ctx, await this.comparison(ctx.cwd, mode, base));
    });
  }
  async desktopDiff(raw: unknown, mode: DesktopMode, base?: string): Promise<GitDiff> {
    if (mode === "uncommitted") return this.diff(raw);
    return this.bounded(() => this.preview(raw, { mode, base }));
  }
  private async preview(raw: unknown, request?: {mode: DesktopMode; base?: string}): Promise<GitDiff> {
    const p = gitDiffSchema.parse(raw),
      ctx = await this.context(p.workspace);
    const cmp = request && await this.comparison(ctx.cwd, request.mode, request.base);
    const status = await this.collect(ctx, cmp);
    const change = status.changes.find(
      (c) => c.path === p.path && c.area === p.area,
    );
    if (!change || change.version !== p.version)
      return fail("CONFLICT", "文件变更已更新，请返回列表刷新后重试");
    const base = { path: p.path, area: p.area, additions: 0, deletions: 0 };
    if (change.blocked || change.status === "U")
      return {
        ...base,
        kind: "unavailable",
        reason: change.blocked || "此文件存在合并冲突，请在电脑解决后刷新",
      };
    let patch: string;
    if (p.area === "untracked") {
      const file = await this.files.read({ workspace: ctx.cwd, path: p.path });
      if (file.kind !== "text")
        return {
          ...base,
          kind: "unavailable",
          reason:
            file.kind === "unsupported"
              ? file.reason
              : "二进制图片暂不支持文本 diff，可在文件页预览",
        };
      const content = file.content.replace(/\r\n/g, "\n");
      const lines = content ? content.replace(/\n$/, "").split("\n") : [];
      patch =
        `--- /dev/null\n+++ b/${p.path}\n` +
        (lines.length
          ? `@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => "+" + l).join("\n")}\n${content.endsWith("\n") ? "" : "\\ No newline at end of file\n"}`
          : "");
    } else {
      const paths = [
        p.path,
        ...(change.oldPath && /[RC]/.test(change.status)
          ? [change.oldPath]
          : []),
      ];
      // Guard working files before Git opens them; deleted files are validated through ancestors.
      for (const path of paths) {
        const info = await this.files.inspectOptional(ctx.cwd, path);
        if (cmp?.mode !== "base" && (info.bytes ?? 0) > FILE_TEXT_LIMIT)
          return {
            ...base,
            kind: "unavailable",
            reason: "文件超过 256 KiB，请在电脑查看 diff",
          };
      }
      try {
        // Deleted and historical blobs can be much larger than the file now on disk.
        if (cmp) {
          for (const tree of revisions(cmp)) {
            const info = await this.run(ctx.cwd, ["ls-tree", "-lz", tree, "--", ...paths], ctx.overrides);
            if (info.code) return fail("GIT_ERROR", "读取历史文件失败");
            for (const record of decode(info.out).split("\0").filter(Boolean)) {
              const [mode, type, , bytes] = record.split("\t", 1)[0].split(/ +/);
              if (mode === "120000" || type !== "blob" || !/^\d+$/.test(bytes))
                return { ...base, kind: "unavailable", reason: "符号链接或子模块不提供文本 diff" };
              if (Number(bytes) > FILE_TEXT_LIMIT)
                return { ...base, kind: "unavailable", reason: "历史文件超过 256 KiB，无法预览" };
            }
          }
        }
        const result = await this.run(
          ctx.cwd,
          [
            "diff",
            ...(p.area === "staged" ? ["--cached"] : []),
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--find-renames=50%",
            "--ignore-submodules=all",
            "--unified=3",
            ...(cmp ? ["--relative", ...revisions(cmp)] : []),
            "--",
            ...paths,
          ],
          ctx.overrides,
          GIT_DIFF_LIMIT,
        );
        if (result.code) fail("GIT_ERROR", "差异读取失败，请在电脑检查仓库");
        try {
          patch = decode(result.out);
        } catch {
          return {
            ...base,
            kind: "unavailable",
            reason: "差异包含非 UTF-8 内容，请在电脑查看",
          };
        }
      } catch (error) {
        if ((error as any).code === "GIT_LIMIT")
          return {
            ...base,
            kind: "unavailable",
            reason: "差异超过预览大小或计算时限，请在电脑查看",
          };
        throw error;
      }
    }
    const current = (await this.collect(ctx, cmp)).changes.find(
      (c) => c.path === p.path && c.area === p.area,
    );
    if (!current || current.version !== change.version)
      fail("CONFLICT", "读取期间文件或 Git 索引已变化，请刷新");
    if (
      Buffer.byteLength(patch) > GIT_DIFF_LIMIT ||
      patch.split("\n").length > GIT_DIFF_LINES
    )
      return {
        ...base,
        kind: "unavailable",
        reason: "差异超过 256 KiB 或 5000 行，请在电脑查看",
      };
    if (
      /^Binary files .* differ$/m.test(patch) ||
      /^GIT binary patch$/m.test(patch)
    )
      return {
        ...base,
        kind: "unavailable",
        reason: "二进制文件不提供文本 diff，请在文件页预览或在电脑查看",
      };
    if (
      /^(?:(?:old|new) mode|(?:new|deleted) file mode) (?:120000|160000)|^index .* (?:120000|160000)$/m.test(
        patch,
      )
    )
      return {
        ...base,
        kind: "unavailable",
        reason: "符号链接或子模块不提供文本 diff，请在电脑查看",
      };
    const rows = diffLines(patch);
    return {
      ...base,
      kind: "patch",
      patch,
      additions: rows.filter((r) => r.type === "add").length,
      deletions: rows.filter((r) => r.type === "delete").length,
    };
  }
}
