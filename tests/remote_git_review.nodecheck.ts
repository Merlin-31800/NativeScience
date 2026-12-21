import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import type { GitChange } from "../src/shared/remoteGit";
import {
  changedFiles,
  validRange,
  feedbackText,
  pickRange,
  reviewKey,
  reviewFingerprint,
  reviewRows,
  visibleRows,
} from "../apps/mobile/src/gitReview";

import {
  MobileReviewStore,
  selectReviews,
} from "../apps/mobile/src/MobileReviewStore";

const change: GitChange = {
  area: "working",
  path: "src/file.ts",
  oldPath: "old/中文.ts",
  status: "R",
  version: "a".repeat(64),
};
const patch = [
  "diff --git a/file.ts b/file.ts",
  "--- a/file.ts",
  "+++ b/file.ts",
  "@@ -7,2 +7,2 @@ example",
  " same",
  "-old",
  "+new",
  "\\ No newline at end of file",
  "@@ -17,0 +18,1 @@",
  "+later",
].join("\n");
const scope = { sessionId: "s", workspaceId: "w", workspace: "/workspace" };

describe("mobile file review", () => {
  it("matches current or previous file paths and keeps distinct areas for the same path", () => {
    const staged = { ...change, area: "staged" as const };
    const files = [change, staged];
    expect(changedFiles(files, "  SRC/FIle ")).toEqual(files);
    expect(changedFiles(files, "中文")).toEqual(files);
    expect(changedFiles(files, "no-match")).toEqual([]);
    expect(changedFiles([], "")).toEqual([]);
  });
  it("hides metadata by default, preserves end markers, and folds each hunk independently", () => {
    const rows = reviewRows(patch);
    expect(rows.hunks).toBe(2);
    const ids = (showInfo: boolean, target: number | null, folded: number[]) =>
      visibleRows(rows, showInfo, target, folded).map((row) => row.id);
    expect(ids(false, null, [])).toEqual([3, 4, 5, 6, 7, 8, 9]);
    expect(ids(true, null, [0])).toEqual([0, 1, 2, 3, 8, 9]);
    expect(ids(false, 1, [])).toEqual([8, 9]);
    expect(ids(false, 0, [0])).toEqual([3]);
    expect(ids(true, 1, [])).toEqual([0, 1, 2, 8, 9]);
    const modeOnly = reviewRows("old mode 100644\nnew mode 100755");
    expect(visibleRows(modeOnly, false, null, [])).toHaveLength(2);
  });
  it("keeps old and new numbers distinct, normalizes reverse picks and never crosses hidden hunks", () => {
    const { lines } = reviewRows(patch);
    const first = pickRange(undefined, lines[6]);
    expect(first).toEqual({ start: 6, end: 6, hunk: 0 });
    const span = pickRange(first, lines[5]);
    expect(span).toEqual({ start: 5, end: 6, hunk: 0 });
    expect(pickRange(first, lines[9])).toEqual({ start: 9, end: 9, hunk: 1 });
    expect(pickRange(span, lines[4])).toEqual({ start: 4, end: 4, hunk: 0 });
    expect(pickRange(first, lines[3])).toBe(first);
    expect(pickRange(undefined, lines[7])).toBeUndefined();
    expect(pickRange(first, lines[6])).toBeUndefined();
  });
  it("separates drafts by session, workspace, repository path, file, area and version", () => {
    const key = reviewKey(scope, change);
    for (const delta of [
      { hostId: "another" },
      { deviceId: "new-phone" },
      { sessionId: "other" },
      { workspaceId: "other" },
      { workspace: "/other" },
    ])
      expect(reviewKey({ ...scope, ...delta }, change)).not.toBe(key);
    for (const delta of [
      { path: "file.ts" },
      { area: "staged" as const },
      { version: "b" },
    ])
      expect(reviewKey(scope, { ...change, ...delta })).not.toBe(key);
  });
  it("formats only the selected relative file region and comment, without nearby code or transport IDs", () => {
    const { lines } = reviewRows(patch);
    const range = pickRange(pickRange(undefined, lines[6]), lines[5])!;
    const message = feedbackText(change, lines, { range, text: "  revise  " });
    expect(message).toContain("src/file.ts");
    expect(message).toContain(change.version);
    expect(message).toContain("-8 +8");
    expect(message).toContain("-old\n+new");
    expect(message).toContain("revise");
    expect(message).not.toMatch(/same|later|workspace|diff --git/);
    expect(
      feedbackText(change, lines, {
        range: { ...range, end: 9 },
        text: "invalid",
      }),
    ).toBe("");
    expect(feedbackText(change, lines, { range, text: "  " })).toBe("");
    expect(
      feedbackText(change, lines, {
        range: pickRange(undefined, lines[9])!,
        text: "test",
      }),
    ).toContain("+18");
  });
  it("keeps the full line range when a large excerpt has to be shortened", () => {
    const body = Array.from(
      { length: 16 },
      (_, i) => "+" + i + "x".repeat(500),
    );
    const { lines } = reviewRows(["@@ -0,0 +1,16 @@", ...body].join("\n"));
    const range = pickRange(pickRange(undefined, lines[1]), lines[16])!;
    const feedback = feedbackText(change, lines, { range, text: "Check this" });
    expect(feedback).toContain("+1–16");
    expect(feedback).toContain("+11xxx");
    expect(feedback).not.toContain("+12xxx");
    expect(feedback).toContain("…\n\nCheck this");
    expect(feedback).not.toContain("x".repeat(257));
    expect(
      feedbackText(change, lines, {
        range: { ...range, end: 17 },
        text: "invalid",
      }),
    ).toBe("");
  });
});

function testStorage() {
  const data = new Map<string, string>();
  return {
    data,
    async getItemAsync(key: string) {
      return data.get(key) ?? null;
    },
    async setItemAsync(key: string, value: string) {
      expect(key).toMatch(/^[\w.-]+$/);
      expect(Buffer.byteLength(value)).toBeLessThan(2048);
      data.set(key, value);
    },
    async deleteItemAsync(key: string) {
      data.delete(key);
    },
  };
}

describe("device-local mobile review history", () => {
  const file = "1".repeat(64),
    revision = "2".repeat(64);
  const { lines } = reviewRows(patch);
  const first = {
    file,
    revision,
    id: "a",
    text: "first",
    range: { start: 5, end: 6, hunk: 0 },
  };
  const second = { ...first, id: "b", text: "second" };
  it("round-trips overlapping comments across remount and edits or deletes one independently", async () => {
    const storage = testStorage();
    const store = new MobileReviewStore(storage, "phone1");
    await store.load();
    await store.update({ ...first, excerpt: "DO_NOT_PERSIST" } as typeof first);
    await store.update(second);
    await store.update({ ...first, text: "改🙂".repeat(666) });
    const next = new MobileReviewStore(storage, "phone1");
    await next.load();
    expect(next.snapshot().items).toEqual([
      { ...first, text: "改🙂".repeat(666) },
      second,
    ]);
    expect([...storage.data.values()].join("")).not.toMatch(
      /DO_NOT_PERSIST|@@|diff --git/,
    );
    await next.update({ ...second, text: "" });
    const restart = new MobileReviewStore(storage, "phone1");
    await restart.load();
    expect(restart.snapshot().items.map((item) => item.id)).toEqual(["a"]);
    const other = new MobileReviewStore(storage, "phone2");
    await other.load();
    expect(other.snapshot().items).toEqual([]);
    await other.update(second);
    await restart.forget();
    const reset = new MobileReviewStore(storage, "phone1");
    await reset.load();
    expect(reset.snapshot().items).toEqual([]);
    expect(other.snapshot().items).toEqual([second]);
    await other.forget();
    expect(storage.data.size).toBe(0);
  });
  it("distinguishes identical line offsets after a patch or host change", async () => {
    const digest = async (text: string) =>
      createHash("sha256").update(text).digest("hex");
    const pathKey = reviewKey(scope, { ...change, version: "" });
    const original = await reviewFingerprint(
      pathKey,
      change.version,
      patch,
      digest,
    );
    const saved = { ...first, ...original };
    for (const [key, version, body] of [
      [pathKey, change.version, patch.replace("+new", "+replacement")],
      [pathKey, "b".repeat(64), patch],
      [
        reviewKey({ ...scope, hostId: "other" }, { ...change, version: "" }),
        change.version,
        patch,
      ],
    ]) {
      const current = await reviewFingerprint(key, version, body, digest);
      expect(
        selectReviews(
          [saved],
          current.file,
          current.revision,
          reviewRows(body).lines,
        ).drafts,
      ).toEqual([]);
    }
    expect(JSON.stringify(saved)).not.toMatch(
      /src\/|workspace|old|new|@@|diff --git/,
    );
  });
  it("ignores changed versions, patch fingerprints and invalid row anchors", () => {
    const stale = { ...first, revision: "3".repeat(64) };
    const unrelated = { ...second, file: "4".repeat(64) };
    expect(selectReviews([stale, unrelated], file, revision, lines)).toEqual({
      drafts: [],
      older: true,
    });
    expect(selectReviews([first, unrelated], file, revision, lines)).toEqual({
      drafts: [first],
      older: false,
    });
    for (const range of [
      { ...first.range, start: -1 },
      { ...first.range, start: 3 },
      { ...first.range, end: 7 },
      { ...first.range, end: 9 },
      { ...first.range, hunk: 1 },
      { ...first.range, end: 5.5 },
    ]) {
      expect(validRange(lines, range)).toBe(false);
      expect(
        selectReviews([{ ...first, range }], file, revision, lines).drafts,
      ).toEqual([]);
      expect(feedbackText(change, lines, { ...first, range })).toBe("");
    }
  });
  it("serializes quick edits, failed writes retain the previous commit, retry saves latest text", async () => {
    const storage = testStorage();
    const store = new MobileReviewStore(storage, "phone1");
    await store.load();
    await Promise.all([
      store.update(first),
      store.update(second),
      store.update({ ...first, text: "last" }),
    ]);
    const original = storage.setItemAsync;
    let writes = 0;
    storage.setItemAsync = async (key, value) => {
      if (++writes === 3) throw new Error("denied");
      await original(key, value);
    };
    const latest = { ...first, text: "new".repeat(500) };
    await store.update(latest);
    expect(store.snapshot().status).toBe("save-error");
    const restart = new MobileReviewStore(storage, "phone1");
    await restart.load();
    expect(restart.snapshot().items).toEqual([
      { ...first, text: "last" },
      second,
    ]);
    storage.setItemAsync = original;
    await store.retry();
    const reloaded = new MobileReviewStore(storage, "phone1");
    await reloaded.load();
    expect(reloaded.snapshot().items).toEqual([latest, second]);
    await reloaded.forget();
    expect(storage.data.size).toBe(0);
  });
  it("handles a damaged index without blocking device removal or losing another device's comments", async () => {
    const storage = testStorage();
    const store = new MobileReviewStore(storage, "phone1");
    await store.load();
    await store.update(first);
    const indexKey = [...storage.data.keys()].find((key) =>
      key.endsWith(".phone1"),
    )!;
    const other = new MobileReviewStore(storage, "phone2");
    await other.load();
    await other.update(second);
    storage.data.set(indexKey, "damaged");
    const next = new MobileReviewStore(storage, "phone1");
    await next.load();
    expect(next.snapshot().status).toBe("load-error");
    await next.forget();
    const otherRestart = new MobileReviewStore(storage, "phone2");
    await otherRestart.load();
    expect(otherRestart.snapshot().items).toEqual([second]);
    await otherRestart.forget();
    expect(storage.data.size).toBe(0);
  });
  it("allows retry after an interrupted index update and keeps the prior revision on restart", async () => {
    const storage = testStorage();
    const store = new MobileReviewStore(storage, "phone1");
    await store.load();
    await store.update(first);
    const original = storage.setItemAsync;
    storage.setItemAsync = async (key, value) => {
      if (key.endsWith(".phone1")) throw Error("interrupted");
      await original(key, value);
    };
    await store.update({ ...first, text: "replacing an old review" });
    expect(store.snapshot().status).toBe("save-error");
    const old = new MobileReviewStore(storage, "phone1");
    await old.load();
    expect(old.snapshot().items).toEqual([first]);
    storage.setItemAsync = original;
    await store.retry();
    expect(store.snapshot().status).toBe("ready");
    const next = new MobileReviewStore(storage, "phone1");
    await next.load();
    expect(next.snapshot().items[0]?.text).toBe("replacing an old review");
  });
  it("clears an in-flight write and abandoned pages on identity reset", async () => {
    const storage = testStorage();
    const store = new MobileReviewStore(storage, "phone1");
    await store.load();
    await store.update(first);
    let release!: () => void, notify!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      notify = resolve;
    });
    const set = storage.setItemAsync;
    storage.setItemAsync = async (key, value) => {
      notify();
      await gate;
      await set(key, value);
    };
    const write = store.update(second);
    await started;
    const forget = store.forget();
    release();
    await Promise.all([write, forget]);
    expect(storage.data.size).toBe(0);
    expect(store.snapshot().items).toEqual([]);
  });
  it("does not overwrite an unreadable store and drains pending edits before device removal", async () => {
    const storage = testStorage();
    const get = storage.getItemAsync;
    storage.getItemAsync = async () => {
      throw new Error("locked");
    };
    const store = new MobileReviewStore(storage, "phone1");
    await store.load();
    expect(store.snapshot().status).toBe("load-error");
    await store.update(first);
    expect(storage.data.size).toBe(0);
    storage.getItemAsync = get;
    await store.retry();
    expect(store.snapshot().status).toBe("ready");
    await Promise.all([store.update(first), store.forget()]);
    await store.update(second);
    expect(storage.data.size).toBe(0);
  });
});
