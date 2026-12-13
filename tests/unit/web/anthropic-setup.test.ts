import { describe, it, expect } from "vitest";
import {
  ANTHROPIC_MODEL_PRESETS,
  DEFAULT_ANTHROPIC_MODELS,
} from "../../../web/src/components/AnthropicSetup";

describe("AnthropicSetup defaults", () => {
  it("maps current Claude families to the desired Codex defaults", () => {
    expect(DEFAULT_ANTHROPIC_MODELS).toEqual({
      opus: "gpt-6.3-astra",
      sonnet: "gpt-6.2-sol",
      haiku: "gpt-6-luna",
    });

    expect(ANTHROPIC_MODEL_PRESETS.slice(0, 3)).toEqual([
      { label: "gpt-6.3-astra (Opus)", value: "gpt-6.3-astra" },
      { label: "gpt-6.2-sol (Sonnet)", value: "gpt-6.2-sol" },
      { label: "gpt-6-luna (Haiku)", value: "gpt-6-luna" },
    ]);
  });
});
