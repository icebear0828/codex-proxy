/**
 * Google Gemini API route handler.
 * POST /v1beta/models/{model}:generateContent — non-streaming
 * POST /v1beta/models/{model}:streamGenerateContent — streaming
 * POST /v1beta/models/{model}:countTokens — local token estimate (no upstream)
 */

import { Hono } from "hono";
import type { StatusCode } from "hono/utils/http-status";
import type { GeminiErrorResponse } from "../types/gemini.js";
import { GEMINI_STATUS_MAP } from "../types/gemini.js";
import { GeminiGenerateContentRequestSchema } from "../types/gemini.js";
import type {
  GeminiGenerateContentRequest,
  GeminiPart,
} from "../types/gemini.js";
import type { AccountPool } from "../auth/account-pool.js";
import type { CookieJar } from "../proxy/cookie-jar.js";
import type { ProxyPool } from "../proxy/proxy-pool.js";
import {
  translateGeminiToCodexRequest,
} from "../translation/gemini-to-codex.js";
import {
  streamCodexToGemini,
  collectCodexToGeminiResponse,
} from "../translation/codex-to-gemini.js";
import { getConfig } from "../config.js";
import { apiKeyAuth } from "../middleware/api-key-auth.js";
import { getModelCatalog, getModelStoreDebug } from "../models/model-store.js";
import {
  handleProxyRequest,
} from "./shared/proxy-handler.js";
import { handleDirectRequest } from "./shared/direct-request-handler.js";
import { getApiKeyLogAccount } from "./shared/log-account.js";
import type { FormatAdapter, ProxyRequest } from "./shared/proxy-handler-types.js";
import type { UpstreamRouter } from "../proxy/upstream-router.js";
import type { ClientKeyPool } from "../auth/client-key-pool.js";
import type { FallbackUpstreamStore } from "../auth/fallback-upstream.js";
import { validateClientKeyModel } from "./shared/proxy-handler-utils.js";
import { isModelIdDisabled } from "../models/disabled-models.js";
import { extractProxyApiKey } from "../utils/extract-api-key.js";
import { resolveDefaultTools, mergeDefaultTools } from "./shared/default-tools.js";
import { isRecord } from "../translation/shared-utils.js";
import { estimateTextTokens, estimateUnknownTokens } from "../utils/token-estimate.js";

/** Flat per-image token charge: Gemini bills images by tile, not by base64
 *  length, so estimating raw base64 characters would over-count enormously. */
const GEMINI_IMAGE_TOKEN_ESTIMATE = 258;

function estimatePartTokens(part: GeminiPart): number {
  if (part.inlineData) return GEMINI_IMAGE_TOKEN_ESTIMATE;
  if (part.functionCall) return estimateUnknownTokens(part.functionCall);
  if (part.functionResponse) return estimateUnknownTokens(part.functionResponse);
  return estimateTextTokens(part.text ?? "");
}

/**
 * Local token estimate for `:countTokens`.
 *
 * Gemini clients call this before sending a request, so it must never touch
 * the upstream. The accounting mirrors the Anthropic
 * `/v1/messages/count_tokens` estimator: text + structural overhead, with CJK
 * counted per character.
 */
function estimateGeminiTokens(
  req: GeminiGenerateContentRequest,
  model: string,
): number {
  const systemTokens = req.systemInstruction
    ? estimateUnknownTokens(req.systemInstruction) + 4
    : 0;
  const contentTokens = req.contents.reduce(
    (sum, content) =>
      sum +
      4 +
      estimateTextTokens(content.role ?? "user") +
      content.parts.reduce(
        (partsSum, part) => partsSum + estimatePartTokens(part as GeminiPart),
        0,
      ),
    0,
  );
  const toolTokens = (req.tools ?? []).reduce(
    (sum, tool) => sum + 16 + estimateUnknownTokens(tool),
    0,
  );
  const toolConfigTokens = req.toolConfig ? estimateUnknownTokens(req.toolConfig) : 0;
  const generationConfigTokens = req.generationConfig
    ? estimateUnknownTokens(req.generationConfig)
    : 0;

  return Math.max(
    1,
    estimateTextTokens(model) +
      systemTokens +
      contentTokens +
      toolTokens +
      toolConfigTokens +
      generationConfigTokens +
      3,
  );
}

function makeError(
  code: number,
  message: string,
  status?: string,
): GeminiErrorResponse {
  return {
    error: {
      code,
      message,
      status: status ?? GEMINI_STATUS_MAP[code] ?? "INTERNAL",
    },
  };
}

/**
 * Parse model name and action from the URL param.
 * e.g. "gemini-2.5-pro:generateContent" → { model: "gemini-2.5-pro", action: "generateContent" }
 */
function parseModelAction(param: string): {
  model: string;
  action: string;
} | null {
  const lastColon = param.lastIndexOf(":");
  if (lastColon <= 0) return null;
  return {
    model: param.slice(0, lastColon),
    action: param.slice(lastColon + 1),
  };
}

/**
 * Live-only catalog (no static fallback entries): `getModelCatalog()` appends
 * hardcoded `KNOWN_OFFICIAL_MODELS` that may already be retired, so restrict
 * it to the IDs present in the live model store.
 */
function getLiveCatalog() {
  const liveIds = new Set(getModelStoreDebug().models.map((m) => m.id));
  return getModelCatalog().filter((m) => liveIds.has(m.id) && !isModelIdDisabled(m.id));
}

const GEMINI_FORMAT: FormatAdapter = {
  tag: "Gemini",
  noAccountStatus: 503,
  formatNoAccount: () =>
    makeError(
      503,
      "No available accounts. All accounts are expired or rate-limited.",
      "UNAVAILABLE",
    ),
  format429: (msg) => makeError(429, msg, "RESOURCE_EXHAUSTED"),
  formatError: (status, msg) => makeError(status, msg),
  streamTranslator: ({ api, response, model, onUsage, onResponseId, onResponseCompleted, tupleSchema }) =>
    streamCodexToGemini(api, response, model, onUsage, onResponseId, tupleSchema, onResponseCompleted),
  collectTranslator: ({ api, response, model, tupleSchema }) =>
    collectCodexToGeminiResponse(api, response, model, tupleSchema),
};

export function createGeminiRoutes(
  accountPool: AccountPool,
  cookieJar?: CookieJar,
  proxyPool?: ProxyPool,
  upstreamRouter?: UpstreamRouter,
  clientKeyPool?: ClientKeyPool,
  fallbackUpstream?: FallbackUpstreamStore,
): Hono {
  const app = new Hono();

  // Handle both generateContent and streamGenerateContent
  app.post("/v1beta/models/:modelAction", apiKeyAuth(accountPool, clientKeyPool), async (c) => {
    const modelActionParam = c.req.param("modelAction");
    const parsedAction = parseModelAction(modelActionParam);

    if (
      !parsedAction ||
      (parsedAction.action !== "generateContent" &&
        parsedAction.action !== "streamGenerateContent" &&
        parsedAction.action !== "countTokens")
    ) {
      c.status(400);
      return c.json(
        makeError(
          400,
          `Invalid action. Expected :generateContent, :streamGenerateContent or :countTokens, got: ${modelActionParam}`,
        ),
      );
    }

    const { model: geminiModel, action } = parsedAction;

    const modelCheck = validateClientKeyModel(c, geminiModel);
    if (!modelCheck.allowed) {
      c.status(403);
      // makeError(code, message, status): the allow-list message belongs in
      // `message`; previously the two were swapped, so clients saw
      // message="PERMISSION_DENIED" and status="'x' is not allowed...".
      return c.json(
        makeError(403, modelCheck.message || "Model not allowed", "PERMISSION_DENIED"),
      );
    }

    // countTokens is answered locally — it must never reach the upstream and
    // does not require an authenticated account (google-genai SDKs call it
    // before the first real request, including during startup).
    if (action === "countTokens") {
      const rawBody = await c.req.json().catch(() => null);
      const parsed = GeminiGenerateContentRequestSchema.safeParse(rawBody);
      if (!parsed.success) {
        c.status(400);
        return c.json(
          makeError(
            400,
            `Invalid request: ${parsed.error.message}`,
            "INVALID_ARGUMENT",
          ),
        );
      }

      return c.json({
        totalTokens: estimateGeminiTokens(parsed.data, geminiModel),
      });
    }

    const routeMatch = upstreamRouter?.resolveMatch(geminiModel);
    const allowUnauthenticated = routeMatch?.kind === "api-key" || routeMatch?.kind === "adapter";

    // Auth check (a configured fallback upstream apikey is a valid last-resort).
    if (!allowUnauthenticated && !accountPool.isAuthenticated() && !fallbackUpstream?.isConfigured()) {
      c.status(401);
      return c.json(
        makeError(
          401,
          "Not authenticated. Please login first at /",
          "UNAUTHENTICATED",
        ),
      );
    }

    // Parse body
    const rawBody = await c.req.json();
    const parsed = GeminiGenerateContentRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      c.status(400);
      return c.json(
        makeError(
          400,
          `Invalid request: ${parsed.error.message}`,
          "INVALID_ARGUMENT",
        ),
      );
    }

    const defaultTools = resolveDefaultTools(c, { allowUnauthenticated });
    const { codexRequest, tupleSchema } = translateGeminiToCodexRequest(
      parsed.data,
      geminiModel,
    );
    if (defaultTools.length > 0) {
      codexRequest.tools = mergeDefaultTools(codexRequest.tools, defaultTools);
    }

    console.log(
      `[Gemini] Model: ${geminiModel} → ${codexRequest.model}`,
    );

    const isStreaming =
      action === "streamGenerateContent" ||
      c.req.query("alt") === "sse";

    const proxyReq: ProxyRequest = {
      codexRequest,
      model: geminiModel,
      isStreaming,
      clientConversationId: c.req.header("x-conversation-id") || c.req.header("x-session-id"),
      tupleSchema,
      expectsImageGen: Array.isArray(codexRequest.tools)
        && codexRequest.tools.some((tool) => isRecord(tool) && tool.type === "image_generation"),
    };

    if (routeMatch?.kind === "api-key" || routeMatch?.kind === "adapter") {
      const directModel = routeMatch.resolvedModel ?? geminiModel;
      const directReq = {
        ...proxyReq,
        model: directModel,
        codexRequest: { ...codexRequest, model: directModel },
      };
      return handleDirectRequest({
        c,
        upstream: routeMatch.adapter,
        req: directReq,
        fmt: GEMINI_FORMAT,
        account: getApiKeyLogAccount(routeMatch.kind === "api-key" ? routeMatch.entry : undefined),
        onUsage: routeMatch.kind === "api-key" && routeMatch.entry.provider === "antigravity"
          ? (usage) => upstreamRouter?.recordApiKeyUsage(routeMatch.entry.id, usage, directReq.expectsImageGen)
          : undefined,
      });
    }

    return handleProxyRequest({ c, accountPool, cookieJar, req: proxyReq, fmt: GEMINI_FORMAT, proxyPool, fallbackUpstream });
  });

  // List available models (Gemini format)
  app.get("/v1beta/models", apiKeyAuth(accountPool, clientKeyPool), (c) => {
    let catalog = getLiveCatalog();
    const token = extractProxyApiKey(c);
    if (token && clientKeyPool) {
      const clientKey = clientKeyPool.getByKey(token);
      if (clientKey?.allowed_models && clientKey.allowed_models.length > 0) {
        catalog = catalog.filter((m) => clientKey.allowed_models!.includes(m.id));
      }
    }

    const models = catalog.map((m) => ({
      name: `models/${m.id}`,
      displayName: m.displayName,
      description: m.description,
      supportedGenerationMethods: [
        "generateContent",
        "streamGenerateContent",
        "countTokens",
      ],
    }));

    return c.json({ models });
  });

  return app;
}
