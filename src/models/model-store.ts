/**
 * Model Store — manages model catalog + aliases.
 *
 * Data flow:
 *   1. loadStatic() — load last successful backend snapshot from data/models-cache.yaml
 *   2. applyBackendModelsForPlan() — replace that plan's backend model snapshot
 *   3. getters — runtime reads from mutable state
 *
 * Aliases come only from local `model.aliases`; they are not exposed as models.
 *
 * The ModelStore class owns all state. Module-level free functions delegate
 * to a default instance for backward compatibility.
 */

import { readFileSync, writeFile, existsSync, mkdirSync } from "fs";
import { resolve } from "path";
import yaml from "js-yaml";
import { getConfig } from "../config.js";
import type { AppConfig } from "../config-schema.js";
import { getConfigDir, getDataDir } from "../paths.js";

// ── Types ────────────────────────────────────────────────────────────

/** Service tier metadata as reported by the Codex backend (fast/flex-style). */
export interface CodexServiceTier {
  id: string;
  name: string;
  description: string;
}

/** Upgrade hint from the backend model catalog (slug target + migration copy). */
export interface CodexModelUpgradeInfo {
  model: string;
  migration_markdown?: string;
  retirement_at?: string;
}

/** Raw upgrade payload from the wire: a slug, or an object keyed by model or id. */
export type RawUpgradePayload =
  | string
  | { model?: string; id?: string; migration_markdown?: string; retirement_at?: string }
  | null;

export interface CodexModelInfo {
  id: string;
  displayName: string;
  description: string;
  isDefault: boolean;
  supportedReasoningEfforts: { reasoningEffort: string; description: string }[];
  defaultReasoningEffort: string;
  inputModalities: string[];
  /** Output content types. Defaults to ['text'] when absent (chat models). */
  outputModalities?: string[];
  supportsPersonality: boolean;
  upgrade: string | null;
  /** Full backend upgrade payload (migration copy / retirement), when reported. */
  upgradeInfo?: CodexModelUpgradeInfo;
  /** Maximum total context window in tokens, when known. */
  contextWindow?: number;
  /** Maximum expandable context window reported by the Codex backend, when known. */
  maxContextWindow?: number;
  /** Maximum configurable output token budget, when known. */
  maxOutputTokens?: number;
  /** Token threshold where clients should compact conversation history, when known. */
  autoCompactTokenLimit?: number;
  /** Backend truncation policy limit, when reported. */
  truncationPolicyLimit?: number;
  /** Backend tool-output truncation mode ("tokens" | "bytes"), when reported. */
  truncationPolicyMode?: string;
  /** Share of the context window usable for inputs, as reported by the backend. */
  effectiveContextWindowPercent?: number;
  /** Backend picker visibility ("list" | "hide" | "none"). */
  visibility?: string;
  /** Backend sort priority for the model picker. */
  priority?: number;
  /** Whether the backend serves this model through the API surface. */
  supportedInApi?: boolean;
  /** Shell execution capability ("unified_exec" | "disabled"). */
  shellType?: string;
  /** Service tiers this model can run with, when reported. */
  serviceTiers?: CodexServiceTier[];
  /** Catalog default service tier id, when reported. */
  defaultServiceTier?: string;
  /** Deprecated alias of serviceTiers kept for older backend payloads. */
  additionalSpeedTiers?: string[];
  /** Whether the backend prefers websocket transport for this model. */
  preferWebsockets?: boolean;
  /** Backend catalog specialty (e.g. "cyber"), when reported. */
  modelSpecialty?: string;
  /** Tool execution mode ("direct" | "code_mode" | "code_mode_only"). */
  toolMode?: string;
  /** Multi-agent backend slug selected when this model starts a thread. */
  multiAgentVersion?: string;
  /** Reasoning effort used for multi-agent work when the user selects Ultra. */
  multiAgentReasoningEffort?: string;
  /** Whether the model accepts the verbosity parameter. */
  supportVerbosity?: boolean;
  /** Default verbosity level, when reported. */
  defaultVerbosity?: string;
  /** Apply-patch tool encoding ("freeform"), when reported. */
  applyPatchToolType?: string;
  /** Web-search capability ("text" | "text_and_image"), when reported. */
  webSearchToolType?: string;
  /** Default reasoning summary level, when reported. */
  defaultReasoningSummary?: string;
  /** Whether the model accepts the reasoning.summary parameter. */
  supportsReasoningSummaryParameter?: boolean;
  /** Opaque identifier for compaction-compatible model configurations. */
  compHash?: string;
  /** Tools the backend experiments with for this model, when reported. */
  experimentalSupportedTools?: string[];
  /** Whether the model supports the built-in search tool. */
  supportsSearchTool?: boolean;
  /** First-run availability nudge copy reported by the backend, when present. */
  availabilityNux?: Record<string, unknown> | null;
  /** Backend model prompt/message overrides (instructions template, etc.). */
  modelMessages?: Record<string, unknown> | null;
  /** Minimum Codex CLI version the backend requires for this model. */
  minimalClientVersion?: string;
  /** Whether the model supports original-resolution image detail. */
  supportsImageDetailOriginal?: boolean;
  /** Whether the backend opts this model into Responses Lite wire mode. */
  useResponsesLite?: boolean;
  /** Whether the model accepts mid-turn reasoning effort updates. */
  supportsReasoningEffortUpdates?: boolean;
  /** Whether Node REPL invocations require automatic review. */
  nodeReplAutoReviewRequired?: boolean;
  /** Where this model entry came from */
  source?: "static" | "backend" | "custom" | "runtime";
}

interface ModelsConfig {
  models: CodexModelInfo[];
  aliases: Record<string, string>;
}

interface ModelsCacheConfig extends Partial<ModelsConfig> {
  planSnapshots?: Record<string, CodexModelInfo[]>;
}

/**
 * Raw model entry from backend (fields are optional — format may vary).
 */
export interface BackendModelEntry {
  slug?: string;
  id?: string;
  name?: string;
  display_name?: string;
  description?: string;
  is_default?: boolean;
  default_reasoning_effort?: string;
  default_reasoning_level?: string;
  supported_reasoning_efforts?: Array<{
    reasoning_effort?: string;
    reasoningEffort?: string;
    effort?: string;
    description?: string;
  }>;
  supported_reasoning_levels?: Array<{
    effort?: string;
    description?: string;
  }>;
  input_modalities?: string[];
  output_modalities?: string[];
  supports_personality?: boolean;
  upgrade?: RawUpgradePayload;
  context_window?: number;
  contextWindow?: number;
  max_context_window?: number;
  maxContextWindow?: number;
  max_output_tokens?: number;
  maxOutputTokens?: number;
  auto_compact_token_limit?: number | null;
  autoCompactTokenLimit?: number | null;
  truncation_policy?: {
    mode?: string;
    limit?: number;
  };
  truncationPolicy?: {
    mode?: string;
    limit?: number;
  };
  effective_context_window_percent?: number;
  visibility?: string;
  priority?: number;
  supported_in_api?: boolean;
  shell_type?: string;
  service_tiers?: CodexServiceTier[];
  default_service_tier?: string;
  additional_speed_tiers?: string[];
  prefer_websockets?: boolean;
  model_specialty?: string;
  tool_mode?: string;
  multi_agent_version?: string;
  multi_agent_reasoning_effort?: string;
  support_verbosity?: boolean;
  default_verbosity?: string;
  apply_patch_tool_type?: string;
  web_search_tool_type?: string;
  default_reasoning_summary?: string;
  supports_reasoning_summary_parameter?: boolean;
  comp_hash?: string;
  experimental_supported_tools?: string[];
  supports_search_tool?: boolean;
  availability_nux?: Record<string, unknown> | null;
  model_messages?: Record<string, unknown> | null;
  minimal_client_version?: string;
  supports_image_detail_original?: boolean;
  use_responses_lite?: boolean;
  supports_reasoning_effort_updates?: boolean;
  node_repl_auto_review_required?: boolean;
  available_in_plans?: string[];
}

type ConfiguredCustomModel = AppConfig["model"]["custom_models"][number];

export interface ParsedModelName {
  modelId: string;
  serviceTier: string | null;
  reasoningEffort: string | null;
}

/** Intermediate type with explicit efforts flag for merge logic. */
interface NormalizedModelWithMeta extends CodexModelInfo {
  _hasExplicitEfforts: boolean;
}

// ── Constants ────────────────────────────────────────────────────────

const SERVICE_TIER_SUFFIXES = new Set(["fast", "flex"]);
const EFFORT_SUFFIXES = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
/** ChatGPT UI selectors that are not valid Codex model IDs. */
const CHATGPT_ONLY_MODEL_IDS = new Set(["auto"]);

export const KNOWN_OFFICIAL_MODELS: ReadonlyMap<string, CodexModelInfo> = new Map<string, CodexModelInfo>([
  [
    "gpt-6.3-astra",
    {
      id: "gpt-6.3-astra",
      displayName: "GPT-6.3-Astra",
      description: "Our most capable and intuitive model. Requires Codex CLI >= 0.177.0.",
      isDefault: false,
      contextWindow: 272000,
      maxContextWindow: 872000,
      maxOutputTokens: 128000,
      inputModalities: ["text", "image", "audio"],
      outputModalities: ["text"],
      supportedReasoningEfforts: [
        { reasoningEffort: "low", description: "Fast responses with lighter reasoning" },
        { reasoningEffort: "medium", description: "Balances speed and reasoning depth for everyday tasks" },
        { reasoningEffort: "high", description: "Greater reasoning depth for complex problems" },
        { reasoningEffort: "xhigh", description: "Extra high reasoning depth for complex problems" },
        { reasoningEffort: "max", description: "Maximum reasoning depth for the hardest problems" },
        { reasoningEffort: "ultra", description: "Maximum reasoning with automatic task delegation" },
        { reasoningEffort: "persistent", description: "Keep working on long-running tasks" },
      ],
      defaultReasoningEffort: "low",
      supportsPersonality: false,
      supportedInApi: true,
      priority: 1,
      minimalClientVersion: "0.177.0",
      supportsImageDetailOriginal: true,
      useResponsesLite: true,
      supportsReasoningEffortUpdates: true,
      nodeReplAutoReviewRequired: true,
      upgrade: null,
      source: "static",
    },
  ],
  [
    "gpt-6.2-sol",
    {
      id: "gpt-6.2-sol",
      displayName: "GPT-6.2-Sol",
      description: "Fast, go-to model for coding and everyday work. Requires Codex CLI >= 0.166.0.",
      isDefault: false,
      contextWindow: 500000,
      maxContextWindow: 872000,
      maxOutputTokens: 128000,
      inputModalities: ["text", "image"],
      outputModalities: ["text"],
      supportedReasoningEfforts: [
        { reasoningEffort: "low", description: "Fast responses with lighter reasoning" },
        { reasoningEffort: "medium", description: "Balances speed and reasoning depth for everyday tasks" },
        { reasoningEffort: "high", description: "Greater reasoning depth for complex problems" },
        { reasoningEffort: "xhigh", description: "Extra high reasoning depth for complex problems" },
        { reasoningEffort: "max", description: "Maximum reasoning depth for the hardest problems" },
        { reasoningEffort: "ultra", description: "Maximum reasoning with automatic task delegation" },
      ],
      defaultReasoningEffort: "low",
      supportsPersonality: false,
      supportedInApi: true,
      priority: 2,
      minimalClientVersion: "0.166.0",
      upgrade: null,
      source: "static",
    },
  ],
  [
    "gpt-6.2-astra",
    {
      id: "gpt-6.2-astra",
      displayName: "GPT-6.2-Astra",
      description: "Previous generation model for complex coding and professional work. Requires Codex CLI >= 0.166.0.",
      isDefault: false,
      contextWindow: 272000,
      maxContextWindow: 872000,
      maxOutputTokens: 128000,
      inputModalities: ["text", "image"],
      outputModalities: ["text"],
      supportedReasoningEfforts: [
        { reasoningEffort: "low", description: "Fast responses with lighter reasoning" },
        { reasoningEffort: "medium", description: "Balances speed and reasoning depth for everyday tasks" },
        { reasoningEffort: "high", description: "Greater reasoning depth for complex problems" },
        { reasoningEffort: "xhigh", description: "Extra high reasoning depth for complex problems" },
        { reasoningEffort: "max", description: "Maximum reasoning depth for the hardest problems" },
        { reasoningEffort: "ultra", description: "Maximum reasoning with automatic task delegation" },
      ],
      defaultReasoningEffort: "low",
      supportsPersonality: false,
      supportedInApi: true,
      priority: 3,
      minimalClientVersion: "0.166.0",
      upgrade: null,
      source: "static",
    },
  ],
  [
    "gpt-6.1-terra",
    {
      id: "gpt-6.1-terra",
      displayName: "GPT-6.1 Terra",
      description: "Efficient model that excels at visual understanding and computer use. Requires Codex CLI >= 0.153.0.",
      isDefault: false,
      contextWindow: 500000,
      maxContextWindow: 872000,
      maxOutputTokens: 128000,
      inputModalities: ["text", "image"],
      outputModalities: ["text"],
      supportedReasoningEfforts: [
        { reasoningEffort: "low", description: "Fast responses with lighter reasoning" },
        { reasoningEffort: "medium", description: "Balances speed and reasoning depth for everyday tasks" },
        { reasoningEffort: "high", description: "Greater reasoning depth for complex problems" },
        { reasoningEffort: "xhigh", description: "Extra high reasoning depth for complex problems" },
        { reasoningEffort: "max", description: "Maximum reasoning depth for the hardest problems" },
        { reasoningEffort: "ultra", description: "Maximum reasoning with automatic task delegation" },
      ],
      defaultReasoningEffort: "low",
      supportsPersonality: false,
      supportedInApi: true,
      priority: 4,
      minimalClientVersion: "0.153.0",
      upgrade: null,
      source: "static",
    },
  ],
  [
    "gpt-6.1-sol",
    {
      id: "gpt-6.1-sol",
      displayName: "GPT-6.1-Sol",
      description: "Previous generation model for coding and everyday work. Requires Codex CLI >= 0.153.0.",
      isDefault: false,
      contextWindow: 500000,
      maxContextWindow: 872000,
      maxOutputTokens: 128000,
      inputModalities: ["text", "image"],
      outputModalities: ["text"],
      supportedReasoningEfforts: [
        { reasoningEffort: "low", description: "Fast responses with lighter reasoning" },
        { reasoningEffort: "medium", description: "Balances speed and reasoning depth for everyday tasks" },
        { reasoningEffort: "high", description: "Greater reasoning depth for complex problems" },
        { reasoningEffort: "xhigh", description: "Extra high reasoning depth for complex problems" },
        { reasoningEffort: "max", description: "Maximum reasoning depth for the hardest problems" },
        { reasoningEffort: "ultra", description: "Maximum reasoning with automatic task delegation" },
      ],
      defaultReasoningEffort: "low",
      supportsPersonality: false,
      supportedInApi: true,
      priority: 5,
      minimalClientVersion: "0.153.0",
      upgrade: null,
      source: "static",
    },
  ],
  [
    "gpt-6-astra",
    {
      id: "gpt-6-astra",
      displayName: "GPT-6 Astra",
      description: "Previous generation model for complex coding and professional work. Requires Codex CLI >= 0.153.0.",
      isDefault: false,
      contextWindow: 272000,
      maxContextWindow: 872000,
      maxOutputTokens: 128000,
      inputModalities: ["text", "image"],
      outputModalities: ["text"],
      supportedReasoningEfforts: [
        { reasoningEffort: "low", description: "Fast responses with lighter reasoning" },
        { reasoningEffort: "medium", description: "Balances speed and reasoning depth for everyday tasks" },
        { reasoningEffort: "high", description: "Greater reasoning depth for complex problems" },
        { reasoningEffort: "xhigh", description: "Extra high reasoning depth for complex problems" },
        { reasoningEffort: "max", description: "Maximum reasoning depth for the hardest problems" },
        { reasoningEffort: "ultra", description: "Maximum reasoning with automatic task delegation" },
      ],
      defaultReasoningEffort: "low",
      supportsPersonality: false,
      supportedInApi: true,
      priority: 6,
      minimalClientVersion: "0.153.0",
      upgrade: null,
      source: "static",
    },
  ],
  [
    "gpt-6-sol",
    {
      id: "gpt-6-sol",
      displayName: "GPT-6-Sol",
      description: "Legacy model for coding and everyday work. Requires Codex CLI >= 0.155.0.",
      isDefault: false,
      contextWindow: 272000,
      maxContextWindow: 872000,
      maxOutputTokens: 128000,
      inputModalities: ["text", "image"],
      outputModalities: ["text"],
      supportedReasoningEfforts: [
        { reasoningEffort: "low", description: "Fast responses with lighter reasoning" },
        { reasoningEffort: "medium", description: "Balances speed and reasoning depth for everyday tasks" },
        { reasoningEffort: "high", description: "Greater reasoning depth for complex problems" },
        { reasoningEffort: "xhigh", description: "Extra high reasoning depth for complex problems" },
        { reasoningEffort: "max", description: "Maximum reasoning depth for the hardest problems" },
        { reasoningEffort: "ultra", description: "Maximum reasoning with automatic task delegation" },
      ],
      defaultReasoningEffort: "medium",
      supportsPersonality: false,
      supportedInApi: true,
      priority: 7,
      minimalClientVersion: "0.155.0",
      upgrade: null,
      source: "static",
    },
  ],
  [
    "gpt-6-luna",
    {
      id: "gpt-6-luna",
      displayName: "GPT-6-Luna",
      description: "Fast and affordable model for easier tasks. Requires Codex CLI >= 0.155.0.",
      isDefault: false,
      contextWindow: 272000,
      maxContextWindow: 872000,
      maxOutputTokens: 128000,
      inputModalities: ["text", "image"],
      outputModalities: ["text"],
      supportedReasoningEfforts: [
        { reasoningEffort: "low", description: "Fast responses with lighter reasoning" },
        { reasoningEffort: "medium", description: "Balances speed and reasoning depth for everyday tasks" },
        { reasoningEffort: "high", description: "Greater reasoning depth for complex problems" },
        { reasoningEffort: "xhigh", description: "Extra high reasoning depth for complex problems" },
        { reasoningEffort: "max", description: "Maximum reasoning depth for the hardest problems" },
      ],
      defaultReasoningEffort: "medium",
      supportsPersonality: false,
      supportedInApi: true,
      priority: 8,
      minimalClientVersion: "0.155.0",
      upgrade: null,
      source: "static",
    },
  ],
]);

export const BUILTIN_MODEL_ALIASES: Readonly<Record<string, string>> = {
  "gpt-6": "gpt-6-astra",
  "gpt-6.2": "gpt-6.2-sol",
  "gpt-6.3": "gpt-6.3-astra",
};

/**
 * Pseudo plan used for the credential-free official catalog sync.
 *
 * It is not an account plan: models registered here must never be used for
 * account routing (no account has this plan type), so the plan index skips it.
 */
export const OFFICIAL_CATALOG_PLAN = "official";

function isAdmittedBackendModel(model: Pick<CodexModelInfo, "id">): boolean {
  return !CHATGPT_ONLY_MODEL_IDS.has(model.id);
}

export function stripKnownModelSuffixes(input: string): {
  modelName: string;
  serviceTier: string | null;
  reasoningEffort: string | null;
} {
  let remaining = input.trim();
  let serviceTier: string | null = null;
  let reasoningEffort: string | null = null;

  for (const tier of SERVICE_TIER_SUFFIXES) {
    if (remaining.endsWith(`-${tier}`)) {
      serviceTier = tier;
      remaining = remaining.slice(0, -(tier.length + 1));
      break;
    }
  }

  for (const effort of EFFORT_SUFFIXES) {
    if (remaining.endsWith(`-${effort}`)) {
      reasoningEffort = effort;
      remaining = remaining.slice(0, -(effort.length + 1));
      break;
    }
  }

  return { modelName: remaining, serviceTier, reasoningEffort };
}

function normalizeAliases(input: Record<string, string> | undefined): Record<string, string> {
  const aliases: Record<string, string> = {};
  if (!input) return aliases;
  for (const [rawKey, rawValue] of Object.entries(input)) {
    const key = rawKey.trim();
    const value = rawValue.trim();
    if (key && value) aliases[key] = value;
  }
  return aliases;
}

/**
 * Whether a model name matches the shape of an official Codex/OpenAI model,
 * e.g. `gpt-6-astra`, `gpt-5.6-sol`, `gpt-oss-*`, `codex-mini`, `o1`/`o3`/`o4`.
 *
 * This is a *shape* check, not an allowlist. It lets newly released models that
 * aren't in the local catalog yet be routed upstream without a per-model code
 * change. Whether a given name is actually served is decided by the upstream
 * backend. Mirrors the regex used in `UpstreamRouter#isKnownCodexModel` so both
 * code paths agree on what is "official-looking".
 */
const OFFICIAL_MODEL_SHAPE = /^(?:gpt|codex|o\d[\w.-]*)/i;

function isOfficialCodexShape(modelId: string): boolean {
  return OFFICIAL_MODEL_SHAPE.test(modelId.trim());
}

// ── Class ────────────────────────────────────────────────────────────

export class ModelStore {
  private catalog: CodexModelInfo[] = [];
  private aliases: Record<string, string> = {};
  private lastFetchTime: string | null = null;
  private planModelMap = new Map<string, Set<string>>();
  private planModelSnapshots = new Map<string, CodexModelInfo[]>();
  private modelPlanIndex = new Map<string, Set<string>>();
  private defaultModelFn: () => string;

  constructor(defaultModelFn?: () => string) {
    this.defaultModelFn = defaultModelFn ?? (() => getConfig().model.default);
  }

  // ── Static loading ──────────────────────────────────────────────

  loadStatic(configDir?: string): void {
    const dir = configDir ?? getConfigDir();
    const configPath = resolve(dir, "models.yaml");
    const raw = yaml.load(readFileSync(configPath, "utf-8")) as ModelsConfig;

    this.catalog = (raw.models ?? []).map((m) => ({ ...m, source: "static" as const }));
    this.aliases = this.getConfiguredAliases();
    this.planModelMap = new Map();
    this.planModelSnapshots = new Map();
    this.modelPlanIndex = new Map();

    try {
      const cachePath = resolve(getDataDir(), "models-cache.yaml");
      if (existsSync(cachePath)) {
        const cached = yaml.load(readFileSync(cachePath, "utf-8")) as ModelsCacheConfig;
        const planSnapshots = cached.planSnapshots ?? null;
        if (planSnapshots) {
          for (const [planType, models] of Object.entries(planSnapshots)) {
            const backendModels = models
              .filter(isAdmittedBackendModel)
              .map(sanitizeCachedModel)
              .map((m) => ({ ...m, source: "backend" as const }));
            this.planModelSnapshots.set(planType, backendModels);
            this.planModelMap.set(planType, new Set(backendModels.map((m) => m.id)));
          }
          // The credential-free official fallback must not linger once real
          // account snapshots are cached — it would keep advertising models
          // the accounts may not be entitled to.
          if (this.hasAccountSnapshots()) {
            this.planModelSnapshots.delete(OFFICIAL_CATALOG_PLAN);
            this.planModelMap.delete(OFFICIAL_CATALOG_PLAN);
          }
          this.rebuildCatalogFromPlanSnapshots();
          console.log(`[ModelStore] Loaded ${this.catalog.length} cached backend models from data/models-cache.yaml`);
        } else {
          const cachedModels = (cached.models ?? []).filter(isAdmittedBackendModel);
          this.catalog = cachedModels.map(sanitizeCachedModel).map((m) => ({ ...m, source: "backend" as const }));
          if (this.catalog.length > 0) {
            this.planModelSnapshots.set("cache", this.catalog.map((m) => ({ ...m })));
            this.planModelMap.set("cache", new Set(this.catalog.map((m) => m.id)));
            this.rebuildPlanIndex();
            console.log(`[ModelStore] Loaded ${this.catalog.length} cached backend models from data/models-cache.yaml`);
          }
        }
      }
    } catch {
      // Cache missing or corrupt — safe to ignore, backend fetch will repopulate
    }

    const customCount = this.applyConfiguredCustomModels();
    if (customCount > 0) {
      console.log(`[ModelStore] Applied ${customCount} custom models from local config`);
    }
    console.log(`[ModelStore] Loaded ${this.catalog.length} models, ${Object.keys(this.aliases).length} configured aliases`);
  }

  // ── Backend merge ───────────────────────────────────────────────

  applyBackendModels(backendModels: BackendModelEntry[]): void {
    this.applyBackendModelsForPlan("default", backendModels);
  }

  applyBackendModelsForPlan(planType: string, backendModels: BackendModelEntry[]): void {
    const models = backendModels
      .map((raw) => stripNormalizeMetadata(normalizeBackendModel(raw)))
      .filter(isAdmittedBackendModel);
    const admittedIds = new Set(models.map((model) => model.id));

    this.planModelSnapshots.delete(planType);
    this.planModelMap.delete(planType);
    this.planModelSnapshots.set(planType, models);
    this.planModelMap.set(planType, admittedIds);
    this.rebuildCatalogFromPlanSnapshots();
    this.lastFetchTime = new Date().toISOString();

    console.log(`[ModelStore] Plan "${planType}": ${admittedIds.size} admitted models, ${this.planModelMap.size} plans tracked`);
    console.log(`[ModelStore] Rebuilt ${this.catalog.length} models from backend snapshots`);
    this.syncCache();
  }

  // ── Getters ─────────────────────────────────────────────────────

  getModelPlanTypes(modelId: string): string[] {
    return [...(this.modelPlanIndex.get(modelId) ?? [])];
  }

  isPlanFetched(planType: string): boolean {
    return this.planModelMap.has(planType);
  }

  /**
   * Whether any authenticated backend snapshot (per plan) is present.
   *
   * The official catalog pseudo-plan is excluded: it is a credential-free
   * fallback and must not mask "we have never talked to a real account".
   */
  hasAccountSnapshots(): boolean {
    for (const planType of this.planModelSnapshots.keys()) {
      if (planType !== OFFICIAL_CATALOG_PLAN) return true;
    }
    return false;
  }

  /** Drop one plan snapshot (used to retire the official fallback). */
  removePlanSnapshot(planType: string): void {
    if (!this.planModelSnapshots.has(planType) && !this.planModelMap.has(planType)) return;
    this.planModelSnapshots.delete(planType);
    this.planModelMap.delete(planType);
    this.rebuildCatalogFromPlanSnapshots();
    this.syncCache();
  }

  /**
   * Drop all plan snapshots whose planType is not in `activePlans`.
   * Rebuilds the catalog and syncs models-cache.yaml once if any were removed.
   */
  prunePlanSnapshots(activePlans: ReadonlySet<string>): string[] {
    const removed: string[] = [];
    const trackedPlans = new Set<string>([
      ...this.planModelSnapshots.keys(),
      ...this.planModelMap.keys(),
    ]);
    for (const planType of trackedPlans) {
      if (activePlans.has(planType)) continue;
      this.planModelSnapshots.delete(planType);
      this.planModelMap.delete(planType);
      removed.push(planType);
    }
    if (removed.length > 0) {
      this.rebuildCatalogFromPlanSnapshots();
      this.syncCache();
    }
    return removed;
  }

  resolveModelId(input: string): string {
    const trimmed = input.trim();
    const resolved = this.resolveAliasChain(trimmed);
    if (resolved !== trimmed) return resolved;
    if (this.catalog.some((m) => m.id === resolved)) return resolved;
    // The bare `codex` sentinel means "use the default model", not a literal ID.
    if (resolved === "codex") return this.defaultModelFn();
    // Recognized-but-not-catalogued official models route as-is rather than
    // silently falling back to the default model (shape check from #776).
    if (isOfficialCodexShape(resolved)) return resolved;
    return this.defaultModelFn();
  }

  isRecognizedModelName(input: string): boolean {
    const trimmed = input.trim();
    if (!trimmed) return false;

    if (
      this.aliases[trimmed]
      || this.catalog.some((m) => m.id === trimmed)
      || isOfficialCodexShape(trimmed)
    ) {
      return true;
    }

    const stripped = stripKnownModelSuffixes(trimmed);
    if (
      stripped.modelName === trimmed
      || (!stripped.serviceTier && !stripped.reasoningEffort)
    ) {
      return false;
    }

    return !!this.aliases[stripped.modelName]
      || this.catalog.some((m) => m.id === stripped.modelName)
      || isOfficialCodexShape(stripped.modelName);
  }

  parseModelName(input: string): ParsedModelName {
    const trimmed = input.trim();

    if (
      this.aliases[trimmed]
      || this.catalog.some((m) => m.id === trimmed)
    ) {
      return { modelId: this.resolveModelId(trimmed), serviceTier: null, reasoningEffort: null };
    }

    const stripped = stripKnownModelSuffixes(trimmed);
    const modelId = this.resolveModelId(stripped.modelName);
    const { serviceTier, reasoningEffort } = stripped;
    return { modelId, serviceTier, reasoningEffort };
  }

  buildDisplayModelName(parsed: ParsedModelName): string {
    let name = parsed.modelId;
    if (parsed.reasoningEffort) name += `-${parsed.reasoningEffort}`;
    if (parsed.serviceTier) name += `-${parsed.serviceTier}`;
    return name;
  }

  getModelInfo(modelId: string): CodexModelInfo | undefined {
    const key = BUILTIN_MODEL_ALIASES[modelId] ?? modelId;
    return this.catalog.find((m) => m.id === key) ?? KNOWN_OFFICIAL_MODELS.get(key);
  }

  getModelCatalog(): CodexModelInfo[] {
    const staticModels = [...KNOWN_OFFICIAL_MODELS.values()].filter(
      (m) => !this.catalog.some((c) => c.id === m.id),
    );
    return [...this.catalog, ...staticModels];
  }

  getModelAliases(): Record<string, string> {
    return { ...this.aliases };
  }

  getModelStoreDebug(): {
    totalModels: number;
    backendModels: number;
    staticOnlyModels: number;
    aliasCount: number;
    lastFetchTime: string | null;
    models: Array<{ id: string; source: string }>;
    planMap: Record<string, string[]>;
  } {
    const backendCount = this.catalog.filter((m) => m.source === "backend").length;
    const planMap: Record<string, string[]> = {};
    for (const [planType, modelIds] of this.planModelMap) {
      planMap[planType] = [...modelIds];
    }
    return {
      totalModels: this.catalog.length,
      backendModels: backendCount,
      staticOnlyModels: this.catalog.length - backendCount,
      aliasCount: Object.keys(this.aliases).length,
      lastFetchTime: this.lastFetchTime,
      models: this.catalog.map((m) => ({ id: m.id, source: m.source ?? "static" })),
      planMap,
    };
  }

  // ── Private ─────────────────────────────────────────────────────

  private syncCache(): void {
    const dataDir = getDataDir();
    const cachePath = resolve(dataDir, "models-cache.yaml");
    const today = new Date().toISOString().slice(0, 10);

    const planSnapshots: Record<string, CodexModelInfo[]> = {};
    for (const [planType, models] of this.planModelSnapshots) {
      planSnapshots[planType] = models.map(({ source: _s, ...rest }) => rest);
    }
    const modelCount = Object.values(planSnapshots).reduce((total, models) => total + models.length, 0);

    const header = [
      "# Codex model cache",
      "#",
      "# Auto-synced by model-store from backend fetch results.",
      "# This is a runtime cache — do NOT commit to git.",
      "#",
      `# Last updated: ${today}`,
      "",
    ].join("\n");

    const body = yaml.dump(
      { planSnapshots, aliases: {} },
      { lineWidth: 120, noRefs: true, sortKeys: false },
    );

    try {
      mkdirSync(dataDir, { recursive: true });
    } catch {
      // already exists
    }

    writeFile(cachePath, header + body, "utf-8", (err) => {
      if (err) {
        console.warn(`[ModelStore] Failed to sync models cache: ${err.message}`);
      } else {
        console.log(`[ModelStore] Synced ${modelCount} models to data/models-cache.yaml`);
      }
    });
  }

  private getConfiguredAliases(): Record<string, string> {
    try {
      return normalizeAliases(getConfig().model.aliases);
    } catch {
      return {};
    }
  }

  private getConfiguredCustomModels(): ConfiguredCustomModel[] {
    try {
      const customModels = getConfig().model.custom_models;
      return Array.isArray(customModels) ? customModels : [];
    } catch {
      return [];
    }
  }

  private applyConfiguredCustomModels(): number {
    let applied = 0;

    for (const raw of this.getConfiguredCustomModels()) {
      const model = normalizeCustomModel(raw);
      if (!model) continue;

      const existingIndex = this.catalog.findIndex((entry) => entry.id === model.id);
      if (existingIndex >= 0) {
        this.catalog[existingIndex] = model;
      } else {
        this.catalog.push(model);
      }
      applied++;
    }

    return applied;
  }

  private rebuildCatalogFromPlanSnapshots(): void {
    const modelsById = new Map<string, CodexModelInfo>();
    for (const models of this.planModelSnapshots.values()) {
      for (const model of models) {
        modelsById.set(model.id, { ...model, source: "backend" });
      }
    }
    this.catalog = [...modelsById.values()];
    this.applyConfiguredCustomModels();
    this.rebuildPlanIndex();
  }

  private rebuildPlanIndex(): void {
    this.modelPlanIndex = new Map();
    for (const [plan, modelIds] of this.planModelMap) {
      // The official catalog is not an account plan: indexing it would make
      // `getModelPlanTypes()` report "official" and account-lifecycle would
      // then find no eligible account for those models.
      if (plan === OFFICIAL_CATALOG_PLAN) continue;
      for (const id of modelIds) {
        let plans = this.modelPlanIndex.get(id);
        if (!plans) {
          plans = new Set();
          this.modelPlanIndex.set(id, plans);
        }
        plans.add(plan);
      }
    }
  }

  private resolveAliasChain(input: string): string {
    let current = input.trim();
    const seen = new Set<string>();

    for (let depth = 0; depth < 20; depth++) {
      const target = (this.aliases[current] ?? BUILTIN_MODEL_ALIASES[current])?.trim();
      if (!target) return current;
      if (seen.has(current) || seen.has(target)) return input.trim();
      seen.add(current);
      current = target;
    }

    return input.trim();
  }
}

// ── Helpers (module-level, stateless) ─────────────────────────────

function stripNormalizeMetadata(model: NormalizedModelWithMeta): CodexModelInfo {
  const { _hasExplicitEfforts: _meta, ...info } = model;
  return info;
}

/**
 * Normalize an upgrade payload to a slug plus optional migration info.
 *
 * Older payloads carry a plain slug string; current ones send an object
 * ({model, migration_markdown, retirement_at}). Some cached snapshots from
 * earlier versions store that object verbatim in the string-typed field, so
 * cache loading sanitizes through here too. Null/empty input yields null.
 */
function normalizeUpgrade(raw: unknown): Pick<CodexModelInfo, "upgrade" | "upgradeInfo"> {
  if (typeof raw === "string") {
    const slug = raw.trim();
    return { upgrade: slug || null };
  }
  if (raw && typeof raw === "object") {
    const payload = raw as { model?: unknown; id?: unknown; migration_markdown?: unknown; retirement_at?: unknown };
    const slug = (typeof payload.model === "string" ? payload.model : typeof payload.id === "string" ? payload.id : "").trim();
    if (!slug) return { upgrade: null };
    const info: CodexModelUpgradeInfo = { model: slug };
    if (typeof payload.migration_markdown === "string") info.migration_markdown = payload.migration_markdown;
    if (typeof payload.retirement_at === "string") info.retirement_at = payload.retirement_at;
    return { upgrade: slug, upgradeInfo: info };
  }
  return { upgrade: null };
}

/** Load-time guard for cached YAML snapshots that predate field-level normalization. */
function sanitizeCachedModel(model: CodexModelInfo): CodexModelInfo {
  const { upgrade, upgradeInfo } = normalizeUpgrade(model.upgrade);
  return {
    ...model,
    upgrade,
    upgradeInfo: upgradeInfo ?? (upgrade && model.upgradeInfo?.model === upgrade ? model.upgradeInfo : undefined),
  };
}

function normalizeBackendModel(raw: BackendModelEntry): NormalizedModelWithMeta {
  const id = raw.slug ?? raw.id ?? raw.name ?? "unknown";

  const rawEfforts = raw.supported_reasoning_efforts ?? [];
  const rawLevels = raw.supported_reasoning_levels ?? [];
  const hasExplicitEfforts = rawEfforts.length > 0 || rawLevels.length > 0;

  const efforts = rawEfforts.length > 0
    ? rawEfforts.map((e) => ({
        reasoningEffort: e.reasoningEffort ?? e.reasoning_effort ?? e.effort ?? "medium",
        description: e.description ?? "",
      }))
    : rawLevels.map((e) => ({
        reasoningEffort: e.effort ?? "medium",
        description: e.description ?? "",
      }));

  const out: NormalizedModelWithMeta = {
    id,
    displayName: raw.display_name ?? raw.name ?? id,
    description: raw.description ?? "",
    isDefault: raw.is_default ?? false,
    supportedReasoningEfforts: efforts.length > 0
      ? efforts
      : [{ reasoningEffort: "medium", description: "Default" }],
    defaultReasoningEffort: raw.default_reasoning_effort ?? raw.default_reasoning_level ?? "medium",
    inputModalities: raw.input_modalities ?? ["text"],
    supportsPersonality: raw.supports_personality ?? false,
    upgrade: null,
    source: "backend",
    _hasExplicitEfforts: hasExplicitEfforts,
  };
  // Upgrade arrived as a plain slug in older payloads and as an object
  // ({model, migration_markdown, retirement_at}) in current ones.
  const { upgrade, upgradeInfo } = normalizeUpgrade(raw.upgrade);
  out.upgrade = upgrade;
  if (upgradeInfo) out.upgradeInfo = upgradeInfo;
  if (typeof raw.truncation_policy?.limit === "number") {
    out.truncationPolicyLimit = raw.truncation_policy.limit;
    if (typeof raw.truncation_policy.mode === "string") out.truncationPolicyMode = raw.truncation_policy.mode;
  } else if (typeof raw.truncationPolicy?.limit === "number") {
    out.truncationPolicyLimit = raw.truncationPolicy.limit;
    if (typeof raw.truncationPolicy.mode === "string") out.truncationPolicyMode = raw.truncationPolicy.mode;
  }
  if (typeof raw.effective_context_window_percent === "number") {
    out.effectiveContextWindowPercent = raw.effective_context_window_percent;
  }
  if (typeof raw.visibility === "string") out.visibility = raw.visibility;
  if (typeof raw.priority === "number") out.priority = raw.priority;
  if (typeof raw.supported_in_api === "boolean") out.supportedInApi = raw.supported_in_api;
  if (typeof raw.shell_type === "string") out.shellType = raw.shell_type;
  if (Array.isArray(raw.service_tiers)) out.serviceTiers = raw.service_tiers;
  if (typeof raw.default_service_tier === "string") out.defaultServiceTier = raw.default_service_tier;
  if (Array.isArray(raw.additional_speed_tiers)) out.additionalSpeedTiers = raw.additional_speed_tiers;
  if (typeof raw.prefer_websockets === "boolean") out.preferWebsockets = raw.prefer_websockets;
  if (typeof raw.model_specialty === "string") out.modelSpecialty = raw.model_specialty;
  if (typeof raw.tool_mode === "string") out.toolMode = raw.tool_mode;
  if (typeof raw.multi_agent_version === "string") out.multiAgentVersion = raw.multi_agent_version;
  if (typeof raw.multi_agent_reasoning_effort === "string") {
    out.multiAgentReasoningEffort = raw.multi_agent_reasoning_effort;
  }
  if (typeof raw.support_verbosity === "boolean") out.supportVerbosity = raw.support_verbosity;
  if (typeof raw.default_verbosity === "string") out.defaultVerbosity = raw.default_verbosity;
  if (typeof raw.apply_patch_tool_type === "string") out.applyPatchToolType = raw.apply_patch_tool_type;
  if (typeof raw.web_search_tool_type === "string") out.webSearchToolType = raw.web_search_tool_type;
  if (typeof raw.default_reasoning_summary === "string") out.defaultReasoningSummary = raw.default_reasoning_summary;
  if (typeof raw.supports_reasoning_summary_parameter === "boolean") {
    out.supportsReasoningSummaryParameter = raw.supports_reasoning_summary_parameter;
  }
  if (typeof raw.comp_hash === "string") out.compHash = raw.comp_hash;
  if (Array.isArray(raw.experimental_supported_tools)) out.experimentalSupportedTools = raw.experimental_supported_tools;
  if (typeof raw.supports_search_tool === "boolean") out.supportsSearchTool = raw.supports_search_tool;
  // Codex catalog passthrough fields: keep whatever the backend sent, and let
  // the serializer emit null (or omit the key) when the backend did not.
  if (raw.availability_nux && typeof raw.availability_nux === "object" && !Array.isArray(raw.availability_nux)) {
    out.availabilityNux = raw.availability_nux;
  }
  if (raw.model_messages && typeof raw.model_messages === "object" && !Array.isArray(raw.model_messages)) {
    out.modelMessages = raw.model_messages;
  }
  if (typeof raw.minimal_client_version === "string" && raw.minimal_client_version.trim()) {
    out.minimalClientVersion = raw.minimal_client_version.trim();
  }
  if (typeof raw.supports_image_detail_original === "boolean") {
    out.supportsImageDetailOriginal = raw.supports_image_detail_original;
  }
  if (typeof raw.use_responses_lite === "boolean") {
    out.useResponsesLite = raw.use_responses_lite;
  }
  if (typeof raw.supports_reasoning_effort_updates === "boolean") {
    out.supportsReasoningEffortUpdates = raw.supports_reasoning_effort_updates;
  }
  if (typeof raw.node_repl_auto_review_required === "boolean") {
    out.nodeReplAutoReviewRequired = raw.node_repl_auto_review_required;
  }
  // Only set outputModalities when backend provided it — otherwise the spread
  // in applyBackendModels would clobber the static catalog value with undefined.
  if (raw.output_modalities) out.outputModalities = raw.output_modalities;
  if (typeof raw.context_window === "number") {
    out.contextWindow = raw.context_window;
  } else if (typeof raw.contextWindow === "number") {
    out.contextWindow = raw.contextWindow;
  }
  if (typeof raw.max_context_window === "number") {
    out.maxContextWindow = raw.max_context_window;
  } else if (typeof raw.maxContextWindow === "number") {
    out.maxContextWindow = raw.maxContextWindow;
  }
  if (typeof raw.max_output_tokens === "number") {
    out.maxOutputTokens = raw.max_output_tokens;
  } else if (typeof raw.maxOutputTokens === "number") {
    out.maxOutputTokens = raw.maxOutputTokens;
  }
  if (typeof raw.auto_compact_token_limit === "number") {
    out.autoCompactTokenLimit = raw.auto_compact_token_limit;
  } else if (typeof raw.autoCompactTokenLimit === "number") {
    out.autoCompactTokenLimit = raw.autoCompactTokenLimit;
  }
  return out;
}

function normalizeCustomModel(raw: ConfiguredCustomModel): CodexModelInfo | null {
  if (typeof raw === "string") {
    const id = raw.trim();
    if (!id) return null;

    return buildCustomModel({
      id,
      displayName: id,
      description: "Custom Codex-compatible model",
      supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Default" }],
      defaultReasoningEffort: "medium",
      inputModalities: ["text"],
      outputModalities: ["text"],
      supportsPersonality: false,
    });
  }

  const id = raw.id.trim();
  if (!id) return null;

  const supportedReasoningEfforts = (raw.supported_reasoning_efforts ?? ["medium"]).map((effort) => {
    const reasoningEffort = effort.trim();
    return { reasoningEffort, description: reasoningEffort };
  });

  const model = buildCustomModel({
    id,
    displayName: raw.display_name ?? id,
    description: raw.description ?? "Custom Codex-compatible model",
    supportedReasoningEfforts,
    defaultReasoningEffort: raw.default_reasoning_effort ?? "medium",
    inputModalities: raw.input_modalities ?? ["text"],
    outputModalities: raw.output_modalities ?? ["text"],
    supportsPersonality: raw.supports_personality ?? false,
  });

  if (typeof raw.context_window === "number") model.contextWindow = raw.context_window;
  if (typeof raw.max_context_window === "number") model.maxContextWindow = raw.max_context_window;
  if (typeof raw.max_output_tokens === "number") model.maxOutputTokens = raw.max_output_tokens;
  if (typeof raw.truncation_policy_limit === "number") model.truncationPolicyLimit = raw.truncation_policy_limit;

  return model;
}

function buildCustomModel(
  input: Pick<
    CodexModelInfo,
    | "id"
    | "displayName"
    | "description"
    | "supportedReasoningEfforts"
    | "defaultReasoningEffort"
    | "inputModalities"
    | "outputModalities"
    | "supportsPersonality"
  >,
): CodexModelInfo {
  return {
    ...input,
    isDefault: false,
    upgrade: null,
    source: "custom",
  };
}

// ── Default instance + backward-compatible free functions ─────────

let _instance: ModelStore = new ModelStore();

/** Get the default ModelStore instance. */
export function getModelStore(): ModelStore {
  return _instance;
}

/** Test-only: replace the default instance. */
export function setModelStoreForTesting(store: ModelStore): void {
  _instance = store;
}

/** Test-only: reset to a fresh default instance. */
export function resetModelStoreForTesting(): void {
  _instance = new ModelStore();
}

// Free-function wrappers — delegate to _instance for backward compat.
// Callers can gradually migrate to using ModelStore directly.

export function loadStaticModels(configDir?: string): void {
  _instance.loadStatic(configDir);
}

export function applyBackendModels(backendModels: BackendModelEntry[]): void {
  _instance.applyBackendModels(backendModels);
}

export function applyBackendModelsForPlan(planType: string, backendModels: BackendModelEntry[]): void {
  _instance.applyBackendModelsForPlan(planType, backendModels);
}

export function getModelPlanTypes(modelId: string): string[] {
  return _instance.getModelPlanTypes(modelId);
}

export function isPlanFetched(planType: string): boolean {
  return _instance.isPlanFetched(planType);
}

export function hasAccountSnapshots(): boolean {
  return _instance.hasAccountSnapshots();
}

export function removePlanSnapshot(planType: string): void {
  _instance.removePlanSnapshot(planType);
}

export function prunePlanSnapshots(activePlans: ReadonlySet<string>): string[] {
  return _instance.prunePlanSnapshots(activePlans);
}

export function resolveModelId(input: string): string {
  return _instance.resolveModelId(input);
}

/**
 * Whether a client-supplied model name is requestable through the default
 * Codex/account path (as opposed to an api-key/adapter route).
 *
 * Treats the "codex" sentinel (used when a client omits the model) and the
 * configured default model as valid, since both legitimately resolve to the
 * default model. Any other name that is neither a catalog entry nor an alias
 * is unrecognised and should be rejected rather than silently defaulted.
 */
export function isRequestableModel(input: string): boolean {
  const trimmed = input.trim();
  if (!trimmed) return false;
  if (trimmed === "codex") return true;
  const defaultModel = getConfig().model.default;
  if (defaultModel && trimmed === defaultModel) return true;

  // The `codex` sentinel has no catalog entry, so a model built from it with a
  // known suffix (e.g. `codex-high-fast`, `codex-fast`) would not be found by
  // isRecognizedModelName. Strip known suffixes first: if the base name is the
  // sentinel or the configured default model, the suffixed form is requestable
  // too. Unknown names such as `gpt-9999` still fall through and are rejected.
  const stripped = stripKnownModelSuffixes(trimmed);
  if (stripped.modelName !== trimmed) {
    if (stripped.modelName === "codex" || (defaultModel && stripped.modelName === defaultModel)) {
      return true;
    }
  }

  return _instance.isRecognizedModelName(trimmed);
}

export function isRecognizedModelName(input: string): boolean {
  return _instance.isRecognizedModelName(input);
}

export function parseModelName(input: string): ParsedModelName {
  return _instance.parseModelName(input);
}

export function buildDisplayModelName(parsed: ParsedModelName): string {
  return _instance.buildDisplayModelName(parsed);
}

export function getModelInfo(modelId: string): CodexModelInfo | undefined {
  return _instance.getModelInfo(modelId);
}

export function getModelCatalog(): CodexModelInfo[] {
  return _instance.getModelCatalog();
}

export function getModelAliases(): Record<string, string> {
  return _instance.getModelAliases();
}

export function getModelStoreDebug() {
  return _instance.getModelStoreDebug();
}
