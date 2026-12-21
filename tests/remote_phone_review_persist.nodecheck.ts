import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
  MobileReviewStore,
  selectReviews,
  type StoredReview,
} from "../apps/mobile/src/MobileReviewStore";
import {
  reviewFingerprint,
  reviewKey,
  reviewRows,
} from "../apps/mobile/src/gitReview";
import {
  reviewDeviceId,
  reviewPersistence,
} from "../apps/mobile/src/reviewPersistence.web";

const fixture = {
  file: "f".repeat(64),
  revision: "e".repeat(64),
  id: "note",
  range: { start: 1, end: 1, hunk: 0 },
  text: "Private note 私密🔎",
};
const memory = {
  async getItemAsync() {
    throw Error("unexpected device storage");
  },
  async setItemAsync() {
    throw Error("unexpected device storage");
  },
  async deleteItemAsync() {
    throw Error("unexpected device storage");
  },
};

it("scopes browser reviews to the authenticated account, control server and browser profile rather than the transient relay ID", async () => {
  const scope = await reviewDeviceId("one", "https://control.test", "phone1");
  expect(scope).not.toContain("one");
  expect(scope).toBe(
    await reviewDeviceId("one", "https://control.test", "phone2"),
  );
  expect(scope).not.toBe(
    await reviewDeviceId("two", "https://control.test", "phone1"),
  );
  expect(scope).not.toBe(
    await reviewDeviceId("one", "https://other.test", "phone1"),
  );
  expect(reviewPersistence("")).toBeUndefined();
});

it("restores only the current workspace/session/path and flags revisions after restart", async () => {
  const digest = async (s: string) =>
    createHash("sha256").update(s).digest("hex");
  const scope = {
    deviceId: "browser",
    workspace: "project",
    hostId: "host",
    sessionId: "s",
    workspaceId: "a",
  };
  const file = {
    path: "src/example.ts",
    status: "M",
    area: "working",
    version: "",
  } as const;
  const patch = "@@ -0,0 +1 @@\n+hello";
  const { lines } = reviewRows(patch);
  const id = await reviewFingerprint(
    reviewKey(scope, file),
    "v1",
    patch,
    digest,
  );
  let saved: StoredReview[] = [];
  const store = () =>
    new MobileReviewStore(memory, "browser", {
      read: async () => structuredClone(saved),
      write: async (items) => {
        saved = structuredClone(items);
      },
      clear: async () => {
        saved = [];
      },
    });
  const first = store();
  await first.load();
  await first.update({ ...fixture, ...id });
  const restarted = store();
  await restarted.load();
  expect(
    selectReviews(restarted.snapshot().items, id.file, id.revision, lines)
      .drafts,
  ).toHaveLength(1);
  for (const change of [
    { workspaceId: "other" },
    { hostId: "other" },
    { sessionId: "other" },
    { deviceId: "other" },
  ]) {
    const next = await reviewFingerprint(
      reviewKey({ ...scope, ...change }, file),
      "v1",
      patch,
      digest,
    );
    expect(
      selectReviews(
        restarted.snapshot().items,
        next.file,
        next.revision,
        lines,
      ),
    ).toEqual({ drafts: [], older: false });
  }
  const stale = await reviewFingerprint(
    reviewKey(scope, file),
    "v2",
    patch,
    digest,
  );
  expect(selectReviews(saved, stale.file, stale.revision, lines)).toEqual({
    drafts: [],
    older: true,
  });
  await restarted.forget();
  expect(saved).toEqual([]);
  expect(restarted.snapshot().items).toEqual([]);
});

it("keeps the edited text in memory when persistence fails and never publishes the failed snapshot", async () => {
  let fail = false;
  let disk: StoredReview[] = [];
  const store = new MobileReviewStore(memory, "browser", {
    read: async () => structuredClone(disk),
    write: async (items) => {
      if (fail) throw Error("quota exceeded");
      disk = structuredClone(items);
    },
    clear: async () => {
      disk = [];
    },
  });
  await store.load();
  await store.update(fixture);
  fail = true;
  await store.update({ ...fixture, text: "unsaved" });
  expect(store.snapshot()).toMatchObject({
    status: "save-error",
    items: [{ text: "unsaved" }],
  });
  expect(disk).toEqual([fixture]);
  fail = false;
  await store.retry();
  expect(disk[0].text).toBe("unsaved");
  await store.forget();
  await store.update(fixture);
  expect(disk).toEqual([]);
});

// Opt in on hosts with a browser. The rest of the suite does not require a browser install.
it.runIf(process.env.NEXUS_REVIEW_BROWSER)(
  "encrypts browser-only reviews across a true reload and invalidates stale tabs on reset",
  { timeout: 90_000 },
  async () => {
    const { chromium } = await import("playwright-core");
    const { build } = await import("esbuild");
    const [bundle] = (
      await build({
        stdin: {
          contents:
            'export * from "./apps/mobile/src/reviewPersistence.web"; export * from "./apps/mobile/src/MobileReviewStore";',
          resolveDir: process.cwd(),
          loader: "ts",
        },
        bundle: true,
        format: "iife",
        globalName: "reviewKit",
        footer: { js: "window.reviewKit = reviewKit;" },
        write: false,
      })
    ).outputFiles;
    const browser = await chromium.launch({
      channel: process.env.NEXUS_REVIEW_BROWSER,
      headless: true,
    });
    try {
      const context = await browser.newContext();
      await context.route("https://review.test/**", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: "<!doctype html><title>Reviews</title>",
        }),
      );
      const page = await context.newPage();
      await page.addInitScript({ content: bundle.text });
      await page.goto("https://review.test/");
      const start = async (user: string, device: string) =>
        page.evaluate(
          async ({ user, device }) => {
            const kit = (window as any).reviewKit;
            const id = await kit.reviewDeviceId(user, "controller", device);
            const store = new kit.MobileReviewStore(
              {},
              id,
              kit.reviewPersistence(id),
            );
            (window as any).store = store;
            await store.load();
            return store.snapshot();
          },
          { user, device },
        );
      expect(await start("account", "first")).toEqual({
        items: [],
        status: "ready",
      });
      await page.evaluate(async (item) => {
        await (window as any).store.update(item);
      }, fixture);
      const row = await page.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const open = indexedDB.open("nexus-mobile-reviews");
          open.onsuccess = () => resolve(open.result);
          open.onerror = () => reject(open.error);
        });
        const records = await new Promise<any[]>((resolve, reject) => {
          const q = db.transaction("reviews").objectStore("reviews").getAll();
          q.onsuccess = () => resolve(q.result);
          q.onerror = () => reject(q.error);
        });
        db.close();
        return {
          size: records.length,
          raw: JSON.stringify(records),
          extractable: records[0].key.extractable,
          bytes: records[0].ciphertext.byteLength,
        };
      });
      expect(row.size).toBe(1);
      expect(row.bytes).toBeGreaterThan(16);
      expect(row.raw).not.toContain(fixture.text);
      expect(row.extractable).toBe(false);
      await page.reload();
      expect((await start("other", "first")).items).toEqual([]);
      expect(await start("account", "second")).toEqual({
        items: [fixture],
        status: "ready",
      });
      await page.evaluate(() => {
        (window as any).stale = (window as any).store;
      });
      await start("account", "third");
      await page.evaluate(async () => {
        await (window as any).store.forget();
      });
      expect(
        await page.evaluate(async (item) => {
          const stale = (window as any).stale;
          await stale.update({ ...item, text: "stale" });
          return stale.snapshot().status;
        }, fixture),
      ).toBe("save-error");
      await page.reload();
      expect(await start("account", "fourth")).toEqual({
        items: [],
        status: "ready",
      });
    } finally {
      await browser.close();
    }
  },
);
