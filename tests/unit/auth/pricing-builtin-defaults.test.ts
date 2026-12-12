/**
 * Built-in (Docker) pricing defaults — #907.
 *
 * Docker images read the shipped `model-pricing.yaml` from `/defaults` instead of
 * seeding it into the mounted config volume. These tests pin the precedence
 * contract:
 *
 *   dynamic/cached (lowest) < image defaults < config-volume catalog < override
 *
 * with two Docker-only compatibility rules:
 *   - a config-volume YAML that byte-matches a previously shipped release is a
 *     stale seed, so the image's newer values win (and the file is left alone);
 *   - any other YAML/JSON is a user edit and stays authoritative for its models.
 *
 * `setPaths` moves the live config/data directories into a temp root so the
 * default-argument `loadPricingCatalog()` call can be exercised without touching
 * the repository's `config/` directory.
 */

import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { fileURLToPath } from "url";
import { setPaths } from "@src/paths.js";
import {
  BUILTIN_DEFAULTS_DIR_ENV,
  hashPricingYaml,
  isKnownStockPricingYaml,
  loadPricingCatalog,
  normalizePricingYaml,
  resetDynamicPricingCatalog,
  setDynamicPricingCatalog,
} from "@src/auth/usage-pricing.js";

const STOCK_FIXTURE = fileURLToPath(
  new URL("../../_fixtures/pricing/model-pricing-stock-2026-11-03.yaml", import.meta.url),
);
/** Documented digest of the 273230f stock release, kept in model-pricing-stock.ts. */
const STOCK_FIXTURE_SHA256 = "84baa93e897417de9acb7f2cfe0657fff09e30e0d321acadc6e0f81c310104fb";

const tmpBase = mkdtempSync(join(tmpdir(), "pricing-builtin-"));
const rootDir = join(tmpBase, "app");
const configDir = join(rootDir, "config");
const dataDir = join(rootDir, "data");
const builtinDir = join(tmpBase, "defaults");
const otherConfigDir = join(tmpBase, "other-config");

setPaths({
  rootDir,
  configDir,
  dataDir,
  binDir: join(rootDir, "bin"),
  publicDir: join(rootDir, "public"),
});

const STOCK_YAML = readFileSync(STOCK_FIXTURE, "utf8");

function writeCatalog(dir: string, name: string, body: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, body, "utf8");
  return path;
}

function catalogYaml(entries: Record<string, number>): string {
  const lines = ["models:"];
  for (const [model, input] of Object.entries(entries)) {
    lines.push(`  ${model}:`, `    input_usd_per_million: ${input}`,
      `    cached_input_usd_per_million: ${input / 10}`, `    output_usd_per_million: ${input * 4}`);
  }
  return `${lines.join("\n")}\n`;
}

function writeBuiltinCatalog(entries: Record<string, number>): void {
  writeCatalog(builtinDir, "model-pricing.yaml", catalogYaml(entries));
}

beforeEach(() => {
  delete process.env[BUILTIN_DEFAULTS_DIR_ENV];
  resetDynamicPricingCatalog();
  rmSync(configDir, { recursive: true, force: true });
  rmSync(otherConfigDir, { recursive: true, force: true });
  rmSync(builtinDir, { recursive: true, force: true });
  mkdirSync(configDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(builtinDir, { recursive: true });
});

afterAll(() => {
  delete process.env[BUILTIN_DEFAULTS_DIR_ENV];
  resetDynamicPricingCatalog();
  rmSync(tmpBase, { recursive: true, force: true });
});

describe("stock pricing hash registry", () => {
  it("recognizes a historical catalog that older images seeded", () => {
    expect(hashPricingYaml(STOCK_YAML)).toBe(STOCK_FIXTURE_SHA256);
    expect(isKnownStockPricingYaml(STOCK_YAML)).toBe(true);
  });

  it("normalizes CRLF only, and treats any edit as user content", () => {
    const crlf = STOCK_YAML.replace(/\n/g, "\r\n");
    expect(normalizePricingYaml(crlf)).toBe(STOCK_YAML);
    expect(isKnownStockPricingYaml(crlf)).toBe(true);
    expect(isKnownStockPricingYaml(`${STOCK_YAML}# edited\n`)).toBe(false);
    // Lone CR / BOM are not part of the normalization contract.
    expect(isKnownStockPricingYaml(`\uFEFF${STOCK_YAML}`)).toBe(false);
  });
});

describe("built-in pricing defaults", () => {
  it("keeps the historical config-volume precedence without built-in mode", () => {
    writeCatalog(configDir, "model-pricing.yaml", catalogYaml({ "gpt-local": 3 }));
    setDynamicPricingCatalog({
      "gpt-local": { input_usd_per_million: 99, cached_input_usd_per_million: 9.9, output_usd_per_million: 199 },
      "claude-dynamic-only": { input_usd_per_million: 3, cached_input_usd_per_million: 0.3, output_usd_per_million: 15 },
    });

    const catalog = loadPricingCatalog();

    expect(catalog["gpt-local"]?.input_usd_per_million).toBe(3);
    expect(catalog["claude-dynamic-only"]?.input_usd_per_million).toBe(3);
  });

  it("uses the newer image catalog when the mounted YAML is a recognized stock release", () => {
    const legacyPath = writeCatalog(configDir, "model-pricing.yaml", STOCK_YAML);
    writeBuiltinCatalog({ "gpt-6.1-sol": 2, "gpt-builtin-only": 7 });
    process.env[BUILTIN_DEFAULTS_DIR_ENV] = builtinDir;
    setDynamicPricingCatalog({
      "claude-dynamic-only": { input_usd_per_million: 3, cached_input_usd_per_million: 0.3, output_usd_per_million: 15 },
    });

    const catalog = loadPricingCatalog();

    // The stock seed said 5; the image says 2 and must win.
    expect(catalog["gpt-6.1-sol"]?.input_usd_per_million).toBe(2);
    expect(catalog["gpt-builtin-only"]?.input_usd_per_million).toBe(7);
    expect(catalog["claude-dynamic-only"]?.input_usd_per_million).toBe(3);
    // The stale file is left exactly as it was — never modified or deleted.
    expect(existsSync(legacyPath)).toBe(true);
    expect(readFileSync(legacyPath, "utf8")).toBe(STOCK_YAML);
  });

  it("still recognizes a stock release after a CRLF rewrite of the volume file", () => {
    writeCatalog(configDir, "model-pricing.yaml", STOCK_YAML.replace(/\n/g, "\r\n"));
    writeBuiltinCatalog({ "gpt-6.1-sol": 2 });
    process.env[BUILTIN_DEFAULTS_DIR_ENV] = builtinDir;

    expect(loadPricingCatalog()["gpt-6.1-sol"]?.input_usd_per_million).toBe(2);
  });

  it("preserves an unknown legacy catalog as authoritative for the models it lists", () => {
    writeCatalog(configDir, "model-pricing.yaml", catalogYaml({ "gpt-6.1-sol": 42, "gpt-user-only": 11 }));
    writeBuiltinCatalog({ "gpt-6.1-sol": 2, "gpt-6-luna": 0.1 });
    process.env[BUILTIN_DEFAULTS_DIR_ENV] = builtinDir;
    setDynamicPricingCatalog({
      "claude-dynamic-only": { input_usd_per_million: 3, cached_input_usd_per_million: 0.3, output_usd_per_million: 15 },
    });

    const catalog = loadPricingCatalog();

    expect(catalog["gpt-6.1-sol"]?.input_usd_per_million).toBe(42);
    expect(catalog["gpt-user-only"]?.input_usd_per_million).toBe(11);
    // Image defaults still fill models the user did not override...
    expect(catalog["gpt-6-luna"]?.input_usd_per_million).toBe(0.1);
    // ...and the dynamic catalog remains the lowest-precedence fallback.
    expect(catalog["claude-dynamic-only"]?.input_usd_per_million).toBe(3);
  });

  it("lets model-pricing.override.yaml pin individual models above everything else", () => {
    writeCatalog(configDir, "model-pricing.yaml", STOCK_YAML);
    writeCatalog(configDir, "model-pricing.override.yaml", catalogYaml({ "gpt-6-luna": 0.077 }));
    writeBuiltinCatalog({ "gpt-6.1-sol": 2, "gpt-6-luna": 0.1 });
    process.env[BUILTIN_DEFAULTS_DIR_ENV] = builtinDir;
    setDynamicPricingCatalog({
      "claude-dynamic-only": { input_usd_per_million: 3, cached_input_usd_per_million: 0.3, output_usd_per_million: 15 },
    });

    const catalog = loadPricingCatalog();

    // Partial by model: only the pinned entry is replaced...
    expect(catalog["gpt-6-luna"]?.input_usd_per_million).toBe(0.077);
    // ...everything else keeps the image/default precedence chain.
    expect(catalog["gpt-6.1-sol"]?.input_usd_per_million).toBe(2);
    expect(catalog["claude-dynamic-only"]?.input_usd_per_million).toBe(3);
  });

  it("applies the override on top of a user-edited catalog as well", () => {
    writeCatalog(configDir, "model-pricing.yaml", catalogYaml({ "gpt-a": 5, "gpt-b": 6 }));
    writeCatalog(configDir, "model-pricing.override.yaml", catalogYaml({ "gpt-b": 7 }));
    process.env[BUILTIN_DEFAULTS_DIR_ENV] = builtinDir;

    const catalog = loadPricingCatalog();

    expect(catalog["gpt-a"]?.input_usd_per_million).toBe(5);
    expect(catalog["gpt-b"]?.input_usd_per_million).toBe(7);
  });

  it("reads image defaults on a fresh mount with no config-volume catalog", () => {
    writeBuiltinCatalog({ "gpt-6.1-sol": 2, "gpt-6-luna": 0.1 });
    process.env[BUILTIN_DEFAULTS_DIR_ENV] = builtinDir;
    setDynamicPricingCatalog({
      "claude-dynamic-only": { input_usd_per_million: 3, cached_input_usd_per_million: 0.3, output_usd_per_million: 15 },
    });

    const catalog = loadPricingCatalog();

    expect(catalog["gpt-6.1-sol"]?.input_usd_per_million).toBe(2);
    expect(catalog["gpt-6-luna"]?.input_usd_per_million).toBe(0.1);
    expect(catalog["claude-dynamic-only"]?.input_usd_per_million).toBe(3);
    expect(existsSync(join(configDir, "model-pricing.yaml"))).toBe(false);
  });

  it("keeps a legacy model-pricing.json authoritative when no YAML exists", () => {
    writeCatalog(configDir, "model-pricing.json", JSON.stringify({
      models: {
        "gpt-json": { input_usd_per_million: 4, cached_input_usd_per_million: 0.4, output_usd_per_million: 8 },
      },
    }));
    writeBuiltinCatalog({ "gpt-json": 1, "gpt-6-luna": 0.1 });
    process.env[BUILTIN_DEFAULTS_DIR_ENV] = builtinDir;

    const catalog = loadPricingCatalog();

    expect(catalog["gpt-json"]?.input_usd_per_million).toBe(4);
    expect(catalog["gpt-6-luna"]?.input_usd_per_million).toBe(0.1);
  });

  it("falls back to the legacy catalog when the image defaults are unreadable", () => {
    writeCatalog(configDir, "model-pricing.yaml", STOCK_YAML);
    writeCatalog(builtinDir, "model-pricing.yaml", "models: [not-a-mapping\n");
    process.env[BUILTIN_DEFAULTS_DIR_ENV] = builtinDir;

    // Recognition requires readable image defaults, so the stale seed is kept
    // instead of leaving the process without any pricing at all.
    expect(loadPricingCatalog()["gpt-6.1-sol"]?.input_usd_per_million).toBe(5);
  });

  it("ignores image defaults for an explicit custom configDir (tests, embedded)", () => {
    writeCatalog(otherConfigDir, "model-pricing.yaml", catalogYaml({ "gpt-fixture": 12 }));
    writeBuiltinCatalog({ "gpt-builtin-only": 7 });
    process.env[BUILTIN_DEFAULTS_DIR_ENV] = builtinDir;

    const catalog = loadPricingCatalog(otherConfigDir);

    expect(catalog["gpt-fixture"]?.input_usd_per_million).toBe(12);
    expect(catalog["gpt-builtin-only"]).toBeUndefined();
  });
});
