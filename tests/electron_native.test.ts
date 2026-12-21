import { describe, expect, it } from "bun:test";
import { ensureCompatibleNative } from "../scripts/ensure-electron-native.mjs";
describe("Electron native dependency release gate", () => {
  it("repairs a Node ABI binary and verifies the resulting Electron ABI before allowing the build", () => {
    let fixed = false,
      repairs = 0;
    const result = ensureCompatibleNative({
      probe: () =>
        fixed
          ? { ok: true, abi: "132" }
          : { ok: false, error: "NODE_MODULE_VERSION 137 instead of 132" },
      repair: () => {
        repairs++;
        fixed = true;
      },
    });
    expect(result.repaired).toBe(true);
    expect(result.abi).toBe("132");
    expect(repairs).toBe(1);
  });
  it("fails closed if rebuilding does not fix the real load failure", () => {
    expect(() =>
      ensureCompatibleNative({
        probe: () => ({ ok: false, error: "locked/incompatible binary" }),
        repair: () => {},
      }),
    ).toThrow("Build stopped");
  });
  it("check-only reports failures without rewriting native dependencies", () => {
    let repairs = 0;
    expect(() =>
      ensureCompatibleNative({
        checkOnly: true,
        probe: () => ({ ok: false, error: "wrong ABI" }),
        repair: () => {
          repairs++;
        },
      }),
    ).toThrow("compatibility check failed");
    expect(repairs).toBe(0);
  });
});
