import { createHash } from "crypto";
import { SessionAffinityMap } from "@src/auth/session-affinity.js";
import type { CodexResponsesRequest } from "@src/proxy/codex-types.js";
import { buildProxySessionContext } from "@src/routes/shared/proxy-session-context.js";
import {
  buildVariantIdentity,
  evaluateImplicitResume,
  resolvePromptCacheIdentity,
} from "@src/routes/shared/proxy-session-helpers.js";

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}
import type { ProxyRequest } from "@src/routes/shared/proxy-handler-types.js";
import { computeVariantHash } from "@src/routes/shared/variant-hash.js";
import { afterEach, describe, expect, it } from "vitest";

const affinityMaps: SessionAffinityMap[] = [];

function makeAffinityMap(): SessionAffinityMap {
  const affinityMap = new SessionAffinityMap();
  affinityMaps.push(affinityMap);
  return affinityMap;
}

function makeCodexRequest(overrides: Partial<CodexResponsesRequest> = {}): CodexResponsesRequest {
  return {
    model: "gpt-5.4",
    instructions: "system",
    input: [{ role: "user", content: "hello" }],
    stream: true,
    store: false,
    ...overrides,
  };
}

function makeProxyRequest(overrides: Partial<ProxyRequest> = {}): ProxyRequest {
  const codexRequest = overrides.codexRequest ?? makeCodexRequest();
  return {
    model: codexRequest.model,
    isStreaming: true,
    codexRequest,
    ...overrides,
  };
}

function variantHashFor(request: ProxyRequest): string {
  const identity = resolvePromptCacheIdentity(request.codexRequest, request.clientConversationId);
  return computeVariantHash(
    request.codexRequest.instructions,
    request.codexRequest.tools,
    buildVariantIdentity(request.codexRequest, identity),
  );
}

describe("buildProxySessionContext", () => {
  afterEach(() => {
    for (const affinityMap of affinityMaps) affinityMap.dispose();
    affinityMaps.length = 0;
  });

  it("derives explicit previous-response affinity before account acquisition", () => {
    const affinityMap = makeAffinityMap();
    affinityMap.record(
      "resp_prev",
      "entry-prev",
      "conversation-prev",
      "turn-prev",
      "system",
      33,
      ["call_prev"],
      "variant-prev",
    );
    const request = makeProxyRequest({
      codexRequest: makeCodexRequest({
        previous_response_id: "resp_prev",
        prompt_cache_key: "explicit-cache",
      }),
    });

    const context = buildProxySessionContext({ request, affinityMap });

    expect(context.explicitPrevRespId).toBe("resp_prev");
    expect(context.promptCacheKey).toBe("explicit-cache");
    expect(context.effectiveConversationId).toBe("explicit-cache");
    expect(context.explicitConversationId).toBe("conversation-prev");
    expect(context.chainConversationId).toBe("conversation-prev");
    expect(context.implicitPrevRespId).toBeNull();
    expect(context.prevRespId).toBe("resp_prev");
    expect(context.preferredEntryId).toBe("entry-prev");
    expect(context.continuationInputStart).toBe(0);
    expect(context.resumeEvaluationInput.implicitPrevRespId).toBeNull();
  });

  it("ignores blank prompt cache and client conversation ids", () => {
    const affinityMap = makeAffinityMap();
    const request = makeProxyRequest({
      clientConversationId: " ",
      codexRequest: makeCodexRequest({
        prompt_cache_key: " ",
      }),
    });

    const context = buildProxySessionContext({ request, affinityMap });

    expect(context.promptCacheKey).not.toBe("");
    expect(context.promptCacheKey).not.toBe(" ");
    expect(context.effectiveConversationId).toBe(context.promptCacheKey);
  });

  it("derives an implicit previous response for the matching conversation variant", () => {
    const affinityMap = makeAffinityMap();
    const request = makeProxyRequest({
      clientConversationId: "client-thread",
      codexRequest: makeCodexRequest({
        input: [
          { role: "user", content: "call the tool" },
          { type: "function_call", call_id: "call_a", name: "lookup", arguments: "{}" },
          { type: "function_call_output", call_id: "call_a", output: "done" },
        ],
        tools: [{ type: "function", name: "lookup" }],
        codexWindowId: "window-1",
      }),
    });
    const variantHash = variantHashFor(request);
    affinityMap.record(
      "resp_implicit",
      "entry-implicit",
      "client-thread",
      "turn-implicit",
      "system",
      55,
      ["call_a"],
      variantHash,
    );
    affinityMap.record(
      "resp_wrong_variant",
      "entry-wrong",
      "client-thread",
      "turn-wrong",
      "system",
      55,
      ["call_a"],
      "other-variant",
    );

    const context = buildProxySessionContext({ request, affinityMap });

    expect(context.promptCacheKey).toBe("client-thread");
    expect(context.explicitConversationId).toBeNull();
    expect(context.chainConversationId).toBe("client-thread");
    expect(context.variantHash).toBe(variantHash);
    expect(context.implicitPrevRespId).toBe("resp_implicit");
    expect(context.prevRespId).toBe("resp_implicit");
    expect(context.preferredEntryId).toBe("entry-implicit");
    expect(context.implicitStoredInstructionsHash).toBe(sha256("system"));
    expect(context.implicitStoredFunctionCallIds).toEqual(["call_a"]);
    expect(context.requiredFunctionCallOutputIds).toEqual(["call_a"]);
    expect(context.implicitContinuationInput).toEqual([
      { type: "function_call_output", call_id: "call_a", output: "done" },
    ]);
    expect(context.resumeEvaluationInput).toEqual({
      implicitPrevRespId: "resp_implicit",
      continuationInputStart: 2,
      inputLength: 3,
      preferredEntryId: "entry-implicit",
      currentInstructions: "system",
      storedInstructionsHash: sha256("system"),
      requiredFunctionCallOutputIds: ["call_a"],
      storedFunctionCallIds: ["call_a"],
      inlineFunctionCallIds: ["call_a"],
      inlineFunctionCallOutputIds: ["call_a"],
    });
  });

  it("collects inline tool outputs before a later assistant message for self-contained replay detection", () => {
    const affinityMap = makeAffinityMap();
    const request = makeProxyRequest({
      clientConversationId: "client-thread",
      codexRequest: makeCodexRequest({
        input: [
          { role: "user", content: "read file" },
          { type: "function_call", call_id: "call_a", name: "read_file", arguments: "{}" },
          { type: "function_call_output", call_id: "call_a", output: "done" },
          { role: "assistant", content: "already read" },
          { role: "user", content: "continue" },
        ],
        tools: [{ type: "function", name: "read_file" }],
      }),
    });
    const variantHash = variantHashFor(request);
    affinityMap.record(
      "resp_implicit",
      "entry-implicit",
      "client-thread",
      "turn-implicit",
      "system",
      55,
      ["call_a"],
      variantHash,
    );

    const context = buildProxySessionContext({ request, affinityMap });

    expect(context.continuationInputStart).toBe(4);
    expect(context.requiredFunctionCallOutputIds).toEqual([]);
    expect(context.resumeEvaluationInput.inlineFunctionCallIds).toEqual(["call_a"]);
    expect(context.resumeEvaluationInput.inlineFunctionCallOutputIds).toEqual(["call_a"]);
    expect(
      evaluateImplicitResume({
        ...context.resumeEvaluationInput,
        acquiredEntryId: "entry-implicit",
      }),
    ).toEqual({ active: false, reason: "self_contained_replay" });
  });

  it("derives correct variantHash and currentInstructions when system instructions are inlined in input[0]", () => {
    const affinityMap = makeAffinityMap();
    const request = makeProxyRequest({
      clientConversationId: "client-thread",
      codexRequest: makeCodexRequest({
        instructions: "",
        input: [
          { role: "developer", content: [{ type: "input_text", text: "inlined system prompt" }] },
          { role: "user", content: "hello" },
        ],
        tools: [{ type: "function", name: "lookup" }],
      }),
    });

    const context = buildProxySessionContext({ request, affinityMap });
    expect(context.currentInstructions).toBe("inlined system prompt");
    const expectedVariantHash = computeVariantHash(
      "inlined system prompt",
      request.codexRequest.tools,
      buildVariantIdentity(request.codexRequest, resolvePromptCacheIdentity(request.codexRequest, "client-thread")),
    );
    expect(context.variantHash).toBe(expectedVariantHash);
  });
});
