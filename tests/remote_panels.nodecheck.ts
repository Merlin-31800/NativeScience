import { describe, expect, it } from "vitest";
import {
  PanelMotion,
  destination,
  intent,
  panelWidths,
  type Panel,
} from "../apps/mobile/src/panelMotion";
import {
  launcherChoice,
  NavigationMemory,
  ownsSession,
  nextRecents,
  parseSessionLink,
  resolveNavigation,
  workspaceKey,
  type MobileWorkspace,
} from "../apps/mobile/src/workspaceNavigation";

const phone = panelWidths(390);
const touch = {
  origin: "center" as Panel,
  startX: 32,
  web: true,
  width: 390,
  tools: true,
  dx: 16,
  dy: 0,
};
describe("mobile panel arbitration", () => {
  it("restricts phone web starts to the inclusive 32px edge and the matching direction", () => {
    expect(intent(touch)).toBe("left");
    expect(intent({ ...touch, startX: 33 })).toBe("reject");
    expect(intent({ ...touch, dx: -18 })).toBe("reject");
    expect(intent({ ...touch, dx: -18, startX: 358 })).toBe("right");
    expect(intent({ ...touch, dx: -18, startX: 357 })).toBe("reject");
    expect(intent({ ...touch, dx: -18, startX: 358, tools: false })).toBe(
      "reject",
    );
  });
  it("allows native/large screens and closing from the interior but requires horizontal intent", () => {
    expect(intent({ ...touch, web: false, startX: 135 })).toBe("left");
    expect(intent({ ...touch, width: 600, startX: 349 })).toBe("left");
    expect(intent({ ...touch, width: 600, startX: 349, dx: -60 })).toBe(
      "reject",
    );
    expect(intent({ ...touch, dx: -10 })).toBe("reject");
    expect(intent({ ...touch, width: 599, startX: 349 })).toBe("reject");
    expect(intent({ ...touch, origin: "right", startX: 154 })).toBe("center");
    expect(intent({ ...touch, origin: "left", startX: 154, dx: -15 })).toBe(
      "center",
    );
    expect(intent({ ...touch, dx: 14 })).toBe("wait");
    expect(intent({ ...touch, dx: 13, dy: 14 })).toBe("reject");
    expect(intent({ ...touch, origin: "left", dx: 10 })).toBe("reject");
  });
  it.each([
    ["center", "left", 1, phone.left],
    ["center", "right", -1, phone.right],
    ["left", "center", -1, phone.left],
    ["right", "center", 1, phone.right],
  ] as const)(
    "settles %s → %s only beyond 1/3 or 500 pt/s in the correct direction",
    (from, to, sign, width) => {
      expect(destination(from, to, width, (sign * width) / 3, sign * 500)).toBe(
        from,
      );
      expect(destination(from, to, width, sign * (width / 3 + 0.01), 0)).toBe(
        to,
      );
      expect(destination(from, to, width, sign * 16, sign * 501)).toBe(to);
      expect(destination(from, to, width, sign * 16, -sign * 600)).toBe(from);
    },
  );
  it("projects different widths, clamps reversal, ignores stale release and completion", () => {
    const motion = new PanelMotion();
    const drag = motion.begin("left", phone)!;
    expect(drag.position(phone.left / 2)).toBeCloseTo(-0.5);
    expect(drag.position(-40)).toBe(0);
    expect(drag.position(500)).toBe(-1);
    const a = motion.command("center");
    expect(motion.owns(drag)).toBe(false);
    const b = motion.command("right");
    expect(motion.settle(a)).toBe(false);
    expect(motion.begin("left", phone)).toBeUndefined();
    expect(motion.settle(b)).toBe(true);
    expect(motion.target).toBe("right");
    const back = motion.begin("center", phone)!;
    expect(back.position(195)).toBe(0.5);
    expect(back.position(500)).toBe(0);
    const snap = motion.command(motion.target);
    expect(motion.owns(back)).toBe(false);
    expect(motion.settle(snap)).toBe(true);
  });
});

const roots: MobileWorkspace[] = ["A", "B", "C", "D", "E"].map((id, index) => ({
  id,
  name: id,
  path: "/same",
  projectId: index < 2 ? "same" : id,
}));
describe("authorized workspace navigation", () => {
  it("invalidates a moved or revoked session before accepting another snapshot", () => {
    expect(ownsSession(roots[0], "s", { s: "A" })).toBe(true);
    expect(ownsSession(roots[0], "s", { s: "B" })).toBe(false);
    expect(ownsSession(roots[0], "s", {})).toBe(false);
    expect(ownsSession(roots[0], "constructor", {})).toBe(false);
  });
  it("serializes saves per device without mixing hosts or persisting an open panel", async () => {
    const values = new Map<string, string>();
    const storage = {
      getItemAsync: async (key: string) => values.get(key) ?? null,
      setItemAsync: async (key: string, value: string) => {
        values.set(key, value);
      },
    };
    const first = new NavigationMemory(storage, "device-a");
    await Promise.all([
      first.save("a", "A", "s", ["A"]),
      first.save("b", "C", "t", ["C"]),
      first.save("a", "B", "r", ["B", "A"]),
    ]);
    expect(await first.lastHost()).toBe("a");
    expect(await first.load("b")).toEqual({
      selection: { host: "b", workspace: "C", session: "t" },
      recent: ["C"],
    });
    expect((await first.load("a")).selection).toEqual({
      host: "a",
      workspace: "B",
      session: "r",
    });
    expect(
      await new NavigationMemory(storage, "device-b").lastHost(),
    ).toBeNull();
  });
  it("distinguishes same-directory workspaces, restores only accessible members and does not persist tools", () => {
    expect(workspaceKey(roots[0])).not.toBe(workspaceKey(roots[1]));
    expect(resolveNavigation(roots, { workspace: "B", session: "s" })).toEqual({
      workspace: roots[1],
      session: "s",
    });
    expect(
      resolveNavigation(roots, { workspace: "revoked", session: "s" }),
    ).toEqual({ workspace: roots[0] });
    expect(resolveNavigation([], { workspace: "B", session: "s" })).toEqual({});
  });
  it("deduplicates projects and drops inaccessible and outdated recents", () => {
    expect(nextRecents(["gone", "A", "B", "C", "D", "E"], roots, "B")).toEqual([
      "B",
      "C",
      "D",
    ]);
    expect(nextRecents([], roots)).toEqual([]);
    expect(nextRecents(["gone"], [])).toEqual([]);
  });
  it("accepts only supported links, scoped to a host, and rejects malformed IDs", () => {
    expect(
      parseSessionLink("nexus-mobile://sessions?sessionId=old-1&hostId=dev"),
    ).toEqual({ session: "old-1", host: "dev" });
    expect(
      parseSessionLink(
        "https://example.test/session/cron-scheduled?workspaceId=A",
      ),
    ).toEqual({ session: "cron-scheduled", workspace: "A" });
    expect(parseSessionLink("nexus-mobile://session/a%2Fb")).toBeUndefined();
    expect(parseSessionLink("nexus-mobile://session/..")).toBeUndefined();
    expect(parseSessionLink("javascript:session/aaa")).toBeUndefined();
    expect(
      parseSessionLink("nexus-mobile://login?sessionId=test"),
    ).toBeUndefined();
  });
  it("only selects a recent project under the release point, cancelling outside the rows", () => {
    expect(launcherChoice(2, -1, 260, 3)).toBe(-1);
    expect(launcherChoice(12, 20, 260, 3)).toBe(0);
    expect(launcherChoice(12, 64, 260, 3)).toBe(1);
    expect(launcherChoice(12, 128, 260, 3)).toBe(2);
    expect(launcherChoice(12, 180, 260, 3)).toBe(-1);
    expect(launcherChoice(270, 16, 260, 3)).toBe(-1);
    expect(launcherChoice(12, 16, 260, 0)).toBe(-1);
  });
});
