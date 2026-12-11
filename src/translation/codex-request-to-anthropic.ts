/**
 * Translate CodexResponsesRequest → Anthropic Messages API request body.
 *
 * Key differences from Codex/OpenAI:
 *   - System prompt is a top-level `system` field (not inline message)
 *   - Tool call results use `tool_result` content type (not `role: "tool"`)
 *   - Tool calls in assistant turns use `tool_use` content type
 *   - `thinking` budget maps to extended thinking params
 *   - Images use `source` with base64 or URL (different from OpenAI)
 */

import type { CodexInputItem, CodexContentPart, CodexResponsesRequest } from "../proxy/codex-types.js";
import { isRecord, REASONING_EFFORT_BUDGET } from "./shared-utils.js";

/** Anthropic content block shapes. */
type AnthropicContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "url"; url: string } | { type: "base64"; media_type: string; data: string } }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content: string };

interface AnthropicMessage {
  role: "user" | "assistant";
  content: string | AnthropicContentBlock[];
}

export interface AnthropicMessageRequest {
  model: string;
  messages: AnthropicMessage[];
  system?: string;
  max_tokens: number;
  stream: boolean;
  tools?: Array<{
    name: string;
    description?: string;
    input_schema: Record<string, unknown>;
    /** Strict tool schema validation, preserved when the caller set it. */
    strict?: boolean;
    /** Anthropic-only caller restriction, preserved from the inbound request. */
    allowed_callers?: string[];
  }>;
  tool_choice?: {
    type: "auto" | "none" | "any";
    /** Anthropic's parallel limit rides on tool_choice, not a top-level field. */
    disable_parallel_tool_use?: boolean;
  } | { type: "tool"; name: string; disable_parallel_tool_use?: boolean };
  thinking?: { type: "enabled"; budget_tokens: number } | { type: "adaptive" };
  output_config?: { effort: "low" | "medium" | "high" | "xhigh" };
}

function codexPartToAnthropic(part: CodexContentPart): AnthropicContentBlock {
  if (part.type === "input_text") {
    return { type: "text", text: part.text };
  }
  const dataUri = /^data:([^;,]+);base64,(.+)$/s.exec(part.image_url);
  if (dataUri) {
    return { type: "image", source: { type: "base64", media_type: dataUri[1], data: dataUri[2] } };
  }
  return { type: "image", source: { type: "url", url: part.image_url } };
}

function codexToolsToAnthropic(tools: unknown[]): NonNullable<AnthropicMessageRequest["tools"]> {
  return tools.map((tool) => {
    if (!isRecord(tool) || tool.type !== "function" || typeof tool.name !== "string") {
      throw new TypeError("Anthropic upstream only supports Codex function tools");
    }
    const converted: NonNullable<AnthropicMessageRequest["tools"]>[number] = {
      name: tool.name,
      input_schema: isRecord(tool.parameters) ? tool.parameters : { type: "object", properties: {} },
    };
    if (typeof tool.description === "string") converted.description = tool.description;
    // Only forward `strict` when the caller asked for it: the internal
    // default for OpenAI-sourced tools is false, which matches Anthropic's
    // default, so the field stays off the wire unless it matters (issue #818).
    if (tool.strict === true) converted.strict = true;
    if (Array.isArray(tool.allowed_callers) && tool.allowed_callers.length > 0) {
      converted.allowed_callers = tool.allowed_callers.filter((c): c is string => typeof c === "string");
    }
    return converted;
  });
}

function codexToolChoiceToAnthropic(
  choice: CodexResponsesRequest["tool_choice"],
  disableParallel?: boolean,
): AnthropicMessageRequest["tool_choice"] {
  let converted: AnthropicMessageRequest["tool_choice"];
  if (choice === "auto" || choice === "none") converted = { type: choice };
  else if (choice === "required") converted = { type: "any" };
  else if (choice && typeof choice === "object" && choice.type === "function" && typeof choice.name === "string") {
    converted = { type: "tool", name: choice.name };
  } else if (choice !== undefined) {
    throw new TypeError("Unsupported Codex tool choice for Anthropic upstream");
  }

  // No explicit tool_choice defaults to auto when a parallel limit must be
  // carried. Anthropic places this flag on tool_choice, unlike OpenAI's
  // top-level field (#824).
  if (disableParallel === true) {
    converted ??= { type: "auto" };
    return { ...converted, disable_parallel_tool_use: true };
  }
  return converted;
}

function inputItemsToAnthropicMessages(input: CodexInputItem[]): AnthropicMessage[] {
  const messages: AnthropicMessage[] = [];

  for (const item of input) {
    if ("role" in item) {
      const role = item.role;
      if (role === "system" || role === "developer") continue; // handled via top-level system field

      const oaiRole = role as "user" | "assistant";
      if (typeof item.content === "string") {
        messages.push({ role: oaiRole, content: item.content });
      } else {
        messages.push({ role: oaiRole, content: item.content.map(codexPartToAnthropic) });
      }
    } else if (item.type === "function_call") {
      // Merge into preceding assistant message or create new one
      const toolUse: AnthropicContentBlock = {
        type: "tool_use",
        id: item.call_id,
        name: item.name,
        input: (() => {
          try { return JSON.parse(item.arguments) as unknown; } catch { return {}; }
        })(),
      };
      const last = messages.at(-1);
      if (last?.role === "assistant" && Array.isArray(last.content)) {
        last.content.push(toolUse);
      } else {
        messages.push({ role: "assistant", content: [toolUse] });
      }
    } else if (item.type === "function_call_output") {
      const toolResult: AnthropicContentBlock = {
        type: "tool_result",
        tool_use_id: item.call_id,
        content: item.output,
      };
      // tool_result must be inside a user message
      const last = messages.at(-1);
      if (last?.role === "user" && Array.isArray(last.content)) {
        last.content.push(toolResult);
      } else {
        messages.push({ role: "user", content: [toolResult] });
      }
    }
  }

  return messages;
}


export function translateCodexToAnthropicRequest(
  req: CodexResponsesRequest,
  modelId: string,
): AnthropicMessageRequest {
  const systemInstructions: string[] = [];
  if (req.instructions) {
    systemInstructions.push(req.instructions);
  }

  // Find additional system/developer instructions in input to merge into system field
  for (const item of req.input) {
    if ("role" in item && (item.role === "system" || item.role === "developer")) {
      if (typeof item.content === "string" && item.content.trim()) {
        systemInstructions.push(item.content.trim());
      }
    }
  }

  const messages = inputItemsToAnthropicMessages(req.input);

  const body: AnthropicMessageRequest = {
    model: modelId,
    messages,
    max_tokens: 8192,
    stream: req.stream,
  };

  if (systemInstructions.length > 0) {
    body.system = systemInstructions.join("\n\n");
  }

  if (req.tools?.length) {
    const tools = codexToolsToAnthropic(req.tools);
    body.tools = tools;
    body.tool_choice = codexToolChoiceToAnthropic(
      req.tool_choice,
      req.parallel_tool_calls === false,
    );
  }

  const forcedTool = body.tool_choice?.type === "any" || body.tool_choice?.type === "tool";
  if (req.reasoning?.effort && !forcedTool) {
    if (/^claude-(?:opus|sonnet|haiku)-(?:4-(?:[7-9]|[1-9][0-9])|[5-9])(?:-|$)/.test(modelId)) {
      body.thinking = { type: "adaptive" };
      const effort = req.reasoning.effort;
      const mappedEffort =
        effort === "low" || effort === "medium" || effort === "high" || effort === "xhigh"
          ? effort
          : effort === "max" || effort === "ultra" || effort === "persistent"
            ? "xhigh"
            : "medium";
      body.output_config = { effort: mappedEffort };
    } else {
      const budget = REASONING_EFFORT_BUDGET[req.reasoning.effort] ?? 8192;
      const supportsExpandedOutput = /^claude-(?:3-7|(?:sonnet|opus|haiku)-4)/.test(modelId);
      if (supportsExpandedOutput && budget >= body.max_tokens) {
        body.max_tokens = Math.min(32768, budget + 1024);
      }
      body.thinking = { type: "enabled", budget_tokens: Math.min(budget, body.max_tokens - 1) };
    }
  }

  return body;
}
