import { networkInterfaces } from "node:os";
import { listLanIpv4Addresses, type LanRuntimeState } from "../../utils/lan-access.js";
import { Hono } from "hono";
import { getConnInfo } from "@hono/node-server/conninfo";
import { getConfig, getLocalConfigPath, reloadAllConfigs, ROTATION_STRATEGIES } from "../../config.js";
import { logStore } from "../../logs/store.js";
import { mutateYaml } from "../../utils/yaml-mutate.js";
import { findDisabledModel, normalizeDisabledModels } from "../../models/disabled-models.js";
import { isLocalhostRequest } from "../../utils/is-localhost.js";
import type { AccountPool } from "../../auth/account-pool.js";
import {
  getRoutableCodexHostModelAllowedModels,
  IMAGE_HOST_MODEL_CLIENT_ID,
  isImageHostModelClientId,
  resolveRoutableCodexHostModel,
} from "../../models/routable-model-resolver.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeModelAliases(input: unknown): {
  aliases: Record<string, string>;
  error: string | null;
} {
  if (!isRecord(input)) {
    return { aliases: {}, error: "model_aliases must be an object of alias -> target strings" };
  }

  const aliases: Record<string, string> = {};
  for (const [rawAlias, rawTarget] of Object.entries(input)) {
    if (typeof rawTarget !== "string") {
      return { aliases: {}, error: "model_aliases values must be strings" };
    }

    const alias = rawAlias.trim();
    const target = rawTarget.trim();
    if (!alias || !target) {
      return { aliases: {}, error: "model_aliases entries require non-empty alias and target" };
    }
    if (alias === target) {
      return { aliases: {}, error: "model_aliases entries cannot map a model to itself" };
    }
    if (aliases[alias] !== undefined) {
      return { aliases: {}, error: `model_aliases contains duplicate alias after trimming: ${alias}` };
    }

    aliases[alias] = target;
  }

  return { aliases, error: null };
}

export function createSettingsRoutes(accountPool?: AccountPool, getLanRuntime?: () => LanRuntimeState | null): Hono {
  const app = new Hono();


  // --- Rotation settings ---

  app.get("/admin/rotation-settings", (c) => {
    const config = getConfig();
    return c.json({
      rotation_strategy: config.auth.rotation_strategy,
    });
  });

  app.post("/admin/rotation-settings", async (c) => {
    const body = await c.req.json() as { rotation_strategy?: string };
    const valid: readonly string[] = ROTATION_STRATEGIES;
    if (!body.rotation_strategy || !valid.includes(body.rotation_strategy)) {
      c.status(400);
      return c.json({ error: `rotation_strategy must be one of: ${ROTATION_STRATEGIES.join(", ")}` });
    }

    mutateYaml(getLocalConfigPath(), (data) => {
      if (!data.auth) data.auth = {};
      (data.auth as Record<string, unknown>).rotation_strategy = body.rotation_strategy;
    });
    reloadAllConfigs();

    // Hot-apply the strategy: the pool captures the strategy once at
    // construction, so without this the change only takes effect after a
    // restart (the running process would keep the old strategy).
    accountPool?.setRotationStrategy(body.rotation_strategy as "least_used" | "round_robin" | "sticky");

    const updated = getConfig();
    return c.json({
      success: true,
      rotation_strategy: updated.auth.rotation_strategy,
    });
  });

  // --- General settings ---

  app.get("/admin/settings", (c) => {
    const config = getConfig();
    return c.json({ proxy_api_key: config.server.proxy_api_key });
  });

  app.post("/admin/settings", async (c) => {
    const config = getConfig();
    const currentKey = config.server.proxy_api_key;
    const body = await c.req.json() as { proxy_api_key?: string | null };
    const newKey = body.proxy_api_key === undefined ? currentKey : (body.proxy_api_key || null);

    // Prevent remote sessions from clearing the key (would disable login gate)
    if (currentKey && !newKey) {
      const remoteAddr = getConnInfo(c).remote.address ?? "";
      if (!isLocalhostRequest(remoteAddr)) {
        c.status(403);
        return c.json({ error: "Cannot clear API key from remote session — this would disable the login gate" });
      }
    }

    // Require a strong, non-default key when LAN access is enabled or listening on all interfaces
    const isLanActive = config.server.host === "0.0.0.0" || getLanRuntime?.()?.host === "0.0.0.0";
    const trimmedKey = newKey?.trim();
    if (isLanActive && (!trimmedKey || trimmedKey === "pwd")) {
      c.status(400);
      return c.json({ error: "Cannot disable or use default management API key while LAN access is enabled" });
    }

    mutateYaml(getLocalConfigPath(), (data) => {
      if (!data.server) data.server = {};
      (data.server as Record<string, unknown>).proxy_api_key = newKey;
    });
    reloadAllConfigs();

    return c.json({ success: true, proxy_api_key: newKey });
  });

  const lanFields = (host: string) => ({
    host,
    lan_access: host === "0.0.0.0",
    lan_runtime: getLanRuntime?.() ?? null,
    lan_ipv4_addresses: listLanIpv4Addresses(networkInterfaces()),
  });

  // --- General (server/tls) settings ---

  app.get("/admin/general-settings", (c) => {
    const config = getConfig();
    return c.json({
      ...lanFields(config.server.host),
      port: config.server.port,
      proxy_url: config.tls.proxy_url,
      force_http11: config.tls.force_http11,
      inject_desktop_context: config.model.inject_desktop_context,
      suppress_desktop_directives: config.model.suppress_desktop_directives,
      allow_client_system_prompt_strategy: config.model.allow_client_system_prompt_strategy,
      system_prompt_strategy: config.model.system_prompt_strategy,
      default_model: config.model.default,
      default_reasoning_effort: config.model.default_reasoning_effort,
      image_host_model: config.model.image_host_model,
      image_host_model_allowed_models: getRoutableCodexHostModelAllowedModels(),
      default_tools: config.model.default_tools,
      model_aliases: config.model.aliases,
      disabled_models: config.model.disabled_models,
      refresh_enabled: config.auth.refresh_enabled,
      refresh_margin_seconds: config.auth.refresh_margin_seconds,
      refresh_concurrency: config.auth.refresh_concurrency,
      max_concurrent_per_account: config.auth.max_concurrent_per_account,
      request_interval_ms: config.auth.request_interval_ms,
      auto_update: config.update.auto_update,
      auto_download: config.update.auto_download,
      show_update_dialog: config.update.show_update_dialog,
      allow_prerelease: config.update.allow_prerelease,
      logs_enabled: config.logs.enabled,
      logs_capacity: config.logs.capacity,
      logs_capture_body: config.logs.capture_body,
      logs_llm_only: config.logs.llm_only,
      usage_history_retention_days: config.usage_stats.history_retention_days,
      credits_per_usd: config.usage_stats.credits_per_usd,
    });
  });

  app.post("/admin/general-settings", async (c) => {
    const config = getConfig();
    const body = await c.req.json() as {
      port?: number;
      lan_access?: boolean;
      proxy_url?: string | null;
      force_http11?: boolean;
      inject_desktop_context?: boolean;
      suppress_desktop_directives?: boolean;
      allow_client_system_prompt_strategy?: boolean;
      system_prompt_strategy?: string;
      default_model?: string;
      default_reasoning_effort?: string | null;
      image_host_model?: string;
      model_aliases?: unknown;
      disabled_models?: unknown;
      refresh_enabled?: boolean;
      refresh_margin_seconds?: number;
      refresh_concurrency?: number;
      max_concurrent_per_account?: number | null;
      request_interval_ms?: number | null;
      auto_update?: boolean;
      auto_download?: boolean;
      show_update_dialog?: boolean;
      allow_prerelease?: boolean;
      logs_enabled?: boolean;
      logs_capacity?: number;
      logs_capture_body?: boolean;
      logs_llm_only?: boolean;
      usage_history_retention_days?: number | null;
      credits_per_usd?: number;
    };

    // --- validation ---
    if (body.lan_access !== undefined) {
      if (typeof body.lan_access !== "boolean") {
        return c.json({ error: "lan_access must be a boolean" }, 400);
      }
      const key = config.server.proxy_api_key?.trim();
      if (body.lan_access && (!key || key === "pwd")) {
        return c.json({ error: "Set a non-default management API key before enabling LAN access" }, 400);
      }
    }
    if (body.port !== undefined) {
      if (!Number.isInteger(body.port) || body.port < 1 || body.port > 65535) {
        c.status(400);
        return c.json({ error: "port must be an integer between 1 and 65535" });
      }
    }

    if (body.proxy_url !== undefined && body.proxy_url !== null) {
      try {
        new URL(body.proxy_url);
      } catch {
        c.status(400);
        return c.json({ error: "proxy_url must be a valid URL or null" });
      }
    }

    if (body.default_reasoning_effort !== undefined) {
      const validEfforts = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
      if (
        body.default_reasoning_effort !== null &&
        !validEfforts.includes(body.default_reasoning_effort)
      ) {
        c.status(400);
        return c.json({ error: `default_reasoning_effort must be one of: ${validEfforts.join(", ")} or null` });
      }
    }

    if (body.system_prompt_strategy !== undefined) {
      const validStrategies = ["instructions", "developer_inline", "system_inline"];
      if (!validStrategies.includes(body.system_prompt_strategy)) {
        c.status(400);
        return c.json({ error: `system_prompt_strategy must be one of: ${validStrategies.join(", ")}` });
      }

      const effectiveAllow = body.allow_client_system_prompt_strategy ?? config.model.allow_client_system_prompt_strategy;
      if (!effectiveAllow && body.system_prompt_strategy !== "instructions") {
        c.status(400);
        return c.json({ error: "system_prompt_strategy requires enabling allow_client_system_prompt_strategy first" });
      }
    }

    let normalizedModelAliases: Record<string, string> | null = null;
    if (body.model_aliases !== undefined) {
      const result = normalizeModelAliases(body.model_aliases);
      if (result.error) {
        c.status(400);
        return c.json({ error: result.error });
      }
      normalizedModelAliases = result.aliases;
    }

    let normalizedImageHostModel: string | null = null;
    if (body.image_host_model !== undefined) {
      if (typeof body.image_host_model !== "string") {
        c.status(400);
        return c.json({ error: "image_host_model must be a string" });
      }
      const trimmed = body.image_host_model.trim();
      if (!trimmed) {
        c.status(400);
        return c.json({ error: "image_host_model must not be empty" });
      }
      if (isImageHostModelClientId(trimmed)) {
        c.status(400);
        return c.json({
          error: `image_host_model cannot be ${IMAGE_HOST_MODEL_CLIENT_ID} — it is the Images API client identifier, not a routable Codex host model`,
        });
      }
      const resolved = resolveRoutableCodexHostModel(trimmed);
      if (resolved === null) {
        c.status(400);
        return c.json({
          error: `${trimmed} is not a routable Codex model. Register it under model.custom_models or add an alias to a catalog model first`,
        });
      }
      normalizedImageHostModel = resolved;
    }

    let normalizedDisabledModels: string[] | null = null;
    if (body.disabled_models !== undefined) {
      if (!Array.isArray(body.disabled_models) || !body.disabled_models.every((m) => typeof m === "string")) {
        c.status(400);
        return c.json({ error: "disabled_models must be an array of model id strings" });
      }
      normalizedDisabledModels = normalizeDisabledModels(body.disabled_models as string[]);
    }
    if (normalizedDisabledModels !== null || body.default_model !== undefined || normalizedImageHostModel !== null) {
      const effectiveDisabled = normalizedDisabledModels ?? config.model.disabled_models;
      const effectiveDefault = body.default_model ?? config.model.default;
      const effectiveImageHost = normalizedImageHostModel ?? config.model.image_host_model;
      for (const [field, model] of [["default_model", effectiveDefault], ["image_host_model", effectiveImageHost]] as const) {
        const disabledId = typeof model === "string" && model ? findDisabledModel(model, effectiveDisabled) : null;
        if (disabledId) {
          c.status(400);
          return c.json({
            error: `${field} ${model} resolves to disabled model ${disabledId}; change ${field} or remove it from disabled_models first`,
          });
        }
      }
    }

    if (body.refresh_margin_seconds !== undefined) {
      if (!Number.isInteger(body.refresh_margin_seconds) || body.refresh_margin_seconds < 0) {
        c.status(400);
        return c.json({ error: "refresh_margin_seconds must be an integer >= 0" });
      }
    }

    if (body.refresh_concurrency !== undefined) {
      if (!Number.isInteger(body.refresh_concurrency) || body.refresh_concurrency < 1) {
        c.status(400);
        return c.json({ error: "refresh_concurrency must be an integer >= 1" });
      }
    }

    if (body.max_concurrent_per_account !== undefined && body.max_concurrent_per_account !== null) {
      if (!Number.isInteger(body.max_concurrent_per_account) || body.max_concurrent_per_account < 1) {
        c.status(400);
        return c.json({ error: "max_concurrent_per_account must be an integer >= 1 or null" });
      }
    }

    if (body.request_interval_ms !== undefined && body.request_interval_ms !== null) {
      if (!Number.isInteger(body.request_interval_ms) || body.request_interval_ms < 0) {
        c.status(400);
        return c.json({ error: "request_interval_ms must be an integer >= 0 or null" });
      }
    }

    if (body.logs_capacity !== undefined) {
      if (!Number.isInteger(body.logs_capacity) || body.logs_capacity < 1) {
        c.status(400);
        return c.json({ error: "logs_capacity must be an integer >= 1" });
      }
    }

    if (body.usage_history_retention_days !== undefined && body.usage_history_retention_days !== null) {
      if (!Number.isInteger(body.usage_history_retention_days) || body.usage_history_retention_days < 1) {
        c.status(400);
        return c.json({ error: "usage_history_retention_days must be an integer >= 1 or null" });
      }
    }

    if (body.credits_per_usd !== undefined) {
      if (!Number.isFinite(body.credits_per_usd) || body.credits_per_usd < 0) {
        c.status(400);
        return c.json({ error: "credits_per_usd must be a number >= 0" });
      }
    }

    const oldPort = config.server.port;
    const savedHost = body.lan_access === undefined ? config.server.host : body.lan_access ? "0.0.0.0" : "127.0.0.1";
    const runningHost = getLanRuntime?.()?.host ?? config.server.host;
    const oldDefaultModel = config.model.default;

    mutateYaml(getLocalConfigPath(), (data) => {
      if (body.lan_access !== undefined) {
        if (!data.server) data.server = {};
        (data.server as Record<string, unknown>).host = savedHost;
      }
      if (body.port !== undefined) {
        if (!data.server) data.server = {};
        (data.server as Record<string, unknown>).port = body.port;
      }
      if (body.proxy_url !== undefined) {
        if (!data.tls) data.tls = {};
        (data.tls as Record<string, unknown>).proxy_url = body.proxy_url;
      }
      if (body.force_http11 !== undefined) {
        if (!data.tls) data.tls = {};
        (data.tls as Record<string, unknown>).force_http11 = body.force_http11;
      }
      if (body.inject_desktop_context !== undefined) {
        if (!data.model) data.model = {};
        (data.model as Record<string, unknown>).inject_desktop_context = body.inject_desktop_context;
      }
      if (body.suppress_desktop_directives !== undefined) {
        if (!data.model) data.model = {};
        (data.model as Record<string, unknown>).suppress_desktop_directives = body.suppress_desktop_directives;
      }
      if (body.allow_client_system_prompt_strategy !== undefined) {
        if (!data.model) data.model = {};
        (data.model as Record<string, unknown>).allow_client_system_prompt_strategy = body.allow_client_system_prompt_strategy;
      }
      if (body.system_prompt_strategy !== undefined) {
        if (!data.model) data.model = {};
        (data.model as Record<string, unknown>).system_prompt_strategy = body.system_prompt_strategy;
      }
      if (body.default_model !== undefined) {
        if (!data.model) data.model = {};
        (data.model as Record<string, unknown>).default = body.default_model;
      }
      if (body.default_reasoning_effort !== undefined) {
        if (!data.model) data.model = {};
        (data.model as Record<string, unknown>).default_reasoning_effort = body.default_reasoning_effort;
      }
      if (normalizedImageHostModel !== null) {
        if (!data.model) data.model = {};
        (data.model as Record<string, unknown>).image_host_model = normalizedImageHostModel;
      }
      if (normalizedModelAliases !== null) {
        if (!data.model) data.model = {};
        (data.model as Record<string, unknown>).aliases = normalizedModelAliases;
      }
      if (normalizedDisabledModels !== null) {
        if (!data.model) data.model = {};
        (data.model as Record<string, unknown>).disabled_models = normalizedDisabledModels;
      }
      if (body.refresh_enabled !== undefined) {
        if (!data.auth) data.auth = {};
        (data.auth as Record<string, unknown>).refresh_enabled = body.refresh_enabled;
      }
      if (body.refresh_margin_seconds !== undefined) {
        if (!data.auth) data.auth = {};
        (data.auth as Record<string, unknown>).refresh_margin_seconds = body.refresh_margin_seconds;
      }
      if (body.refresh_concurrency !== undefined) {
        if (!data.auth) data.auth = {};
        (data.auth as Record<string, unknown>).refresh_concurrency = body.refresh_concurrency;
      }
      if (body.max_concurrent_per_account !== undefined) {
        if (!data.auth) data.auth = {};
        (data.auth as Record<string, unknown>).max_concurrent_per_account = body.max_concurrent_per_account;
      }
      if (body.request_interval_ms !== undefined) {
        if (!data.auth) data.auth = {};
        (data.auth as Record<string, unknown>).request_interval_ms = body.request_interval_ms;
      }
      if (body.auto_update !== undefined) {
        if (!data.update) data.update = {};
        (data.update as Record<string, unknown>).auto_update = body.auto_update;
      }
      if (body.auto_download !== undefined) {
        if (!data.update) data.update = {};
        (data.update as Record<string, unknown>).auto_download = body.auto_download;
      }
      if (body.show_update_dialog !== undefined) {
        if (!data.update) data.update = {};
        (data.update as Record<string, unknown>).show_update_dialog = body.show_update_dialog;
      }
      if (body.allow_prerelease !== undefined) {
        if (!data.update) data.update = {};
        (data.update as Record<string, unknown>).allow_prerelease = body.allow_prerelease;
      }
      if (body.logs_enabled !== undefined) {
        if (!data.logs) data.logs = {};
        (data.logs as Record<string, unknown>).enabled = body.logs_enabled;
      }
      if (body.logs_capacity !== undefined) {
        if (!data.logs) data.logs = {};
        (data.logs as Record<string, unknown>).capacity = body.logs_capacity;
      }
      if (body.logs_capture_body !== undefined) {
        if (!data.logs) data.logs = {};
        (data.logs as Record<string, unknown>).capture_body = body.logs_capture_body;
      }
      if (body.logs_llm_only !== undefined) {
        if (!data.logs) data.logs = {};
        (data.logs as Record<string, unknown>).llm_only = body.logs_llm_only;
      }
      if (body.usage_history_retention_days !== undefined) {
        if (!data.usage_stats) data.usage_stats = {};
        (data.usage_stats as Record<string, unknown>).history_retention_days = body.usage_history_retention_days;
      }
      if (body.credits_per_usd !== undefined) {
        if (!data.usage_stats) data.usage_stats = {};
        (data.usage_stats as Record<string, unknown>).credits_per_usd = body.credits_per_usd;
      }
    });
    reloadAllConfigs();

    if (body.logs_enabled !== undefined || body.logs_capacity !== undefined) {
      logStore.setState({
        enabled: body.logs_enabled,
        capacity: body.logs_capacity,
      });
    }

    const updated = getConfig();
    const restartRequired =
      savedHost !== runningHost ||
      (body.port !== undefined && body.port !== oldPort) ||
      (body.default_model !== undefined && body.default_model !== oldDefaultModel);
    return c.json({
      success: true,
      ...lanFields(savedHost),
      port: updated.server.port,
      proxy_url: updated.tls.proxy_url,
      force_http11: updated.tls.force_http11,
      inject_desktop_context: updated.model.inject_desktop_context,
      suppress_desktop_directives: updated.model.suppress_desktop_directives,
      allow_client_system_prompt_strategy: updated.model.allow_client_system_prompt_strategy,
      system_prompt_strategy: updated.model.system_prompt_strategy,
      default_model: updated.model.default,
      default_reasoning_effort: updated.model.default_reasoning_effort,
      image_host_model: normalizedImageHostModel ?? updated.model.image_host_model,
      image_host_model_allowed_models: getRoutableCodexHostModelAllowedModels(),
      default_tools: updated.model.default_tools,
      model_aliases: updated.model.aliases,
      disabled_models: updated.model.disabled_models,
      refresh_enabled: updated.auth.refresh_enabled,
      refresh_margin_seconds: updated.auth.refresh_margin_seconds,
      refresh_concurrency: updated.auth.refresh_concurrency,
      max_concurrent_per_account: updated.auth.max_concurrent_per_account,
      request_interval_ms: updated.auth.request_interval_ms,
      auto_update: updated.update.auto_update,
      auto_download: updated.update.auto_download,
      show_update_dialog: updated.update.show_update_dialog,
      allow_prerelease: updated.update.allow_prerelease,
      logs_enabled: updated.logs?.enabled ?? false,
      logs_capacity: updated.logs?.capacity ?? 2000,
      logs_capture_body: updated.logs?.capture_body ?? false,
      logs_llm_only: updated.logs?.llm_only ?? true,
      usage_history_retention_days: updated.usage_stats.history_retention_days,
      credits_per_usd: updated.usage_stats.credits_per_usd,
      restart_required: restartRequired,
    });
  });

  // --- Quota settings ---

  app.get("/admin/quota-settings", (c) => {
    const config = getConfig();
    return c.json({
      refresh_interval_minutes: config.quota.refresh_interval_minutes,
      warning_thresholds: config.quota.warning_thresholds,
      skip_exhausted: config.quota.skip_exhausted,
    });
  });

  app.post("/admin/quota-settings", async (c) => {
    const body = await c.req.json() as {
      refresh_interval_minutes?: number;
      warning_thresholds?: { primary?: number[]; secondary?: number[] };
      skip_exhausted?: boolean;
    };

    if (body.refresh_interval_minutes !== undefined) {
      if (!Number.isInteger(body.refresh_interval_minutes) || body.refresh_interval_minutes < 0) {
        c.status(400);
        return c.json({ error: "refresh_interval_minutes must be an integer >= 0" });
      }
    }

    const validateThresholds = (arr?: number[]): boolean => {
      if (!arr) return true;
      return arr.every((v) => Number.isInteger(v) && v >= 1 && v <= 100);
    };
    if (body.warning_thresholds) {
      if (!validateThresholds(body.warning_thresholds.primary) ||
          !validateThresholds(body.warning_thresholds.secondary)) {
        c.status(400);
        return c.json({ error: "Thresholds must be integers between 1 and 100" });
      }
    }

    mutateYaml(getLocalConfigPath(), (data) => {
      if (!data.quota) data.quota = {};
      const quota = data.quota as Record<string, unknown>;
      if (body.refresh_interval_minutes !== undefined) {
        quota.refresh_interval_minutes = body.refresh_interval_minutes;
      }
      if (body.warning_thresholds) {
        const existing = (quota.warning_thresholds ?? {}) as Record<string, unknown>;
        if (body.warning_thresholds.primary) existing.primary = body.warning_thresholds.primary;
        if (body.warning_thresholds.secondary) existing.secondary = body.warning_thresholds.secondary;
        quota.warning_thresholds = existing;
      }
      if (body.skip_exhausted !== undefined) {
        quota.skip_exhausted = body.skip_exhausted;
      }
    });
    reloadAllConfigs();

    const updated = getConfig();
    return c.json({
      success: true,
      refresh_interval_minutes: updated.quota.refresh_interval_minutes,
      warning_thresholds: updated.quota.warning_thresholds,
      skip_exhausted: updated.quota.skip_exhausted,
    });
  });

  return app;
}
