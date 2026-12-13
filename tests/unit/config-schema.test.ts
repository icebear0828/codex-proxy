/**
 * Unit tests for config-schema.ts — Zod schema validation and defaults.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import yaml from "js-yaml";
import {
  ConfigSchema,
  FingerprintSchema,
  ROTATION_STRATEGIES,
} from "@src/config-schema.js";
import {
  DEFAULT_POLICY_ERROR_CODES,
  DEFAULT_POLICY_MESSAGE_PATTERNS,
  DEFAULT_POLICY_STATUS_CODES,
} from "@src/proxy/policy-rejection.js";
import { DEFAULT_QUARANTINE_TTL_SECONDS } from "@src/proxy/conversation-quarantine.js";

describe("ROTATION_STRATEGIES", () => {
  it("contains expected values", () => {
    expect(ROTATION_STRATEGIES).toEqual(["least_used", "round_robin", "sticky"]);
  });
});

describe("ConfigSchema", () => {
  it("parses minimal input with all defaults", () => {
    // All top-level required keys with empty objects
    const result = ConfigSchema.parse({
      api: {},
      client: {},
      model: {},
      auth: {},
      server: {},
      session: {},
    });

    expect(result.api.base_url).toBe("https://chatgpt.com/backend-api");
    expect(result.api.timeout_seconds).toBe(60);
    expect(result.server.port).toBe(8080);
    expect(result.server.host).toBe("127.0.0.1");
    expect(result.server.proxy_api_key).toBeNull();
    expect(result.server.cors_allow_null_origin).toBe(false);
    expect(result.auth.rotation_strategy).toBe("least_used");
    expect(result.auth.refresh_concurrency).toBe(2);
    expect(result.auth.max_concurrent_per_account).toBe(3);
    expect(result.auth.request_interval_ms).toBe(50);
    expect(result.model.default).toBe("gpt-6.3-astra");
    expect(result.model.image_host_model).toBe("gpt-6.2-sol");
    expect(result.model.official_catalog_sync).toBe(true);
    expect(result.model.official_catalog_refresh_hours).toBe(6);
    expect(result.model.default_reasoning_effort).toBeNull();
    expect(result.model.aliases).toEqual({});
    expect(result.model.custom_models).toEqual([]);
    expect(result.model.allow_client_system_prompt_strategy).toBe(false);
    expect(result.model.system_prompt_strategy).toBe("instructions");
    expect(result.tls.force_http11).toBe(false);
    expect(result.tls.health_check_url).toBe("https://api.ipify.org?format=json");
    expect(result.usage_stats.snapshot_interval_minutes).toBe(5);
    expect(result.usage_stats.history_retention_days).toBeNull();
    expect(result.usage_stats.credits_per_usd).toBe(25);
    expect(result.quota.refresh_interval_minutes).toBe(5);
    expect(result.quota.warning_thresholds.primary).toEqual([80, 90]);
    expect(result.quota.skip_exhausted).toBe(true);
    expect(result.update.auto_update).toBe(true);
    expect(result.update.show_update_dialog).toBe(false);
    expect(result.update.allow_prerelease).toBe(false);
    expect(result.session.ttl_minutes).toBe(1440);
    expect(result.ollama).toEqual({
      enabled: false,
      host: "127.0.0.1",
      port: 11434,
      version: "0.18.3",
      disable_vision: false,
    });
    expect(result.official_agent).toEqual({
      enabled: false,
      api_key: null,
      app_server_url: "ws://127.0.0.1:4500",
      request_timeout_ms: 30000,
      auth: { type: "none" },
    });
  });

  it("respects overridden values", () => {
    const result = ConfigSchema.parse({
      api: { timeout_seconds: 120 },
      client: { platform: "linux" },
      model: {
        default: "gpt-5.4",
        aliases: {
          "claude-opus-4-7": "gpt-5.5",
          "my-openai": "openai:gpt-4o",
        },
        custom_models: [
          "local-simple",
          {
            id: "local-rich",
            display_name: "Local Rich",
            description: "Local rich model",
            supported_reasoning_efforts: ["low", "high"],
            default_reasoning_effort: "high",
            input_modalities: ["text", "image"],
            output_modalities: ["text"],
            supports_personality: true,
            context_window: 12345,
            max_context_window: 23456,
            max_output_tokens: 3456,
            truncation_policy_limit: 4567,
          },
        ],
      },
      auth: { rotation_strategy: "round_robin", max_concurrent_per_account: null },
      server: { port: 3000, proxy_api_key: "sk-test", cors_allow_null_origin: true },
      session: { ttl_minutes: 120 },
      tls: { force_http11: true, health_check_url: "https://my-health.org" },
      providers: {
        openai: { api_key: "sk-openai-key" },
        anthropic: { api_key: "sk-anthropic-key", base_url: "https://my-anthropic.com/v1" },
        gemini: { api_key: "sk-gemini-key", base_url: "https://my-gemini.com" },
      },
      quota: { skip_exhausted: false },
      update: { auto_update: false, show_update_dialog: true, allow_prerelease: true },
      ollama: {
        enabled: true,
        host: "0.0.0.0",
        port: 11435,
        version: "0.20.1",
        disable_vision: true,
      },
      official_agent: {
        enabled: true,
        api_key: "agent-key",
        app_server_url: "ws://127.0.0.1:4777",
        request_timeout_ms: 5000,
        auth: { type: "capability_token", token_file: "/tmp/codex-token" },
      },
    });

    expect(result.api.timeout_seconds).toBe(120);
    expect(result.client.platform).toBe("linux");
    expect(result.model.default).toBe("gpt-5.4");
    expect(result.model.aliases).toEqual({
      "claude-opus-4-7": "gpt-5.5",
      "my-openai": "openai:gpt-4o",
    });
    expect(result.model.custom_models).toEqual([
      "local-simple",
      {
        id: "local-rich",
        display_name: "Local Rich",
        description: "Local rich model",
        supported_reasoning_efforts: ["low", "high"],
        default_reasoning_effort: "high",
        input_modalities: ["text", "image"],
        output_modalities: ["text"],
        supports_personality: true,
        context_window: 12345,
        max_context_window: 23456,
        max_output_tokens: 3456,
        truncation_policy_limit: 4567,
      },
    ]);
    expect(result.auth.rotation_strategy).toBe("round_robin");
    expect(result.auth.max_concurrent_per_account).toBeNull();
    expect(result.server.port).toBe(3000);
    expect(result.server.proxy_api_key).toBe("sk-test");
    expect(result.server.cors_allow_null_origin).toBe(true);
    expect(result.tls.force_http11).toBe(true);
    expect(result.tls.health_check_url).toBe("https://my-health.org");
    expect(result.providers?.anthropic?.base_url).toBe("https://my-anthropic.com/v1");
    expect(result.providers?.gemini?.base_url).toBe("https://my-gemini.com");
    expect(result.quota.skip_exhausted).toBe(false);
    expect(result.update.auto_update).toBe(false);
    expect(result.update.show_update_dialog).toBe(true);
    expect(result.update.allow_prerelease).toBe(true);
    expect(result.ollama).toEqual({
      enabled: true,
      host: "0.0.0.0",
      port: 11435,
      version: "0.20.1",
      disable_vision: true,
    });
    expect(result.official_agent.enabled).toBe(true);
    expect(result.official_agent.api_key).toBe("agent-key");
    expect(result.official_agent.app_server_url).toBe("ws://127.0.0.1:4777");
    expect(result.official_agent.auth).toEqual({ type: "capability_token", token_file: "/tmp/codex-token" });
  });

  it("normalizes official_catalog_refresh_hours", () => {
    const parse = (hours: unknown) => ConfigSchema.parse({
      api: {}, client: {}, model: { official_catalog_refresh_hours: hours }, auth: {}, server: {}, session: {},
    }).model.official_catalog_refresh_hours;

    expect(parse(12)).toBe(12);
    expect(parse(0.4)).toBe(1);
    expect(parse(0)).toBe(6);
    expect(parse(-3)).toBe(6);
    expect(parse(4.6)).toBe(5);
  });

  it("rejects non-websocket official agent URLs", () => {
    const result = ConfigSchema.safeParse({
      api: {}, client: {}, model: {}, auth: {}, server: {}, session: {},
      official_agent: { app_server_url: "http://127.0.0.1:4500" },
    });
    expect(result.success).toBe(false);
  });

  it("requires official agent capability token material", () => {
    const result = ConfigSchema.safeParse({
      api: {}, client: {}, model: {}, auth: {}, server: {}, session: {},
      official_agent: { auth: { type: "capability_token" } },
    });
    expect(result.success).toBe(false);
  });

  it("requires official agent signed bearer secret material", () => {
    const result = ConfigSchema.safeParse({
      api: {}, client: {}, model: {}, auth: {}, server: {}, session: {},
      official_agent: { auth: { type: "signed_bearer_token" } },
    });
    expect(result.success).toBe(false);
  });

  it("rejects port out of range", () => {
    const result = ConfigSchema.safeParse({
      api: {}, client: {}, model: {}, auth: {}, server: { port: 0 }, session: {},
    });
    expect(result.success).toBe(false);

    const result2 = ConfigSchema.safeParse({
      api: {}, client: {}, model: {}, auth: {}, server: { port: 70000 }, session: {},
    });
    expect(result2.success).toBe(false);
  });

  it("rejects Ollama bridge port out of range", () => {
    const result = ConfigSchema.safeParse({
      api: {}, client: {}, model: {}, auth: {}, server: {}, session: {}, ollama: { port: 0 },
    });
    expect(result.success).toBe(false);

    const result2 = ConfigSchema.safeParse({
      api: {}, client: {}, model: {}, auth: {}, server: {}, session: {}, ollama: { port: 70000 },
    });
    expect(result2.success).toBe(false);
  });

  it("trims and validates Ollama bridge version", () => {
    const result = ConfigSchema.parse({
      api: {}, client: {}, model: {}, auth: {}, server: {}, session: {}, ollama: { version: " 0.20.1 " },
    });
    expect(result.ollama.version).toBe("0.20.1");

    const empty = ConfigSchema.safeParse({
      api: {}, client: {}, model: {}, auth: {}, server: {}, session: {}, ollama: { version: "   " },
    });
    expect(empty.success).toBe(false);

    const tooLong = ConfigSchema.safeParse({
      api: {}, client: {}, model: {}, auth: {}, server: {}, session: {}, ollama: { version: "x".repeat(65) },
    });
    expect(tooLong.success).toBe(false);
  });

  it("rejects invalid rotation strategy", () => {
    const result = ConfigSchema.safeParse({
      api: {}, client: {}, model: {}, auth: { rotation_strategy: "random" }, server: {}, session: {},
    });
    expect(result.success).toBe(false);
  });

  it("rejects timeout_seconds < 1", () => {
    const result = ConfigSchema.safeParse({
      api: { timeout_seconds: 0 }, client: {}, model: {}, auth: {}, server: {}, session: {},
    });
    expect(result.success).toBe(false);
  });

  it("rejects refresh_concurrency < 1", () => {
    const result = ConfigSchema.safeParse({
      api: {}, client: {}, model: {}, auth: { refresh_concurrency: 0 }, server: {}, session: {},
    });
    expect(result.success).toBe(false);
  });

  it("accepts tls/quota/update as optional (uses defaults)", () => {
    const result = ConfigSchema.parse({
      api: {}, client: {}, model: {}, auth: {}, server: {}, session: {},
    });
    expect(result.quota.concurrency).toBe(10);
    expect(result.update.auto_update).toBe(true);
    expect(result.update.show_update_dialog).toBe(false);
  });
});

describe("policy_guard defaults", () => {
  const minimalConfig = {
    api: {}, client: {}, model: {}, auth: {}, server: {}, session: {},
  };

  it("matches the matcher and quarantine module constants", () => {
    // The guard's built-in detection lists and its quarantine TTL exist both
    // as schema defaults and as module constants; enabling the guard without
    // writing the config block must behave exactly like the constants do.
    const result = ConfigSchema.parse(minimalConfig);
    expect(result.policy_guard).toEqual({
      enabled: false,
      error_codes: [...DEFAULT_POLICY_ERROR_CODES],
      message_patterns: [...DEFAULT_POLICY_MESSAGE_PATTERNS],
      status_codes: [...DEFAULT_POLICY_STATUS_CODES],
      ttl_seconds: DEFAULT_QUARANTINE_TTL_SECONDS,
    });
  });

  it("keeps config/default.yaml in step with the schema defaults", () => {
    // The shipped file, the schema defaults and the module constants are
    // three copies of the same contract; drift between them is invisible
    // until a deployment relies on one of the copies.
    const file = readFileSync(
      resolve(import.meta.dirname, "../../config/default.yaml"),
      "utf8",
    );
    const parsed = ConfigSchema.parse(yaml.load(file));
    expect(parsed.policy_guard).toEqual(ConfigSchema.parse(minimalConfig).policy_guard);
  });
});

describe("FingerprintSchema", () => {
  it("parses valid fingerprint config", () => {
    const result = FingerprintSchema.parse({
      user_agent_template: "Codex/{version}",
      auth_domains: ["chatgpt.com"],
      auth_domain_exclusions: [],
      header_order: ["Authorization", "Content-Type"],
    });
    expect(result.user_agent_template).toBe("Codex/{version}");
    expect(result.default_headers).toEqual({});
  });

  it("rejects missing required fields", () => {
    const result = FingerprintSchema.safeParse({
      user_agent_template: "Codex/{version}",
      // Missing auth_domains, auth_domain_exclusions, header_order
    });
    expect(result.success).toBe(false);
  });
});


describe("service-tier routing configuration", () => {
  const parse = (rules: unknown) => ConfigSchema.safeParse({
    api: {}, client: {}, model: {}, auth: { service_tier_routing: rules }, server: {}, session: {},
  });
  it("defaults to no restrictions", () => {
    const result = parse(undefined);
    expect(result.success && result.data.auth.service_tier_routing).toEqual({});
  });
  it("accepts plan and account restrictions", () => {
    expect(parse({ ultrafast: { plan_types: ["pro"], account_ids: ["account-1"] } }).success).toBe(true);
  });
  it.each([{}, { plan_types: [] }, { account_ids: [""] }, { plans: ["pro"] }])("rejects an invalid rule %j", rule => {
    expect(parse({ ultrafast: rule }).success).toBe(false);
  });
});
