import { z } from "zod";
import { validRange, type reviewRows } from "./gitReview";

interface Storage {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
  deleteItemAsync(key: string): Promise<void>;
}

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const review = z.object({
  file: digest,
  revision: digest,
  id: z.string().min(1).max(64),
  range: z.object({
    start: z.number().int().nonnegative(),
    end: z.number().int().nonnegative(),
    hunk: z.number().int().nonnegative(),
  }),
  text: z.string().max(2000),
});
export type StoredReview = z.infer<typeof review>;
export interface ReviewPersistence {
  read(): Promise<unknown>;
  write(items: StoredReview[]): Promise<void>;
  clear(): Promise<void>;
}
export function selectReviews(
  items: StoredReview[],
  file: string,
  revision: string,
  lines: ReturnType<typeof reviewRows>["lines"],
) {
  const matching = items.filter((item) => item.file === file);
  const drafts = matching.filter(
    (item) => item.revision === revision && validRange(lines, item.range),
  );
  return { drafts, older: matching.length !== drafts.length };
}

type ReviewState = {
  items: StoredReview[];
  status: "loading" | "load-error" | "saving" | "save-error" | "ready";
};

// Keep each secure value under 2 KiB, including multi-byte text. Each digit
// selects one of two slots for a page. Publish a new index only once all
// changed pages have been written, so a failed edit leaves a readable copy.
function pagesOf(items: StoredReview[]) {
  const json = items.length ? JSON.stringify(items) : "";
  const pages: string[] = [];
  for (let start = 0; start < json.length; ) {
    let end = Math.min(json.length, start + 640);
    if (/[\ud800-\udbff]/.test(json[end - 1])) end--;
    pages.push(json.slice(start, end));
    start = end;
  }
  if (pages.length > 1800) throw Error("Review storage full");
  return pages;
}

export class MobileReviewStore {
  private key: string;
  private index = "";
  private pages: string[] = [];
  private capacity = 0;
  private listeners = new Set<() => void>();
  private state: ReviewState = { items: [], status: "loading" };
  private loading?: Promise<void>;
  private writes = Promise.resolve();
  private forgotten = false;
  constructor(
    private storage: Storage,
    deviceId: string,
    private persistence?: ReviewPersistence,
  ) {
    this.key = "nexus.git-review.v1." + deviceId;
  }
  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private publish(status: ReviewState["status"], items = this.state.items) {
    this.state = { status, items };
    this.listeners.forEach((listener) => listener());
  }
  private async readCapacity() {
    const value = Number(await this.storage.getItemAsync(this.key + ".pages"));
    return Number.isInteger(value) && value >= 0 && value <= 1800 ? value : 0;
  }
  load() {
    if (!this.loading && !this.forgotten) this.loading = this.read();
    return this.loading;
  }
  private async read() {
    this.publish("loading");
    try {
      if (this.persistence) {
        const items = review.array().parse(await this.persistence.read());
        if (!this.forgotten) this.publish("ready", items);
        return;
      }
      const index = (await this.storage.getItemAsync(this.key)) ?? "";
      if (!/^[01]{0,1800}$/.test(index)) throw Error("Invalid review index");
      this.capacity = await this.readCapacity();
      const pages = await Promise.all(
        [...index].map(async (slot, i) => {
          const value = await this.storage.getItemAsync(
            this.key + "." + i + "." + slot,
          );
          if (!value) throw Error("Missing review page");
          return value;
        }),
      );
      const items = index
        ? review.array().parse(JSON.parse(pages.join("")))
        : [];
      if (this.forgotten) return;
      this.index = index;
      this.pages = pages;
      this.publish("ready", items);
    } catch {
      if (!this.forgotten) this.publish("load-error");
    }
  }
  update(input: StoredReview) {
    if (
      this.forgotten ||
      this.state.status === "loading" ||
      this.state.status === "load-error"
    )
      return;
    const item = review.parse(input);
    const items = this.state.items.slice();
    const i = items.findIndex(
      (entry) =>
        entry.file === item.file &&
        entry.revision === item.revision &&
        entry.id === item.id,
    );
    if (item.text.trim()) {
      if (i < 0) items.push(item);
      else items[i] = item;
    } else if (i >= 0) items.splice(i, 1);
    else return;
    return this.save(items);
  }
  retry() {
    if (this.forgotten) return;
    if (this.state.status === "load-error") {
      this.loading = undefined;
      return this.load();
    }
    if (this.state.status === "save-error") return this.save(this.state.items);
  }
  private save(items: StoredReview[]) {
    this.publish("saving", items);
    this.writes = this.writes.then(async () => {
      // While native storage was busy, several keystrokes may have arrived.
      if (this.state.items !== items || this.forgotten) return;
      try {
        if (this.persistence) await this.persistence.write(items);
        else await this.commit(pagesOf(items));
        if (this.state.items === items && !this.forgotten)
          this.publish("ready");
      } catch {
        if (this.state.items === items && !this.forgotten)
          this.publish("save-error");
      }
    });
    return this.writes;
  }
  private async commit(pages: string[]) {
    // Remember allocated slots independently so a device reset can erase
    // interrupted writes as well as the last published comments.
    if (pages.length > this.capacity) {
      await this.storage.setItemAsync(
        this.key + ".pages",
        String(pages.length),
      );
      this.capacity = pages.length;
    }
    const before = this.index;
    const next = pages
      .map((page, i) =>
        page === this.pages[i] ? before[i] : before[i] === "0" ? "1" : "0",
      )
      .join("");
    const discard = async (index: string, keep: string) => {
      await Promise.all(
        [...index].map((slot, i) =>
          slot === keep[i]
            ? undefined
            : this.storage
                .deleteItemAsync(this.key + "." + i + "." + slot)
                .catch(() => {}),
        ),
      );
    };
    try {
      for (let i = 0; i < pages.length; i++) {
        if (next[i] !== before[i])
          await this.storage.setItemAsync(
            this.key + "." + i + "." + next[i],
            pages[i],
          );
      }
      if (next) await this.storage.setItemAsync(this.key, next);
      else await this.storage.deleteItemAsync(this.key);
    } catch (error) {
      await discard(next, before);
      throw error;
    }
    this.index = next;
    this.pages = pages;
    await discard(before, next);
  }
  async forget() {
    this.forgotten = true;
    await this.writes;
    this.publish("ready", []);
    if (this.persistence) return this.persistence.clear();
    const capacity = Math.max(
      this.index.length,
      this.capacity,
      await this.readCapacity(),
    );
    this.index = "";
    this.pages = [];
    await this.storage.deleteItemAsync(this.key);
    for (let start = 0; start < capacity; start += 16) {
      const keys = Array.from(
        { length: Math.min(16, capacity - start) },
        (_, offset) => this.key + "." + (start + offset) + ".",
      );
      await Promise.all(
        keys.flatMap((key) => [
          this.storage.deleteItemAsync(key + "0"),
          this.storage.deleteItemAsync(key + "1"),
        ]),
      );
    }
    await this.storage.deleteItemAsync(this.key + ".pages");
  }
}
