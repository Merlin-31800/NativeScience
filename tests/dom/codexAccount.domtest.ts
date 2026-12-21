import { describe, expect, it } from "vitest";
import {
  makeCodexProvider,
  normalizeDesktopConfig,
} from "../../src/shared/modelSettings";
import {
  configuredProviders,
  selectAvailableModelGroups,
} from "../../src/shared/modelAvailability";
import { findActiveModelAndProvider } from "../../src/shared/models";
import type { ModelProvider } from "../../src/shared/types";

const models = [{ id: "shared-name", name: "One", enabled: true }];
const account = { ...makeCodexProvider(), enabled: true, models };
const api: ModelProvider = {
  ...account,
  id: "other",
  apiFormat: "responses",
  baseURL: "https://example.invalid",
  apiKey: "fixture-only",
};

describe("ChatGPT account model selection", () => {
  it("keeps the preset off until a model is enabled and needs no HTTP fields", () => {
    expect(configuredProviders([makeCodexProvider()])).toEqual([]);
    expect(selectAvailableModelGroups([account])).toEqual([
      { provider: account, models },
    ]);
    expect(
      configuredProviders([
        { ...account, id: "other" },
        { ...api, id: "codex" },
      ]),
    ).toEqual([]);
  });
  it("drops stale HTTP credentials and preserves unrelated providers", () => {
    const c = normalizeDesktopConfig({
      activeProviderId: "codex",
      providers: [api, { ...account, apiKey: "stale", baseURL: api.baseURL }],
    });
    expect(c).toMatchObject({
      model: "shared-name",
      providerType: "codex",
      apiKey: "",
      baseURL: "",
      providers: [api, account],
    });
    expect(normalizeDesktopConfig(c)).toEqual(c);
  });
  it("does not send a disabled, missing, duplicate or removed model to another provider", () => {
    const off = { ...account, enabled: false };
    for (const list of [[api], [api, off], [account, account, api]]) {
      expect(
        findActiveModelAndProvider(list, "shared-name", "codex"),
      ).toBeUndefined();
      expect(
        normalizeDesktopConfig({
          providers: list,
          activeProviderId: "codex",
          model: "shared-name",
        }).apiKey,
      ).toBe("");
    }
    expect(
      findActiveModelAndProvider([api, account], "missing", "codex"),
    ).toBeUndefined();
    expect(
      findActiveModelAndProvider([account], "shared-name", "other"),
    ).toBeUndefined();
    expect(
      findActiveModelAndProvider([api, account], "shared-name", "codex")
        ?.provider.id,
    ).toBe("codex");
  });
  it("hides unavailable accounts and invalid models from the picker", () => {
    expect(
      selectAvailableModelGroups([account], {
        checkedAt: 1,
        providers: [
          {
            providerId: "codex",
            status: "unauthorized",
            models: [],
            checkedAt: 1,
          },
        ],
      }),
    ).toEqual([]);
  });
});
