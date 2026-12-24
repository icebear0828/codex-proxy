/**
 * UpstreamRouter — routes a model name to the appropriate UpstreamAdapter.
 *
 * Priority (highest to lowest):
 *   0. ApiKeyPool entry matching the exact model name
 *   1. Explicit provider prefix: "openai:gpt-4o", "anthropic:claude-3-5-sonnet"
 *   2. Model aliases: { "claude-opus-4-7": "gpt-5.5" }
 *   3. model_routing config table: { "deepseek-chat": "deepseek" }
 *   4. Known Codex model IDs
 *   5. Custom provider `models` list
 *   6. Built-in name pattern rules: "claude-*" → anthropic, "gemini-*" → gemini
 *   7. Default (codex)
 */

import type { UpstreamAdapter } from "./upstream-adapter.js";
import type { ApiKeyPool, ApiKeyEntry } from "../auth/api-key-pool.js";
import { getModelAliases, getModelInfo, stripKnownModelSuffixes } from "../models/model-store.js";

/** Factory that creates an UpstreamAdapter for a given ApiKeyEntry. */
export type AdapterFactory = (entry: ApiKeyEntry) => UpstreamAdapter;

export type UpstreamRouteMatch =
  | { kind: "api-key"; adapter: UpstreamAdapter; entry: ApiKeyEntry; resolvedModel?: string }
  | { kind: "adapter"; adapter: UpstreamAdapter; resolvedModel?: string }
  | { kind: "codex"; adapter?: UpstreamAdapter; resolvedModel?: string }
  | { kind: "not-found" };

export class UpstreamRouter {
  private apiKeyPool: ApiKeyPool | null = null;
  private adapterFactory: AdapterFactory | null = null;
  /** A change to the credential, gateway or proxy invalidates connection affinity. */
  private dynamicAdapters = new Map<string,
    Pick<ApiKeyEntry, "apiKey" | "proxyId" | "baseUrl" | "wire"> & { adapter: UpstreamAdapter }
  >();

  private splitExplicitProvider(model: string): { tag: string; bareModel: string } | null {
    const colonIdx = model.indexOf(":");
    if (colonIdx <= 0) return null;
    const tag = model.slice(0, colonIdx);
    if (!this.adapters.has(tag) && tag !== "antigravity") return null;
    return { tag, bareModel: model.slice(colonIdx + 1) };
  }

  private resolvePoolModelCandidates(model: string): string[] {
    const explicitProvider = this.splitExplicitProvider(model);
    return explicitProvider ? [model, explicitProvider.bareModel] : [model];
  }

  constructor(
    private readonly adapters: Map<string, UpstreamAdapter>,
    private readonly modelRouting: Record<string, string>,
    private readonly defaultTag: string,
  ) {}

  /** Attach the runtime API key pool for dynamic model resolution. */
  setApiKeyPool(pool: ApiKeyPool, factory: AdapterFactory): void {
    this.apiKeyPool = pool;
    this.adapterFactory = factory;
  }

  resolveMatch(model: string, preferredEntryId?: string): UpstreamRouteMatch {
    return this.resolveMatchInternal(model.trim(), new Set<string>(), preferredEntryId);
  }

  recordApiKeyUsage(entryId: string, usage: { input_tokens?: number; output_tokens?: number }, imageRequest = false): void {
    this.apiKeyPool?.recordUsage(entryId, usage, imageRequest);
  }

  private resolveMatchInternal(model: string, seenAliases: Set<string>, preferredEntryId?: string): UpstreamRouteMatch {
    const explicitProvider = this.splitExplicitProvider(model);

    if (this.apiKeyPool && this.adapterFactory) {
      for (const candidate of this.resolvePoolModelCandidates(model)) {
        const entries = explicitProvider?.tag === "antigravity"
          ? this.apiKeyPool.getByModel(candidate).filter((entry) => entry.provider === "antigravity")
          : this.apiKeyPool.getByModel(candidate);
        if (entries.length > 0) {
          // A WS continuation must stay on the same still-eligible credential.
          const preferred = preferredEntryId ? entries.find((e) => e.id === preferredEntryId) : undefined;
          if (preferredEntryId && !preferred) return { kind: "not-found" };
          const entry = preferred ?? pickLeastRecentlyUsed(entries);
          this.apiKeyPool.markUsed(entry.id);
          return {
            kind: "api-key",
            adapter: this.getOrCreateDynamicAdapter(entry),
            entry,
            ...(candidate === model ? {} : { resolvedModel: candidate }),
          };
        }
      }
    }

    if (explicitProvider?.tag === "antigravity") return { kind: "not-found" };

    if (explicitProvider) {
      const adapter = this.adapters.get(explicitProvider.tag);
      if (adapter) {
        return { kind: "adapter", adapter, resolvedModel: explicitProvider.bareModel };
      }
    }

    const aliases = getModelAliases();
    const aliasTarget = aliases[model]?.trim();
    if (aliasTarget) {
      if (seenAliases.has(model) || seenAliases.has(aliasTarget)) {
        return { kind: "not-found" };
      }
      seenAliases.add(model);
      const match = this.resolveMatchInternal(aliasTarget, seenAliases, preferredEntryId);
      return withResolvedModel(match, match.kind === "not-found" ? aliasTarget : match.resolvedModel ?? aliasTarget);
    }

    const suffixBase = stripKnownModelSuffixes(model).modelName;
    const suffixAliasTarget = suffixBase !== model ? aliases[suffixBase]?.trim() : undefined;
    if (suffixAliasTarget) {
      if (seenAliases.has(suffixBase) || seenAliases.has(suffixAliasTarget)) {
        return { kind: "not-found" };
      }
      seenAliases.add(suffixBase);
      const match = this.resolveMatchInternal(suffixAliasTarget, seenAliases, preferredEntryId);
      if (match.kind === "codex") {
        return withResolvedModel(match, match.resolvedModel ?? suffixAliasTarget);
      }
    }

    const routedTag = this.modelRouting[model];
    if (routedTag) {
      const adapter = this.adapters.get(routedTag);
      if (adapter) return { kind: routedTag === this.defaultTag ? "codex" : "adapter", adapter };
    }

    if (this.isKnownCodexModel(model)) {
      return { kind: "codex" };
    }

    if (/^claude/i.test(model) && this.adapters.has("anthropic")) {
      return { kind: "adapter", adapter: this.adapters.get("anthropic")! };
    }
    if (/^gemini/i.test(model) && this.adapters.has("gemini")) {
      return { kind: "adapter", adapter: this.adapters.get("gemini")! };
    }

    return { kind: "not-found" };
  }

  resolve(model: string): UpstreamAdapter {
    const match = this.resolveMatch(model);
    if (match.kind === "not-found" || !match.adapter) {
      throw new Error(`No upstream adapter available for model \"${model}\"`);
    }
    return match.adapter;
  }

  isCodexModel(model: string): boolean {
    return this.resolveMatch(model).kind === "codex";
  }

  hasApiKeyModel(model: string): boolean {
    return this.resolveMatch(model).kind === "api-key";
  }

  private isKnownCodexModel(model: string): boolean {
    const aliases = getModelAliases();
    const trimmed = model.trim();
    if (aliases[trimmed]) return true;
    if (getModelInfo(trimmed)) return true;

    const stripped = stripKnownModelSuffixes(trimmed);
    if (stripped.modelName !== trimmed && getModelInfo(stripped.modelName)) return true;

    if (/^(gpt|o\d|codex)/i.test(trimmed)) return true;

    const colonIdx = trimmed.indexOf(":");
    if (colonIdx > 0 && !this.adapters.has(trimmed.slice(0, colonIdx))) {
      return getModelInfo(trimmed) !== undefined;
    }

    return false;
  }

  private getOrCreateDynamicAdapter(entry: ApiKeyEntry): UpstreamAdapter {
    const cached = this.dynamicAdapters.get(entry.id);
    if (cached && cached.apiKey === entry.apiKey && cached.proxyId === entry.proxyId
      && cached.baseUrl === entry.baseUrl && cached.wire === entry.wire) return cached.adapter;
    const adapter = this.adapterFactory!(entry);
    const { apiKey, proxyId, baseUrl, wire } = entry;
    this.dynamicAdapters.set(entry.id, { apiKey, proxyId, baseUrl, wire, adapter });
    return adapter;
  }
}

function pickLeastRecentlyUsed(entries: ApiKeyEntry[]): ApiKeyEntry {
  let best = entries[0];
  for (let i = 1; i < entries.length; i++) {
    const e = entries[i];
    if (!e.lastUsedAt) return e; // never used → pick immediately
    if (!best.lastUsedAt || e.lastUsedAt < best.lastUsedAt) best = e;
  }
  return best;
}

function withResolvedModel(match: UpstreamRouteMatch, resolvedModel: string): UpstreamRouteMatch {
  if (match.kind === "not-found") return match;
  if (match.resolvedModel) return match;
  return { ...match, resolvedModel };
}
