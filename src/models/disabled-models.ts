/**
 * Global model disable list (`model.disabled_models`).
 *
 * A disabled model is refused on every inference route for every caller (the
 * master proxy key included) and is hidden from the model listing endpoints.
 * Request matching covers every name a client can use to reach the model:
 *
 * - the exact model id (`gpt-6-astra`), compared case-insensitively;
 * - effort / service-tier suffixed names (`gpt-6-astra-high`, `gpt-6-astra-fast`);
 * - aliases that resolve to it (built-in `gpt-6` → `gpt-6-astra`, or `model.aliases`);
 * - the `codex` sentinel (a request with no model) when the default model is disabled.
 *
 * Names the model store does not recognise (for example models served by an
 * api-key upstream) are only matched by their literal name, so a disabled
 * default model never blocks a third-party route by falling back to it.
 */

import { getConfig } from "../config.js";
import { isRecognizedModelName, resolveModelId, stripKnownModelSuffixes } from "./model-store.js";

function normalizeId(id: string): string {
  return id.trim().toLowerCase();
}

/** Trim, drop empties and de-duplicate (case-insensitively), keeping first spelling. */
export function normalizeDisabledModels(input: readonly string[] | null | undefined): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of input ?? []) {
    const trimmed = raw.trim();
    const key = normalizeId(trimmed);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

function getDisabledSet(list?: readonly string[]): Set<string> {
  const source = list ?? getConfig()?.model?.disabled_models ?? [];
  const set = new Set<string>();
  for (const id of source) {
    const key = normalizeId(id);
    if (key) set.add(key);
  }
  return set;
}

/** Exact-id check, used to hide catalog entries from model listings. */
export function isModelIdDisabled(modelId: string): boolean {
  const disabled = getDisabledSet();
  return disabled.size > 0 && disabled.has(normalizeId(modelId));
}

/**
 * Return the disabled model id a requested name resolves to, or null when the
 * request may proceed. `list` overrides the configured list (used to validate
 * a pending settings change before it is saved).
 */
export function findDisabledModel(requested: string, list?: readonly string[]): string | null {
  const disabled = getDisabledSet(list);
  if (disabled.size === 0) return null;

  const trimmed = requested.trim();
  if (!trimmed) return null;

  const baseName = stripKnownModelSuffixes(trimmed).modelName;
  const candidates = [trimmed, baseName];
  for (const name of new Set([trimmed, baseName])) {
    if (name === "codex" || isRecognizedModelName(name)) {
      candidates.push(resolveModelId(name));
    }
  }

  for (const candidate of candidates) {
    if (disabled.has(normalizeId(candidate))) return candidate.trim();
  }
  return null;
}

export function formatDisabledModelMessage(requested: string, disabledId: string): string {
  const name = requested.trim();
  return normalizeId(name) === normalizeId(disabledId)
    ? `Model '${disabledId}' is disabled on this proxy`
    : `Model '${name}' resolves to '${disabledId}', which is disabled on this proxy`;
}
