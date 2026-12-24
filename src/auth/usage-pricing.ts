/**
 * Official API price catalog and local usage-cost estimation.
 *
 * Prices are USD per one million tokens. This is an estimate based on the
 * public API price list, not an upstream ChatGPT billing balance.
 */

import { createHash } from "crypto";
import { existsSync, readFileSync } from "fs";
import { resolve } from "path";
import yaml from "js-yaml";
import { getConfigDir, getDataDir } from "../paths.js";
import { STOCK_MODEL_PRICING_SHA256 } from "./model-pricing-stock.js";

export interface ModelPricing {
  input_usd_per_million: number;
  cached_input_usd_per_million: number;
  output_usd_per_million: number;
  image_input_usd_per_million?: number;
  image_output_usd_per_million?: number;
}

export type PricingCatalog = Readonly<Record<string, ModelPricing>>;

const PRICE_FILE_YAML = "model-pricing.yaml";
const PRICE_FILE_JSON = "model-pricing.json";
const PRICE_FILE_OVERRIDE_YAML = "model-pricing.override.yaml";
const PRICE_FILE = PRICE_FILE_YAML;
const MODEL_SUFFIX_PATTERN = /-(?:fast|flex|max|ultra|persistent|none|minimal|low|medium|high|xhigh)$/;

/**
 * Directory of image-baked config defaults (Docker images set this to
 * `/defaults`). When it is set, the shipped pricing catalog is read straight
 * from the image instead of being seeded into the mounted config volume (#907).
 */
export const BUILTIN_DEFAULTS_DIR_ENV = "CODEX_PROXY_BUILTIN_DEFAULTS_DIR";

let dynamicPricingCatalog: PricingCatalog | null = null;
/** One-shot notices so container logs report migration status without spam. */
let reportedStaleStockSeed = false;
let reportedCustomLegacyPricing = false;

class PricingFileError extends Error {
  readonly filePath: string;

  constructor(filePath: string, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "PricingFileError";
    this.filePath = filePath;
  }
}

const PRICING_WARN_COOLDOWN_MS = 5 * 60_000;
const lastPricingWarnAt = new Map<string, number>();

function warnPricingOnce(signature: string, message: string): void {
  const now = Date.now();
  const last = lastPricingWarnAt.get(signature);
  if (last !== undefined && now - last < PRICING_WARN_COOLDOWN_MS) return;
  lastPricingWarnAt.set(signature, now);
  console.warn(message);
}

export function setDynamicPricingCatalog(catalog: PricingCatalog | null): void {
  dynamicPricingCatalog = catalog;
}

export function getDynamicPricingCatalog(): PricingCatalog | null {
  return dynamicPricingCatalog;
}

export function resetDynamicPricingCatalog(): void {
  dynamicPricingCatalog = null;
}

export function createPricingCatalog(entries: Record<string, ModelPricing>): PricingCatalog {
  const catalog: Record<string, ModelPricing> = {};
  for (const [model, pricing] of Object.entries(entries)) {
    if (!model.trim()) throw new Error("pricing model name must not be empty");
    for (const [field, value] of Object.entries(pricing)) {
      if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
        throw new Error(`${model}.${field} must be finite and non-negative`);
      }
    }
    catalog[model] = { ...pricing };
  }
  return catalog;
}

function parsePricingMapping(parsed: unknown, sourceFile: string): PricingCatalog {
  if (!isRecord(parsed) || !isRecord(parsed.models)) {
    throw new Error(`${sourceFile} must contain a models mapping`);
  }
  const entries: Record<string, ModelPricing> = {};
  for (const [model, value] of Object.entries(parsed.models)) {
    if (!isRecord(value) ||
        !isNumber(value.input_usd_per_million) ||
        !isNumber(value.cached_input_usd_per_million) ||
        !isNumber(value.output_usd_per_million)) {
      throw new Error(`${sourceFile}: invalid pricing entry for ${model}`);
    }
    entries[model] = {
      input_usd_per_million: value.input_usd_per_million,
      cached_input_usd_per_million: value.cached_input_usd_per_million,
      output_usd_per_million: value.output_usd_per_million,
      ...(isNumber(value.image_input_usd_per_million) ? { image_input_usd_per_million: value.image_input_usd_per_million } : {}),
      ...(isNumber(value.image_output_usd_per_million) ? { image_output_usd_per_million: value.image_output_usd_per_million } : {}),
    };
  }
  return createPricingCatalog(entries);
}

/** Normalize line endings the way stock-release recognition expects: CRLF → LF, nothing else. */
export function normalizePricingYaml(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

export function hashPricingYaml(text: string): string {
  return createHash("sha256").update(normalizePricingYaml(text), "utf8").digest("hex");
}

/**
 * Whether a pricing YAML body is byte-for-byte a catalog this project shipped.
 *
 * Used only in Docker/built-in mode: such a file is an old seed rather than a
 * user edit, so the image's newer values win. Unknown content is always kept.
 */
export function isKnownStockPricingYaml(text: string): boolean {
  return STOCK_MODEL_PRICING_SHA256.has(hashPricingYaml(text));
}

function resolveBuiltinDefaultsDir(): string | null {
  const raw = process.env[BUILTIN_DEFAULTS_DIR_ENV]?.trim();
  if (!raw) return null;
  return resolve(raw);
}

interface LoadedBuiltinCatalog {
  catalog: PricingCatalog;
  hash: string;
}

/**
 * Load the pricing catalog baked into the image (`<defaults>/model-pricing.yaml`).
 *
 * A missing or unreadable image default is never fatal: emit a single deduped
 * warning and let the caller fall back to the config volume / dynamic catalog.
 */
function loadBuiltinPricingCatalog(defaultsDir: string): LoadedBuiltinCatalog | null {
  const builtinPath = resolve(defaultsDir, PRICE_FILE_YAML);
  if (!existsSync(builtinPath)) {
    warnPricingOnce(
      `builtin-missing|${builtinPath}`,
      `[pricing] built-in defaults not found at ${builtinPath}; falling back to config volume / dynamic catalog`,
    );
    return null;
  }
  try {
    const text = readFileSync(builtinPath, "utf8");
    const parsed: unknown = yaml.load(text);
    return {
      catalog: parsePricingMapping(parsed, builtinPath),
      hash: hashPricingYaml(text),
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    warnPricingOnce(
      `builtin-invalid|${builtinPath}|${reason}`,
      `[pricing] ignoring unreadable built-in defaults at ${builtinPath}: ${reason}`,
    );
    return null;
  }
}

interface LoadedOverrideCatalog {
  catalog: PricingCatalog | null;
  error: PricingFileError | null;
}

function loadOverrideCatalog(overridePath: string): LoadedOverrideCatalog {
  if (!existsSync(overridePath)) return { catalog: null, error: null };
  try {
    const parsed: unknown = yaml.load(readFileSync(overridePath, "utf8"));
    // Treat an empty / comments-only override file (or an empty `models:` key)
    // as a no-op instead of throwing away the rest of the pricing catalog.
    if (parsed === undefined || parsed === null) {
      return { catalog: null, error: null };
    }
    if (isRecord(parsed)) {
      const keys = Object.keys(parsed);
      if (keys.length === 0 || (keys.length === 1 && keys[0] === "models" && (parsed.models === undefined || parsed.models === null))) {
        return { catalog: null, error: null };
      }
    }
    return {
      catalog: parsePricingMapping(parsed, PRICE_FILE_OVERRIDE_YAML),
      error: null,
    };
  } catch (err) {
    return {
      catalog: null,
      error: new PricingFileError(overridePath, err),
    };
  }
}

/**
 * Resolve the effective pricing catalog.
 *
 * Precedence, lowest first (Docker/built-in mode, i.e. `CODEX_PROXY_BUILTIN_DEFAULTS_DIR` set):
 *
 *   1. dynamic/cached remote catalog (as before)
 *   2. image defaults (`<defaults>/model-pricing.yaml`) — the shipped catalog
 *   3. config-volume `model-pricing.json` / `model-pricing.yaml`, but only when
 *      its YAML is NOT a recognized stock release (user edits stay authoritative
 *      for the models they list)
 *   4. `model-pricing.override.yaml` — explicit, partial by model, wins over all
 *
 * Without built-in mode the historical behavior is unchanged: the config-volume
 * catalog (YAML first, then JSON) overrides the dynamic fallback, and a custom
 * `configDir` (tests, embedded callers) returns that directory's catalog alone.
 * An override file is honored in every mode because it can only exist if a user
 * created it on purpose.
 */
export function loadPricingCatalog(configDir = getConfigDir(), dataDir = getDataDir()): PricingCatalog {
  const isDefaultConfigDir = configDir === getConfigDir();
  const yamlPath = resolve(configDir, PRICE_FILE_YAML);
  const jsonPath = resolve(configDir, PRICE_FILE_JSON);
  const overridePath = resolve(configDir, PRICE_FILE_OVERRIDE_YAML);

  // Image defaults only participate for the live config directory: a custom
  // configDir (isolated test fixtures, embedded layouts) must keep behaving
  // exactly as it did before built-in defaults existed.
  const builtinResult = isDefaultConfigDir
    ? (() => {
        const dir = resolveBuiltinDefaultsDir();
        return dir ? loadBuiltinPricingCatalog(dir) : null;
      })()
    : null;
  const builtinCatalog = builtinResult?.catalog ?? null;

  // 1. Load the config-volume catalog: YAML first, then JSON (historical precedence).
  //    A recognized stock YAML copy is ignored in built-in mode so that a stale
  //    seed from an older image cannot pin old prices forever.
  let localCatalog: PricingCatalog | null = null;
  if (existsSync(yamlPath)) {
    const text = readFileSync(yamlPath, "utf8");
    const textHash = builtinResult !== null ? hashPricingYaml(text) : null;
    const matchesBuiltin = builtinResult !== null && textHash === builtinResult.hash;
    const isHistoricalStock = builtinResult !== null && !matchesBuiltin && textHash !== null && STOCK_MODEL_PRICING_SHA256.has(textHash);

    if (matchesBuiltin) {
      // Identical to the running image's built-in defaults (e.g. unmounted
      // container or upgrade with unchanged catalog): use built-in quietly.
    } else if (isHistoricalStock) {
      if (!reportedStaleStockSeed) {
        reportedStaleStockSeed = true;
        console.info(
          `[pricing] ${yamlPath} is an unmodified stock catalog from an older release; using the image defaults instead (file left untouched)`,
        );
      }
    } else {
      try {
        localCatalog = parsePricingMapping(yaml.load(text), PRICE_FILE_YAML);
      } catch (err) {
        throw new PricingFileError(yamlPath, err);
      }
      if (builtinResult !== null && !reportedCustomLegacyPricing) {
        reportedCustomLegacyPricing = true;
        console.info(
          `[pricing] ${yamlPath} differs from built-in defaults; keeping it authoritative for its models. To follow future image price updates while pinning specific models, move custom entries to ${overridePath} and remove ${yamlPath}`,
        );
      }
    }
  } else if (existsSync(jsonPath)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(jsonPath, "utf8"));
      localCatalog = parsePricingMapping(parsed, PRICE_FILE_JSON);
    } catch (err) {
      throw new PricingFileError(jsonPath, err);
    }
  }

  // 2. Explicit override file: same schema, may list only the models to pin.
  const overrideResult = loadOverrideCatalog(overridePath);

  // If a custom configDir is passed (e.g. isolated test fixtures), return local directly
  if (!isDefaultConfigDir) {
    if (overrideResult.error) {
      if (localCatalog) {
        warnPricingOnce(
          `override-invalid|${overridePath}|${overrideResult.error.message}`,
          `[pricing] ignoring invalid override at ${overridePath}: ${overrideResult.error.message} — falling back to base pricing catalog`,
        );
      } else {
        throw overrideResult.error;
      }
    }
    if (!localCatalog && !overrideResult.catalog) {
      throw new PricingFileError(yamlPath, `${PRICE_FILE_YAML} must contain a models mapping`);
    }
    return createPricingCatalog({
      ...(localCatalog ?? {}),
      ...(overrideResult.catalog ?? {}),
    });
  }

  // 3. Resolve fallback dynamic/cached catalog
  let fallbackCatalog: PricingCatalog | null = dynamicPricingCatalog;
  if (!fallbackCatalog) {
    const cacheFile = resolve(dataDir, "model-pricing-cache.json");
    if (existsSync(cacheFile)) {
      try {
        const raw: unknown = JSON.parse(readFileSync(cacheFile, "utf8"));
        fallbackCatalog = parsePricingMapping(raw, cacheFile);
      } catch {
        // Fall back to local catalog on corrupt cache
      }
    }
  }

  // 4. Merge lowest → highest: dynamic, image defaults, config volume, override.
  const hasBaseSource =
    (fallbackCatalog !== null && Object.keys(fallbackCatalog).length > 0) ||
    builtinCatalog !== null ||
    localCatalog !== null;

  if (overrideResult.error) {
    if (hasBaseSource) {
      warnPricingOnce(
        `override-invalid|${overridePath}|${overrideResult.error.message}`,
        `[pricing] ignoring invalid override at ${overridePath}: ${overrideResult.error.message} — falling back to base pricing catalog`,
      );
    } else {
      throw overrideResult.error;
    }
  }

  if (!hasBaseSource && overrideResult.catalog === null) {
    throw new PricingFileError(yamlPath, `${PRICE_FILE_YAML} must contain a models mapping`);
  }

  return createPricingCatalog({
    ...(fallbackCatalog ?? {}),
    ...(builtinCatalog ?? {}),
    ...(localCatalog ?? {}),
    ...(overrideResult.catalog ?? {}),
  });
}

/**
 * Report a pricing-catalog load failure with the resolved file path.
 *
 * Missing or invalid pricing used to degrade every estimated cost to zero with
 * no trace at all (#837); callers that swallow the load error must call this so
 * the condition is at least visible to the operator. Warnings are deduplicated
 * per (path, reason), so a caller that retries on every request stays quiet.
 */
export function warnPricingLoadFailure(error: unknown, configDir = getConfigDir()): void {
  const path = error instanceof PricingFileError ? error.filePath : resolve(configDir, PRICE_FILE);
  const reason = error instanceof Error ? error.message : String(error);
  warnPricingOnce(
    `${path}|${reason}`,
    `[pricing] cannot load ${path}: ${reason} — usage is still recorded, but estimated costs stay unavailable until the file loads`,
  );
}

/** Test hook: clear the pricing-warning dedupe state and one-shot notices. */
export function resetPricingLoadWarnings(): void {
  lastPricingWarnAt.clear();
  reportedStaleStockSeed = false;
  reportedCustomLegacyPricing = false;
}

export function resolveModelPricing(model: string, catalog: PricingCatalog): ModelPricing | null {
  const normalized = model.trim();
  if (!normalized) return null;
  const exact = catalog[normalized];
  if (exact) return exact;

  let base = normalized;
  while (MODEL_SUFFIX_PATTERN.test(base)) {
    base = base.replace(MODEL_SUFFIX_PATTERN, "");
    const match = catalog[base];
    if (match) return match;
  }
  return null;
}

export interface UsageCostInput {
  input_tokens: number;
  output_tokens: number;
  cached_tokens?: number;
  image_input_tokens?: number;
  image_output_tokens?: number;
}

const DEFAULT_IMAGE_MODEL = "gpt-image-2";

export function calculateUsageCostUsd(
  model: string,
  usage: UsageCostInput,
  catalog: PricingCatalog,
): number {
  const pricing = resolveModelPricing(model, catalog);
  if (!pricing) return 0;
  const input = nonNegative(usage.input_tokens);
  const cached = Math.min(input, nonNegative(usage.cached_tokens ?? 0));
  const output = nonNegative(usage.output_tokens);
  let cost = (
    (input - cached) * pricing.input_usd_per_million +
    cached * pricing.cached_input_usd_per_million +
    output * pricing.output_usd_per_million
  ) / 1_000_000;

  const imagePricing = pricing.image_input_usd_per_million !== undefined || pricing.image_output_usd_per_million !== undefined
    ? pricing
    : catalog[DEFAULT_IMAGE_MODEL];

  if (imagePricing?.image_input_usd_per_million !== undefined) {
    cost += nonNegative(usage.image_input_tokens ?? 0) * imagePricing.image_input_usd_per_million / 1_000_000;
  }
  if (imagePricing?.image_output_usd_per_million !== undefined) {
    cost += nonNegative(usage.image_output_tokens ?? 0) * imagePricing.image_output_usd_per_million / 1_000_000;
  }
  return cost;
}

function nonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
