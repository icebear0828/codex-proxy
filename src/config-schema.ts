import { z } from "zod";

export const ROTATION_STRATEGIES = ["least_used", "round_robin", "sticky"] as const;

// Note: discriminatedUnion does not accept ZodEffects branches, so the
// presence-of-secret-material checks are applied at the union level via
// superRefine rather than per-branch.
const OfficialAgentAuthSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("none") }),
  z.object({
    type: z.literal("capability_token"),
    token: z.string().trim().min(1).optional(),
    token_file: z.string().trim().min(1).optional(),
  }),
  z.object({
    type: z.literal("signed_bearer_token"),
    shared_secret: z.string().trim().min(1).optional(),
    shared_secret_file: z.string().trim().min(1).optional(),
    issuer: z.string().trim().min(1).default("codex-proxy"),
    audience: z.string().trim().min(1).default("codex-app-server"),
    subject: z.string().trim().min(1).default("codex-proxy"),
    ttl_seconds: z.number().int().min(30).max(3600).default(300),
  }),
]).superRefine((value, ctx) => {
  if (value.type === "capability_token" && !value.token && !value.token_file) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "capability_token auth requires token or token_file",
      path: ["token"],
    });
  }
  if (value.type === "signed_bearer_token" && !value.shared_secret && !value.shared_secret_file) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "signed_bearer_token auth requires shared_secret or shared_secret_file",
      path: ["shared_secret"],
    });
  }
});

const CustomModelSchema = z.union([
  z.string().trim().min(1),
  z.object({
    id: z.string().trim().min(1),
    display_name: z.string().trim().min(1).optional(),
    description: z.string().optional(),
    supported_reasoning_efforts: z.array(z.string().trim().min(1)).optional(),
    default_reasoning_effort: z.string().trim().min(1).optional(),
    input_modalities: z.array(z.string().trim().min(1)).optional(),
    output_modalities: z.array(z.string().trim().min(1)).optional(),
    supports_personality: z.boolean().optional(),
    context_window: z.number().int().positive().optional(),
    max_context_window: z.number().int().positive().optional(),
    max_output_tokens: z.number().int().positive().optional(),
    truncation_policy_limit: z.number().int().positive().optional(),
  }),
]);

function isWebSocketUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "ws:" || url.protocol === "wss:";
  } catch {
    return false;
  }
}

export const ConfigSchema = z.object({
  api: z.object({
    base_url: z.string().default("https://chatgpt.com/backend-api"),
    timeout_seconds: z.number().min(1).default(60),
  }),
  client: z.object({
    profile: z.enum(["codex_cli", "codex_desktop", "opencode", "pi", "custom"]).default("codex_cli"),
    originator: z.string().default("codex_cli_rs"),
    app_version: z.string().default("0.1.0"),
    build_number: z.string().default("517"),
    platform: z.string().default("darwin"),
    arch: z.string().default("arm64"),
    chromium_version: z.string().default("136"),
  }),

  model: z.object({
    default: z.string().default("gpt-6.3-astra"),
    /** Sync the official Codex model manifest from the openai/codex repository.
     *  Credential-free; failures silently fall back to the backend fetch. */
    official_catalog_sync: z.boolean().default(true),
    /** How often the cached official manifest is re-fetched. Values <= 0 fall
     *  back to the default (6h); the minimum effective value is 1h. */
    official_catalog_refresh_hours: z.number()
      .default(6)
      .transform((hours) => (Number.isFinite(hours) && hours > 0 ? Math.max(1, Math.round(hours)) : 6)),
    /** Codex chat model that hosts `POST /v1/images/generations` requests via the
     *  Responses `image_generation` tool. Cannot be `gpt-image-2` — that name is
     *  only the Images API's client-facing identifier, not a routable Codex model. */
    image_host_model: z.string().trim().min(1)
      .refine((model) => model.toLowerCase() !== "gpt-image-2", {
        message: "model.image_host_model must be a Codex chat model, not gpt-image-2",
      })
      .default("gpt-6.2-sol"),
    default_reasoning_effort: z.string().nullable().default(null),
    default_service_tier: z.string().nullable().default(null),
    /** Forced service tiers for OAuth models, overriding client tier preferences. */
    service_tier_overrides: z.record(z.string().trim().min(1), z.string().trim().min(1)).default({}),
    default_tools: z.array(z.string().trim().min(1)).default([]),
    aliases: z.record(z.string(), z.string()).default({}),
    /** Models refused on every route for every caller and hidden from model
     *  listings. Matching also covers suffixed names and aliases that resolve
     *  to a listed id; see src/models/disabled-models.ts. */
    disabled_models: z.array(z.string().trim().min(1)).default([]),
    custom_models: z.array(CustomModelSchema).default([]),
    inject_desktop_context: z.boolean().default(false),
    suppress_desktop_directives: z.boolean().default(true),
    /** Allow dashboard clients to change how system prompts are sent upstream. */
    allow_client_system_prompt_strategy: z.boolean().default(false),
    /**
     * How a user-supplied system prompt is delivered to the Codex backend:
     *   instructions     - default; user system goes into the top-level `instructions` field
     *   developer_inline - user system is moved to input[0] as a developer-role message
     *   system_inline    - user system is moved to input[0] as a system-role message
     * The two `_inline` modes can bypass the Codex backend's built-in base prompt prior
     * in cases where the `instructions` field is overridden by server-injected context.
     */
    system_prompt_strategy: z
      .enum(["instructions", "developer_inline", "system_inline"])
      .default("instructions"),
  }),
  auth: z.object({
    jwt_token: z.string().nullable().default(null),
    chatgpt_oauth: z.boolean().default(true),
    refresh_margin_seconds: z.number().min(0).default(300),
    refresh_enabled: z.boolean().default(true),
    refresh_concurrency: z.number().int().min(1).default(2),
    max_concurrent_per_account: z.number().int().min(1).nullable().default(3),
    request_interval_ms: z.number().int().min(0).nullable().default(50),
    rotation_strategy: z.enum(ROTATION_STRATEGIES).default("least_used"),
    /** Preferred plan-type ordering for account selection (e.g. ["plus","team","free"]). */
    tier_priority: z.array(z.string()).nullable().default(null),
    /** Hard account restrictions keyed by the effective service tier. */
    service_tier_routing: z.record(z.string().trim().min(1), z.object({
      fallback_to_default: z.boolean().optional(),
      plan_types: z.array(z.string().trim().min(1)).min(1).optional(),
      account_ids: z.array(z.string().trim().min(1)).min(1).optional(),
      exclude_account_ids: z.array(z.string().trim().min(1)).min(1).optional(),
    }).strict().refine((rule) => rule.plan_types || rule.account_ids || rule.exclude_account_ids, {
      message: "A service-tier rule must contain at least one account restriction",
    })).default({}),
    rate_limit_backoff_seconds: z.number().min(1).default(60),
    oauth_client_id: z.string().default("app_EMoamEEZ73f0CkXaXp7hrann"),
    oauth_auth_endpoint: z.string().default("https://auth.openai.com/oauth/authorize"),
    oauth_token_endpoint: z.string().default("https://auth.openai.com/oauth/token"),
  }),
  server: z.object({
    host: z.string().default("127.0.0.1"),
    port: z.number().min(1).max(65535).default(8080),
    proxy_api_key: z.string().nullable().default(null),
    trust_proxy: z.boolean().default(false),
    cors: z.array(z.string().trim().min(1).refine((val) => {
      // Strip scheme if present and validate it's a valid hostname
      const hostname = val.replace(/^https?:\/\//, '').trim();
      if (!hostname) return false;
      // Basic hostname validation - allow hostnames, IP addresses, and localhost
      return /^([a-zA-Z0-9-]+\.)*[a-zA-Z0-9-]+$/.test(hostname) ||
             /^(\d{1,3}\.){3}\d{1,3}$/.test(hostname) ||
             hostname === "localhost";
    }, {
      message: "Invalid hostname format. Use bare hostnames like 'example.com' or '192.168.1.1'",
    })).default([]),
    cors_allow_null_origin: z.boolean().default(false),
  }),
  api_keys: z.object({
    /** Daily background refresh of API key memo model lists. */
    memo_auto_refresh: z.boolean().default(true),
  }).default({}),
  logs: z.object({
    enabled: z.boolean().default(false),
    capacity: z.number().int().min(1).default(2000),
    capture_body: z.boolean().default(false),
    llm_only: z.boolean().default(true),
    /** Approximate retained log budget (serialized UTF-8 bytes plus overhead).
     *  Evicts oldest records as well as records larger than the budget.
     *  0 disables byte-based eviction; capacity still applies. */
    max_bytes: z.number().int().min(0).default(64 * 1024 * 1024),
  }).default({}),
  // Local observability (no third-party SaaS). v1 ships a local
  // uncaught-error log; future iterations may add remote upload here.
  observability: z.object({
    local_error_log: z.boolean().default(true),
    max_log_bytes: z.number().int().min(1024).default(10 * 1024 * 1024),
    /** Mirror accepted request-log records to data/request-log.jsonl so
     *  debugging never depends on the in-memory store. Requires logs.enabled. */
    request_log_file: z.boolean().default(true),
  }).default({}),
  usage_stats: z.object({
    /** How often to record local usage history snapshots. 0 disables history recording. */
    snapshot_interval_minutes: z.number().int().min(0).default(5),
    /** null means keep usage history forever. */
    history_retention_days: z.number().int().positive().nullable().default(null),
    /** Conversion rate for displaying Codex credits as USD on the dashboard.
     *  Default 25 matches the public rate card (1000 credits = $40 → $0.04/credit).
     *  Set to 0 to suppress USD rendering and only show raw credit numbers. */
    credits_per_usd: z.number().min(0).default(25),
  }).default({}),
  session: z.object({
    ttl_minutes: z.number().min(1).default(1440),
    cleanup_interval_minutes: z.number().min(1).default(5),
  }),
  tls: z.object({
    proxy_url: z.string().nullable().default(null),
    force_http11: z.boolean().default(false),
    health_check_url: z.string().default("https://api.ipify.org?format=json"),
    /** Upstream streaming no-progress watchdog (ms). Covers both phases:
     *  waiting for response headers (a pre-header hang rejects after this
     *  budget and the upstream send is cancelled) and gaps between body
     *  bytes once the body has started (treated as a dead half-open
     *  connection). The body clock starts at the first byte, so legitimate
     *  pre-first-token thinking pauses are never cut. 0 disables. Large
     *  single SSE events (e.g. 10-15MB image_generation_call payloads) over
     *  slow links may need a higher value: 15MB at 128KB/s spends ~2 minutes
     *  on the wire. */
    stream_idle_timeout_ms: z.number().int().min(0).max(600000).default(120000),
  }).default({}),
  quota: z.object({
    refresh_interval_minutes: z.number().min(0).default(5),
    concurrency: z.number().int().min(1).default(10),
    warning_thresholds: z.object({
      primary: z.array(z.number().min(1).max(100)).default([80, 90]),
      secondary: z.array(z.number().min(1).max(100)).default([80, 90]),
    }).default({}),
    skip_exhausted: z.boolean().default(true),
  }).default({}),
  update: z.object({
    auto_update: z.boolean().default(true),
    auto_download: z.boolean().default(false),
    show_update_dialog: z.boolean().default(false),
    allow_prerelease: z.boolean().default(false),
  }).default({}),
  pricing: z.object({
    /** URLs to dynamically fetch updated model pricing tables from. */
    table_urls: z.array(z.string().url()).default([
      "https://cdn.jsdelivr.net/gh/BerriAI/litellm@main/model_prices_and_context_window.json",
      "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json",
    ]),
    /** Enable automatic background sync of pricing catalog. */
    auto_sync: z.boolean().default(true),
    /** Sync interval in hours. */
    sync_interval_hours: z.number().positive().default(24),
  }).default({}),
  /** WebSocket connection pool — pins same (entryId, conversationId) to the
   *  same physical WS so the upstream LB keeps prompt cache warm across
   *  turns. See `src/proxy/ws-pool.ts` for the rationale. */
  ws_pool: z.object({
    enabled: z.boolean().default(true),
    /** Hard upper bound per connection. Server enforces a 60-min cap; we
     *  close 5 min early to avoid disrupting in-flight requests. */
    max_age_ms: z.number().int().positive().default(3_300_000),
    /** Cap on concurrent pooled connections per account, to bound memory
     *  when a user opens many parallel conversations. */
    max_per_account: z.number().int().positive().default(8),
  }).default({}),
  ollama: z.object({
    enabled: z.boolean().default(false),
    host: z.string().default("127.0.0.1"),
    port: z.number().min(1).max(65535).default(11434),
    version: z.string().trim().min(1).max(64).default("0.18.3"),
    disable_vision: z.boolean().default(false),
  }).default({}),
  /** Optional bridge to official local `codex app-server` for Codex app plugins,
   * including the official Chrome/browser automation plugin. */
  official_agent: z.object({
    enabled: z.boolean().default(false),
    api_key: z.string().trim().min(1).nullable().default(null),
    app_server_url: z.string().trim().refine(isWebSocketUrl, {
      message: "app_server_url must be a ws:// or wss:// URL",
    }).default("ws://127.0.0.1:4500"),
    request_timeout_ms: z.number().int().min(1000).max(300000).default(30000),
    auth: OfficialAgentAuthSchema.default({ type: "none" }),
  }).default({}),
  /** Third-party API provider keys for multi-backend routing. */
  providers: z.object({
    openai: z.object({
      api_key: z.string(),
      base_url: z.string().default("https://api.openai.com/v1"),
    }).optional(),
    anthropic: z.object({
      api_key: z.string(),
      base_url: z.string().optional(),
    }).optional(),
    gemini: z.object({
      api_key: z.string(),
      base_url: z.string().optional(),
    }).optional(),
    /** OpenAI-compatible third-party providers (Groq, DeepSeek, Together, etc.). */
    custom: z.record(
      z.string(),
      z.object({
        api_key: z.string(),
        base_url: z.string(),
        models: z.array(z.string()).default([]),
      }),
    ).default({}),
  }).default({}),
  /** Explicit model → provider name routing table. */
  model_routing: z.record(z.string(), z.string()).default({}),
  /**
   * Refuse to resend a conversation the upstream safety gate already rejected.
   *
   * A policy rejection is a function of the content, so retrying it — on the
   * same account, another account, or after stripping `previous_response_id`
   * — reproduces the rejection and adds another violation report, which is what
   * escalates to an account ban. Disabled by default: it changes request
   * behavior, and the built-in patterns are worth reviewing first.
   * See `src/proxy/policy-rejection.ts` and `src/proxy/conversation-quarantine.ts`.
   */
  policy_guard: z.object({
    enabled: z.boolean().default(false),
    /** Structured `error.code` values that identify a policy rejection. */
    error_codes: z.array(z.string().trim().min(1)).default([
      "cyber_policy",
      "session_blocked_by_cyber_policy",
    ]),
    /** Substring fallbacks for deployments that strip or rewrite the code.
     *  Matched against upstream error output only — never request content. */
    message_patterns: z.array(z.string().trim().min(1)).default([
      "possible cybersecurity risk",
      "high-risk cyber activity",
      "cyber-security policy",
      "网络安全策略屏蔽",
    ]),
    /** Optional narrowing filter: when non-empty, only these HTTP statuses are
     *  eligible to be treated as a policy rejection. Empty (default) means no
     *  restriction. A status never triggers the guard on its own — 403 also
     *  means account ban and 429 also means rate limit — so this can only make
     *  the guard stricter, not looser. Ignored for stream terminal frames,
     *  which carry no HTTP status. */
    status_codes: z.array(z.number().int().min(100).max(599)).default([]),
    /** How long a quarantined conversation stays blocked, in seconds. The
     *  content-prefix check releases it earlier when the history is edited. */
    ttl_seconds: z.number().int().min(1).default(3600),
  }).default({}),
  /** Scheduled keepalive pings to keep accounts' quota windows fresh. */
  account_keepalive: z.object({
    enabled: z.boolean().default(false),
    /** "fixed_times" fires at specific HH:mm each day; "interval" fires every N minutes. */
    mode: z.enum(["fixed_times", "interval"]).default("fixed_times"),
    /** Daily HH:mm fire times (local server time). Used when mode = "fixed_times". */
    fixed_times: z.array(z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, "Must be a valid 24-hour HH:mm value")).default(["07:00", "13:00", "18:00"]),
    /** Minutes between runs. Required when mode = "interval". */
    interval_minutes: z.number().int().positive().nullable().default(null),
    /** Max accounts to ping simultaneously per batch. */
    concurrency: z.number().int().min(1).max(20).default(2),
    /** Milliseconds to wait between batches (throttle upstream traffic). */
    per_account_delay_ms: z.number().int().min(0).max(3_600_000).default(1000),
  }).default({}),
});

export type AppConfig = z.infer<typeof ConfigSchema>;

export const FingerprintSchema = z.object({
  user_agent_template: z.string(),
  auth_domains: z.array(z.string()),
  auth_domain_exclusions: z.array(z.string()),
  header_order: z.array(z.string()),
  default_headers: z.record(z.string()).optional().default({}),
});

export type FingerprintConfig = z.infer<typeof FingerprintSchema>;
