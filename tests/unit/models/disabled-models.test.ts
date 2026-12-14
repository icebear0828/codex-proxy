/**
 * Tests for the global model disable list (`model.disabled_models`): request
 * matching, the shared route model gate, and model listing visibility.
 *
 * Uses the real ModelStore (mocked fs/paths/config) so alias, suffix and
 * default-model resolution behave exactly as they do on the request path.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Context } from "hono";

const mockConfig = {
  model: {
    default: "gpt-6.3-astra",
    aliases: {} as Record<string, string>,
    custom_models: [] as Array<string | { id: string }>,
    disabled_models: [] as string[],
  },
  server: { proxy_api_key: null as string | null },
};

vi.mock("@src/config.js", () => ({
  getConfig: vi.fn(() => mockConfig),
}));

vi.mock("@src/paths.js", () => ({
  getConfigDir: vi.fn(() => "/tmp/test-disabled-models-config"),
  getDataDir: vi.fn(() => "/tmp/test-disabled-models-data"),
}));

vi.mock("@src/models/model-fetcher.js", () => ({
  triggerImmediateRefresh: vi.fn(),
}));

const FIXTURE_YAML = `
models:
  - id: gpt-6-astra
    displayName: GPT-6 Astra
    description: Previous astra
    isDefault: false
    supportedReasoningEfforts:
      - { reasoningEffort: medium, description: "Medium" }
    defaultReasoningEffort: medium
    inputModalities: [text]
    supportsPersonality: false
    upgrade: null
  - id: gpt-6.3-astra
    displayName: GPT-6.3 Astra
    description: Current astra
    isDefault: true
    supportedReasoningEfforts:
      - { reasoningEffort: medium, description: "Medium" }
    defaultReasoningEffort: medium
    inputModalities: [text]
    supportsPersonality: false
    upgrade: null
`;

vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs")>();
  return {
    ...actual,
    readFileSync: vi.fn((path: string) => (typeof path === "string" && path.includes("models.yaml") ? FIXTURE_YAML : "")),
    existsSync: vi.fn(() => false),
    writeFile: vi.fn((_p: string, _d: string, _e: string, cb: (err: Error | null) => void) => cb(null)),
    mkdirSync: vi.fn(),
  };
});

import { loadStaticModels, resetModelStoreForTesting } from "@src/models/model-store.js";
import {
  findDisabledModel,
  formatDisabledModelMessage,
  isModelIdDisabled,
  normalizeDisabledModels,
} from "@src/models/disabled-models.js";
import { validateClientKeyModel } from "@src/routes/shared/proxy-handler-utils.js";
import { createModelRoutes } from "@src/routes/models.js";

function fakeContext(vars: Record<string, unknown>): Context {
  return { get: (key: string) => vars[key] } as unknown as Context;
}

describe("disabled models", () => {
  beforeEach(() => {
    mockConfig.model.default = "gpt-6.3-astra";
    mockConfig.model.aliases = {};
    mockConfig.model.disabled_models = [];
    resetModelStoreForTesting();
    loadStaticModels();
  });

  describe("findDisabledModel", () => {
    it("allows everything when the list is empty", () => {
      expect(findDisabledModel("gpt-6-astra")).toBeNull();
      expect(findDisabledModel("codex")).toBeNull();
    });

    it("matches the exact id case-insensitively", () => {
      mockConfig.model.disabled_models = ["gpt-6-astra"];
      expect(findDisabledModel("gpt-6-astra")).toBe("gpt-6-astra");
      expect(findDisabledModel("  GPT-6-Astra ")).toBe("GPT-6-Astra");
    });

    it("matches effort and service-tier suffixed names", () => {
      mockConfig.model.disabled_models = ["gpt-6-astra"];
      expect(findDisabledModel("gpt-6-astra-high")).toBe("gpt-6-astra");
      expect(findDisabledModel("gpt-6-astra-fast")).toBe("gpt-6-astra");
      expect(findDisabledModel("gpt-6-astra-xhigh-fast")).toBe("gpt-6-astra");
    });

    it("matches the built-in gpt-6 alias and configured aliases", () => {
      mockConfig.model.disabled_models = ["gpt-6-astra"];
      mockConfig.model.aliases = { "my-astra": "gpt-6-astra" };
      resetModelStoreForTesting();
      loadStaticModels();
      expect(findDisabledModel("gpt-6")).toBe("gpt-6-astra");
      expect(findDisabledModel("my-astra")).toBe("gpt-6-astra");
      expect(findDisabledModel("my-astra-high")).toBe("gpt-6-astra");
    });

    it("does not match neighbouring model ids", () => {
      mockConfig.model.disabled_models = ["gpt-6-astra"];
      expect(findDisabledModel("gpt-6.3-astra")).toBeNull();
      expect(findDisabledModel("gpt-6.3-astra-high")).toBeNull();
      expect(findDisabledModel("gpt-6-astra-aeon")).toBeNull();
    });

    it("blocks the codex sentinel only when the default model is disabled", () => {
      mockConfig.model.disabled_models = ["gpt-6-astra"];
      expect(findDisabledModel("codex")).toBeNull();
      mockConfig.model.default = "gpt-6-astra";
      expect(findDisabledModel("codex")).toBe("gpt-6-astra");
      expect(findDisabledModel("codex-high")).toBe("gpt-6-astra");
    });

    it("never falls back to the default model for unrecognised names", () => {
      mockConfig.model.disabled_models = ["gpt-6-astra"];
      mockConfig.model.default = "gpt-6-astra";
      expect(findDisabledModel("claude-sonnet-4")).toBeNull();
      expect(findDisabledModel("gemini-2.5-pro")).toBeNull();
    });

    it("checks an explicit list instead of the configured one", () => {
      expect(findDisabledModel("gpt-6-astra", ["gpt-6-astra"])).toBe("gpt-6-astra");
      mockConfig.model.disabled_models = ["gpt-6-astra"];
      expect(findDisabledModel("gpt-6-astra", [])).toBeNull();
    });
  });

  it("normalizes the list: trims, drops empties, de-duplicates case-insensitively", () => {
    expect(normalizeDisabledModels([" gpt-6-astra ", "", "GPT-6-ASTRA", "gpt-6-luna"])).toEqual([
      "gpt-6-astra",
      "gpt-6-luna",
    ]);
    expect(normalizeDisabledModels(undefined)).toEqual([]);
  });

  it("isModelIdDisabled is an exact (case-insensitive) id check", () => {
    mockConfig.model.disabled_models = ["gpt-6-astra"];
    expect(isModelIdDisabled("gpt-6-astra")).toBe(true);
    expect(isModelIdDisabled("GPT-6-ASTRA")).toBe(true);
    expect(isModelIdDisabled("gpt-6")).toBe(false);
    expect(isModelIdDisabled("gpt-6.3-astra")).toBe(false);
  });

  it("formats messages for direct and resolved names", () => {
    expect(formatDisabledModelMessage("gpt-6-astra", "gpt-6-astra")).toBe(
      "Model 'gpt-6-astra' is disabled on this proxy",
    );
    expect(formatDisabledModelMessage("gpt-6", "gpt-6-astra")).toBe(
      "Model 'gpt-6' resolves to 'gpt-6-astra', which is disabled on this proxy",
    );
  });

  describe("validateClientKeyModel", () => {
    it("refuses a disabled model for master-key callers too", () => {
      mockConfig.model.disabled_models = ["gpt-6-astra"];
      const result = validateClientKeyModel(fakeContext({ authRole: "master" }), "gpt-6-astra-high");
      expect(result).toEqual({
        allowed: false,
        message: "Model 'gpt-6-astra-high' resolves to 'gpt-6-astra', which is disabled on this proxy",
      });
    });

    it("refuses a disabled model even when the client key allow-list includes it", () => {
      mockConfig.model.disabled_models = ["gpt-6-astra"];
      const ctx = fakeContext({
        authRole: "client_key",
        clientKey: { allowed_models: ["gpt-6-astra"] },
      });
      expect(validateClientKeyModel(ctx, "gpt-6-astra").allowed).toBe(false);
    });

    it("still applies the client key allow-list to enabled models", () => {
      mockConfig.model.disabled_models = ["gpt-6-astra"];
      const ctx = fakeContext({
        authRole: "client_key",
        clientKey: { allowed_models: ["gpt-6-luna"] },
      });
      expect(validateClientKeyModel(ctx, "gpt-6.3-astra")).toEqual({
        allowed: false,
        message: "Model 'gpt-6.3-astra' is not in the allowed model list for this client key",
      });
      expect(validateClientKeyModel(fakeContext({ authRole: "master" }), "gpt-6.3-astra")).toEqual({ allowed: true });
    });
  });

  describe("model listings", () => {
    it("hides disabled models from /v1/models, the catalog, and the Codex catalog", async () => {
      mockConfig.model.disabled_models = ["gpt-6-astra"];
      const app = createModelRoutes();

      const list = (await (await app.request("/v1/models")).json()) as { data: Array<{ id: string }> };
      expect(list.data.map((m) => m.id)).toContain("gpt-6.3-astra");
      expect(list.data.map((m) => m.id)).not.toContain("gpt-6-astra");

      const catalog = (await (await app.request("/v1/models/catalog")).json()) as Array<{ id: string }>;
      expect(catalog.map((m) => m.id)).not.toContain("gpt-6-astra");

      const codex = (await (await app.request("/v1/models?client_version=0.160.0")).json()) as {
        models: Array<{ slug: string }>;
      };
      expect(codex.models.map((m) => m.slug)).toContain("gpt-6.3-astra");
      expect(codex.models.map((m) => m.slug)).not.toContain("gpt-6-astra");
    });

    it("returns 404 for a disabled model id", async () => {
      mockConfig.model.disabled_models = ["gpt-6-astra"];
      const app = createModelRoutes();
      expect((await app.request("/v1/models/gpt-6-astra")).status).toBe(404);
      expect((await app.request("/v1/models/gpt-6.3-astra")).status).toBe(200);
    });

    it("lists every model when nothing is disabled", async () => {
      const app = createModelRoutes();
      const list = (await (await app.request("/v1/models")).json()) as { data: Array<{ id: string }> };
      expect(list.data.map((m) => m.id)).toEqual(expect.arrayContaining(["gpt-6-astra", "gpt-6.3-astra"]));
    });
  });
});
