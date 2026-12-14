/**
 * Tests for general settings endpoints.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const mockConfig = {
  server: { host: "127.0.0.1", port: 8080, proxy_api_key: null as string | null },
  tls: { proxy_url: null as string | null, force_http11: false },
  model: {
    default: "gpt-5.4",
    image_host_model: "gpt-5.5",
    default_reasoning_effort: null as string | null,
    aliases: {} as Record<string, string>,
    disabled_models: [] as string[],
    custom_models: [] as Array<string | { id: string }>,
    inject_desktop_context: false,
    suppress_desktop_directives: true,
    allow_client_system_prompt_strategy: false,
    system_prompt_strategy: "instructions",
  },
  quota: {
    refresh_interval_minutes: 5,
    warning_thresholds: { primary: [80, 90], secondary: [80, 90] },
    skip_exhausted: true,
  },
  auth: {
    rotation_strategy: "least_used",
    refresh_enabled: true,
    refresh_margin_seconds: 300,
    refresh_concurrency: 2,
    max_concurrent_per_account: 3 as number | null,
    request_interval_ms: 50 as number | null,
  },
  update: { auto_update: true, auto_download: false, show_update_dialog: false, allow_prerelease: false },
  logs: { enabled: false, capacity: 2000, capture_body: false, llm_only: true },
  usage_stats: {
    history_retention_days: null as number | null,
    credits_per_usd: 25,
  },
};

vi.mock("@src/config.js", () => ({
  getConfig: vi.fn(() => mockConfig),
  reloadAllConfigs: vi.fn(),
  getLocalConfigPath: vi.fn(() => "/tmp/test/local.yaml"),
  ROTATION_STRATEGIES: ["least_used", "round_robin", "sticky"],
}));

vi.mock("@src/paths.js", () => ({
  getConfigDir: vi.fn(() => "/tmp/test-config"),
  getPublicDir: vi.fn(() => "/tmp/test-public"),
  getDesktopPublicDir: vi.fn(() => "/tmp/test-desktop"),
  getDataDir: vi.fn(() => "/tmp/test-data"),
  getBinDir: vi.fn(() => "/tmp/test-bin"),
  isEmbedded: vi.fn(() => false),
}));

const mockLogStore = vi.hoisted(() => ({
  setState: vi.fn(),
}));

vi.mock("@src/utils/yaml-mutate.js", () => ({
  mutateYaml: vi.fn(),
}));

vi.mock("@src/logs/store.js", () => ({
  logStore: mockLogStore,
}));

vi.mock("@src/tls/transport.js", () => ({
  getTransport: vi.fn(),
  getTransportInfo: vi.fn(() => ({})),
}));

vi.mock("@src/fingerprint/manager.js", () => ({
  buildHeaders: vi.fn(() => ({})),
}));

vi.mock("@src/update-checker.js", () => ({
  getUpdateState: vi.fn(() => ({})),
  checkForUpdate: vi.fn(),
  isUpdateInProgress: vi.fn(() => false),
}));

vi.mock("@src/self-update.js", () => ({
  getProxyInfo: vi.fn(() => ({})),
  canSelfUpdate: vi.fn(() => false),
  checkProxySelfUpdate: vi.fn(),
  applyProxySelfUpdate: vi.fn(),
  isProxyUpdateInProgress: vi.fn(() => false),
  getCachedProxyUpdateResult: vi.fn(() => null),
  getDeployMode: vi.fn(() => "git"),
}));

vi.mock("@hono/node-server/serve-static", () => ({
  serveStatic: vi.fn(() => vi.fn()),
}));

vi.mock("@hono/node-server/conninfo", () => ({
  getConnInfo: vi.fn(() => ({ remote: { address: "127.0.0.1" } })),
}));

vi.mock("@src/models/routable-model-resolver.js", () => ({
  IMAGE_HOST_MODEL_CLIENT_ID: "gpt-image-2",
  isImageHostModelClientId: (input: string) => input.trim().toLowerCase() === "gpt-image-2",
  resolveRoutableCodexHostModel: (input: string) => {
    const trimmed = input.trim();
    if (!trimmed || trimmed.toLowerCase() === "gpt-image-2") return null;
    return ["gpt-5.4", "gpt-5.5"].includes(trimmed) ? trimmed : null;
  },
  getRoutableCodexHostModelAllowedModels: () => ["gpt-5.4", "gpt-5.5"],
}));

import { createWebRoutes } from "@src/routes/web.js";
import { mutateYaml } from "@src/utils/yaml-mutate.js";
import { reloadAllConfigs } from "@src/config.js";

const mockPool = {
  getAll: vi.fn(() => []),
  acquire: vi.fn(),
  release: vi.fn(),
} as unknown as Parameters<typeof createWebRoutes>[0];

const mockUsageStats = {} as unknown as Parameters<typeof createWebRoutes>[1];

function makeApp() {
  return createWebRoutes(mockPool, mockUsageStats);
}

describe("GET /admin/general-settings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig.logs.llm_only = true;
    mockConfig.usage_stats.history_retention_days = null;
    mockConfig.usage_stats.credits_per_usd = 25;
    mockConfig.model.allow_client_system_prompt_strategy = false;
    mockConfig.model.system_prompt_strategy = "instructions";
    mockConfig.model.default = "gpt-5.4";
    mockConfig.model.image_host_model = "gpt-5.5";
    mockConfig.model.disabled_models = [];
  });

  it("returns current values including logs_llm_only and credits_per_usd", async () => {
    mockConfig.usage_stats.credits_per_usd = 40;
    const app = makeApp();
    const res = await app.request("/admin/general-settings");
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data).toMatchObject({
      port: 8080,
      proxy_url: null,
      force_http11: false,
      allow_client_system_prompt_strategy: false,
      system_prompt_strategy: "instructions",
      default_model: "gpt-5.4",
      image_host_model: "gpt-5.5",
      model_aliases: {},
      disabled_models: [],
      refresh_enabled: true,
      auto_update: true,
      auto_download: false,
      show_update_dialog: false,
      allow_prerelease: false,
      logs_enabled: false,
      logs_capacity: 2000,
      logs_capture_body: false,
      logs_llm_only: true,
      usage_history_retention_days: null,
      credits_per_usd: 40,
    });
  });
});

describe("POST /admin/general-settings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig.logs.llm_only = true;
    mockConfig.usage_stats.history_retention_days = null;
    mockConfig.usage_stats.credits_per_usd = 25;
    mockConfig.model.allow_client_system_prompt_strategy = false;
    mockConfig.model.system_prompt_strategy = "instructions";
    mockConfig.model.default = "gpt-5.4";
    mockConfig.model.image_host_model = "gpt-5.5";
    mockConfig.model.disabled_models = [];
  });

  it("persists a routable image_host_model without requiring restart", async () => {
    const app = makeApp();
    const res = await app.request("/admin/general-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ image_host_model: "gpt-5.4" }),
    });

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.restart_required).toBe(false);
    expect(data.image_host_model).toBe("gpt-5.4");
    const mutate = vi.mocked(mutateYaml).mock.calls[0]?.[1];
    const localConfig: Record<string, unknown> = {};
    mutate?.(localConfig);
    expect(localConfig).toEqual({ model: { image_host_model: "gpt-5.4" } });
  });

  it("rejects gpt-image-2 as image_host_model, case-insensitively", async () => {
    const app = makeApp();
    const res = await app.request("/admin/general-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ image_host_model: "GPT-Image-2" }),
    });

    expect(res.status).toBe(400);
    expect(mutateYaml).not.toHaveBeenCalled();
  });

  it("rejects an unroutable image_host_model", async () => {
    const app = makeApp();
    const res = await app.request("/admin/general-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ image_host_model: "not-a-real-model" }),
    });

    expect(res.status).toBe(400);
    expect(mutateYaml).not.toHaveBeenCalled();
  });

  it("persists a normalized disabled_models list without requiring restart", async () => {
    const app = makeApp();
    const res = await app.request("/admin/general-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ disabled_models: [" gpt-6-astra ", "GPT-6-ASTRA", ""] }),
    });

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.restart_required).toBe(false);
    const mutate = vi.mocked(mutateYaml).mock.calls[0]?.[1];
    const localConfig: Record<string, unknown> = {};
    mutate?.(localConfig);
    expect(localConfig).toEqual({ model: { disabled_models: ["gpt-6-astra"] } });
  });

  it("rejects a disabled_models value that is not an array of strings", async () => {
    const app = makeApp();
    for (const disabled_models of ["gpt-6-astra", [1, 2], null]) {
      const res = await app.request("/admin/general-settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ disabled_models }),
      });
      expect(res.status).toBe(400);
    }
    expect(mutateYaml).not.toHaveBeenCalled();
  });

  it("refuses to disable the current default or image host model", async () => {
    const app = makeApp();
    for (const model of ["gpt-5.4", "gpt-5.5"]) {
      const res = await app.request("/admin/general-settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ disabled_models: [model] }),
      });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toContain(`disabled model ${model}`);
    }
    expect(mutateYaml).not.toHaveBeenCalled();
  });

  it("allows disabling the old default when the same request moves the default away", async () => {
    mockConfig.model.default = "gpt-6-astra";
    const app = makeApp();
    const res = await app.request("/admin/general-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ default_model: "gpt-5.4", disabled_models: ["gpt-6-astra"] }),
    });

    expect(res.status).toBe(200);
    expect(mutateYaml).toHaveBeenCalledOnce();
  });

  it("refuses to set default_model or image_host_model to an already disabled model", async () => {
    mockConfig.model.disabled_models = ["gpt-5.4"];
    const app = makeApp();
    for (const body of [{ default_model: "gpt-5.4" }, { default_model: "gpt-5.4-high" }, { image_host_model: "gpt-5.4" }]) {
      const res = await app.request("/admin/general-settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(400);
    }
    expect(mutateYaml).not.toHaveBeenCalled();
  });

  it("rejects a non-string image_host_model", async () => {
    const app = makeApp();
    const res = await app.request("/admin/general-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ image_host_model: 12345 }),
    });

    expect(res.status).toBe(400);
    expect(mutateYaml).not.toHaveBeenCalled();
  });

  it("persists logs_llm_only without requiring restart", async () => {
    const app = makeApp();
    const res = await app.request("/admin/general-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ logs_llm_only: false }),
    });

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.restart_required).toBe(false);
    expect(mutateYaml).toHaveBeenCalledOnce();
    expect(reloadAllConfigs).toHaveBeenCalledOnce();
  });

  it("persists show_update_dialog without requiring restart", async () => {
    const app = makeApp();
    const res = await app.request("/admin/general-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ show_update_dialog: true }),
    });

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.restart_required).toBe(false);
    expect(mutateYaml).toHaveBeenCalledOnce();
    expect(reloadAllConfigs).toHaveBeenCalledOnce();
    const mutate = vi.mocked(mutateYaml).mock.calls[0]?.[1];
    const localConfig: Record<string, unknown> = {};
    mutate?.(localConfig);
    expect(localConfig).toEqual({
      update: { show_update_dialog: true },
    });
  });

  it("persists allow_prerelease without requiring restart", async () => {
    const app = makeApp();
    const res = await app.request("/admin/general-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ allow_prerelease: true }),
    });

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.restart_required).toBe(false);
    expect(mutateYaml).toHaveBeenCalledOnce();
    expect(reloadAllConfigs).toHaveBeenCalledOnce();
    const mutate = vi.mocked(mutateYaml).mock.calls[0]?.[1];
    const localConfig: Record<string, unknown> = {};
    mutate?.(localConfig);
    expect(localConfig).toEqual({
      update: { allow_prerelease: true },
    });
  });

  it("rejects system prompt strategy updates while the client switch is disabled", async () => {
    const app = makeApp();
    const res = await app.request("/admin/general-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ system_prompt_strategy: "developer_inline" }),
    });

    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toContain("allow_client_system_prompt_strategy");
    expect(mutateYaml).not.toHaveBeenCalled();
    expect(reloadAllConfigs).not.toHaveBeenCalled();
  });

  it("persists enabling the client switch and changing system prompt strategy in the same request", async () => {
    const app = makeApp();
    const res = await app.request("/admin/general-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        allow_client_system_prompt_strategy: true,
        system_prompt_strategy: "developer_inline",
      }),
    });

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.restart_required).toBe(false);
    expect(mutateYaml).toHaveBeenCalledOnce();
    expect(reloadAllConfigs).toHaveBeenCalledOnce();
    const mutate = vi.mocked(mutateYaml).mock.calls[0]?.[1];
    const localConfig: Record<string, unknown> = {};
    mutate?.(localConfig);
    expect(localConfig).toEqual({
      model: {
        allow_client_system_prompt_strategy: true,
        system_prompt_strategy: "developer_inline",
      },
    });
  });

  it("rejects disabling the client switch and changing system prompt strategy to non-default in the same request", async () => {
    mockConfig.model.allow_client_system_prompt_strategy = true;
    const app = makeApp();
    const res = await app.request("/admin/general-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        allow_client_system_prompt_strategy: false,
        system_prompt_strategy: "developer_inline",
      }),
    });

    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toContain("allow_client_system_prompt_strategy");
    expect(mutateYaml).not.toHaveBeenCalled();
    expect(reloadAllConfigs).not.toHaveBeenCalled();
  });

  it("allows disabling the client switch and resetting system prompt strategy to instructions in the same request", async () => {
    mockConfig.model.allow_client_system_prompt_strategy = true;
    const app = makeApp();
    const res = await app.request("/admin/general-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        allow_client_system_prompt_strategy: false,
        system_prompt_strategy: "instructions",
      }),
    });

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(mutateYaml).toHaveBeenCalledOnce();
    expect(reloadAllConfigs).toHaveBeenCalledOnce();
  });

  it("rejects invalid system prompt strategy", async () => {
    mockConfig.model.allow_client_system_prompt_strategy = true;
    const app = makeApp();
    const res = await app.request("/admin/general-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ system_prompt_strategy: "invalid" }),
    });

    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toContain("system_prompt_strategy");
    expect(mutateYaml).not.toHaveBeenCalled();
    expect(reloadAllConfigs).not.toHaveBeenCalled();
  });

  it.each(["instructions", "developer_inline", "system_inline"])("persists system prompt strategy %s when the persisted client switch is enabled", async (strategy) => {
    mockConfig.model.allow_client_system_prompt_strategy = true;
    const app = makeApp();
    const res = await app.request("/admin/general-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ system_prompt_strategy: strategy }),
    });

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.restart_required).toBe(false);
    expect(mutateYaml).toHaveBeenCalledOnce();
    expect(reloadAllConfigs).toHaveBeenCalledOnce();
    const mutate = vi.mocked(mutateYaml).mock.calls[0]?.[1];
    const localConfig: Record<string, unknown> = {};
    mutate?.(localConfig);
    expect(localConfig).toEqual({
      model: { system_prompt_strategy: strategy },
    });
  });

  it.each([true, false])("persists client system prompt strategy switch %s by itself", async (enabled) => {
    mockConfig.model.allow_client_system_prompt_strategy = !enabled;
    const app = makeApp();
    const res = await app.request("/admin/general-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ allow_client_system_prompt_strategy: enabled }),
    });

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.restart_required).toBe(false);
    expect(mutateYaml).toHaveBeenCalledOnce();
    expect(reloadAllConfigs).toHaveBeenCalledOnce();
    const mutate = vi.mocked(mutateYaml).mock.calls[0]?.[1];
    const localConfig: Record<string, unknown> = {};
    mutate?.(localConfig);
    expect(localConfig).toEqual({
      model: { allow_client_system_prompt_strategy: enabled },
    });
  });

  it("persists custom model aliases into local model aliases", async () => {
    const app = makeApp();
    const res = await app.request("/admin/general-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model_aliases: {
          "sonnet-local": "gpt-5.4",
          "openai-fast": "openai:gpt-4o",
        },
      }),
    });

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.restart_required).toBe(false);
    expect(mutateYaml).toHaveBeenCalledOnce();
    expect(reloadAllConfigs).toHaveBeenCalledOnce();
    const mutate = vi.mocked(mutateYaml).mock.calls[0]?.[1];
    const localConfig: Record<string, unknown> = {};
    mutate?.(localConfig);
    expect(localConfig).toEqual({
      model: {
        aliases: {
          "sonnet-local": "gpt-5.4",
          "openai-fast": "openai:gpt-4o",
        },
      },
    });
  });

  it("rejects empty custom model alias names", async () => {
    const app = makeApp();
    const res = await app.request("/admin/general-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model_aliases: { "  ": "gpt-5.4" } }),
    });

    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toContain("model_aliases");
  });

  it("persists finite usage history retention without requiring restart", async () => {
    const app = makeApp();
    const res = await app.request("/admin/general-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ usage_history_retention_days: 30 }),
    });

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.restart_required).toBe(false);
    expect(mutateYaml).toHaveBeenCalledOnce();
    const mutate = vi.mocked(mutateYaml).mock.calls[0]?.[1];
    const localConfig: Record<string, unknown> = {};
    mutate?.(localConfig);
    expect(localConfig).toEqual({
      usage_stats: { history_retention_days: 30 },
    });
  });

  it("persists unlimited usage history retention as null", async () => {
    const app = makeApp();
    const res = await app.request("/admin/general-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ usage_history_retention_days: null }),
    });

    expect(res.status).toBe(200);
    expect(mutateYaml).toHaveBeenCalledOnce();
    const mutate = vi.mocked(mutateYaml).mock.calls[0]?.[1];
    const localConfig: Record<string, unknown> = {};
    mutate?.(localConfig);
    expect(localConfig).toEqual({
      usage_stats: { history_retention_days: null },
    });
  });

  it("persists dashboard credit USD conversion rate without requiring restart", async () => {
    const app = makeApp();
    const res = await app.request("/admin/general-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ credits_per_usd: 40 }),
    });

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.restart_required).toBe(false);
    expect(mutateYaml).toHaveBeenCalledOnce();
    const mutate = vi.mocked(mutateYaml).mock.calls[0]?.[1];
    const localConfig: Record<string, unknown> = {};
    mutate?.(localConfig);
    expect(localConfig).toEqual({
      usage_stats: { credits_per_usd: 40 },
    });
  });

  it("rejects invalid dashboard credit USD conversion rate", async () => {
    const app = makeApp();
    const res = await app.request("/admin/general-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ credits_per_usd: -1 }),
    });

    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toContain("credits_per_usd");
  });

  it("rejects invalid usage history retention", async () => {
    const app = makeApp();
    const res = await app.request("/admin/general-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ usage_history_retention_days: 0 }),
    });

    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toContain("usage_history_retention_days");
  });

  it("syncs log store when logs_enabled changes", async () => {
    const app = makeApp();
    const res = await app.request("/admin/general-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ logs_enabled: true }),
    });

    expect(res.status).toBe(200);
    expect(mockLogStore.setState).toHaveBeenCalledWith({ enabled: true });
  });
});


describe("LAN access settings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig.server.host = "127.0.0.1";
    mockConfig.server.proxy_api_key = "strong-test-key";
  });
  const post = (body: unknown) => makeApp().request("/admin/general-settings", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  it("separates saved host from actual running listener", async () => {
    mockConfig.server.host = "0.0.0.0";
    const runtime = { host: "127.0.0.1", port: 49152 };
    const app = createWebRoutes(mockPool, mockUsageStats, undefined, undefined, () => runtime);
    const data = await (await app.request("/admin/general-settings")).json();
    expect(data).toMatchObject({ host: "0.0.0.0", lan_access: true, lan_runtime: runtime });
    expect(Array.isArray(data.lan_ipv4_addresses)).toBe(true);
  });
  it.each([true, false])("persists LAN access %s without overwriting other fields", async (enabled) => {
    const res = await post({ lan_access: enabled });
    expect(res.status).toBe(200);
    const mutate = vi.mocked(mutateYaml).mock.calls[0][1];
    const yaml = { server: { port: 8080, trust_proxy: false }, other: 123 };
    mutate(yaml);
    expect(yaml).toEqual({ server: { port: 8080, trust_proxy: false, host: enabled ? "0.0.0.0" : "127.0.0.1" }, other: 123 });
    expect((await res.json()).restart_required).toBe(enabled);
  });
  it.each([null, "", "  ", "pwd", " pwd "])("rejects enabling with weak key %s", async (key) => {
    mockConfig.server.proxy_api_key = key;
    expect((await post({ lan_access: true })).status).toBe(400);
    expect(mutateYaml).not.toHaveBeenCalled();
  });
  it.each([null, "true", 1])("rejects non-boolean %s", async (value) => {
    expect((await post({ lan_access: value })).status).toBe(400);
    expect(mutateYaml).not.toHaveBeenCalled();
  });
  it("preserves custom hosts on unrelated saves", async () => {
    mockConfig.server.host = "192.168.1.20";
    expect((await (await makeApp().request("/admin/general-settings")).json()).host).toBe("192.168.1.20");
    await post({ port: 8090 });
    const yaml = { server: { host: "192.168.1.20" } };
    vi.mocked(mutateYaml).mock.calls[0][1](yaml);
    expect(yaml.server.host).toBe("192.168.1.20");
  });
  it("does not report success when persistence fails", async () => {
    vi.mocked(mutateYaml).mockImplementationOnce(() => { throw new Error("disk full"); });
    expect((await post({ lan_access: true })).status).toBe(500);
  });
  it("keeps pending restart when saving unrelated fields", async () => {
    mockConfig.server.host = "0.0.0.0";
    const app = createWebRoutes(mockPool, mockUsageStats, undefined, undefined, () => ({ host: "127.0.0.1", port: 8080 }));
    const res = await app.request("/admin/general-settings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ port: 8080 }) });
    expect((await res.json()).restart_required).toBe(true);
  });
  it.each([null, "", "  ", "pwd", " pwd "])("rejects setting weak key %s in POST /admin/settings when LAN access is active", async (key) => {
    mockConfig.server.host = "0.0.0.0";
    const res = await makeApp().request("/admin/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ proxy_api_key: key }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("LAN access");
    expect(mutateYaml).not.toHaveBeenCalled();
  });
  it("rejects setting weak key in POST /admin/settings when runtime host is 0.0.0.0", async () => {
    mockConfig.server.host = "127.0.0.1";
    const app = createWebRoutes(mockPool, mockUsageStats, undefined, undefined, () => ({ host: "0.0.0.0", port: 8080 }));
    const res = await app.request("/admin/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ proxy_api_key: "pwd" }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("LAN access");
    expect(mutateYaml).not.toHaveBeenCalled();
  });

  it.each(["max", "ultra", "persistent"])("accepts default_reasoning_effort %s in POST /admin/general-settings", async (effort) => {
    const res = await makeApp().request("/admin/general-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ default_reasoning_effort: effort }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
    const mutate = vi.mocked(mutateYaml).mock.calls[0]?.[1];
    const localConfig: Record<string, unknown> = {};
    mutate?.(localConfig);
    expect(localConfig).toEqual({ model: { default_reasoning_effort: effort } });
  });

  it("rejects unknown default_reasoning_effort in POST /admin/general-settings", async () => {
    const res = await makeApp().request("/admin/general-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ default_reasoning_effort: "banana" }),
    });
    expect(res.status).toBe(400);
    expect(mutateYaml).not.toHaveBeenCalled();
  });
});
