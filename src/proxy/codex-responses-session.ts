import { randomUUID } from "node:crypto";
import { CodexApiError, type CodexInputItem, type CodexResponsesRequest } from "./codex-types.js";
import type { CodexResponsesUpstream } from "./codex-responses-upstream.js";
import type { UpstreamAdapter } from "./upstream-adapter.js";
import { isPreviousResponseNotFoundError } from "./error-classification.js";
import { getWsPool, WsReusedConnectionError, type PersistentWs } from "./ws-pool.js";
import { createPersistentWsConnection, type WsCreateRequest } from "./ws-transport.js";
import { isRecord } from "../translation/shared-utils.js";

// Keep only one completed branch, in memory, for the lifetime of the client
// socket. Above this limit continuation still works; recovery needs the client.
const MAX_REPLAY_BYTES = 8 * 1024 * 1024;

function missingHistory(): CodexApiError {
  return new CodexApiError(400, JSON.stringify({
    error: {
      type: "invalid_request_error",
      code: "previous_response_not_found",
      param: "previous_response_id",
      message: "Previous response not found; reconnect with full input history.",
    },
  }));
}

/** One downstream socket, serialized by ResponsesWebSocketServer. Neither
 * prompt_cache_key nor a gateway's response id is a cross-client capability. */
export class CodexResponsesSession {
  private readonly poolKey = `codex-responses:${randomUUID()}`;
  private ws?: PersistentWs;
  private history: CodexInputItem[] | null = [];
  private historyBytes = 0;
  private lastId?: string;
  private model?: string;
  private cacheKey?: string;
  private httpOnly = false;
  private owner?: CodexResponsesUpstream;
  private entryId?: string;
  /** Local policy-quarantine identity. Unlike the per-socket upstream key, it
   * survives a reconnect when the client sends no prompt_cache_key. */
  conversationId?: string;

  /** Credential that must serve this continuation, if this session owns it. */
  ownerEntryId(previousResponseId: string | undefined): string | undefined {
    return previousResponseId && previousResponseId === this.lastId ? this.entryId : undefined;
  }

  close(): void {
    this.ws?.closeGracefully();
    this.ws = undefined;
    this.lastId = undefined;
    this.history = [];
    this.historyBytes = 0;
    this.httpOnly = false;
    this.model = undefined;
    this.cacheKey = undefined;
    this.owner = undefined;
    this.entryId = undefined;
    this.conversationId = undefined;
  }

  canContinue(adapter: UpstreamAdapter, req: CodexResponsesRequest): boolean {
    return this.owner === adapter && this.lastId === req.previous_response_id
      && this.model === req.model && (!req.prompt_cache_key || req.prompt_cache_key === this.cacheKey);
  }

  /** The router caches adapters across clients. Bind only this request, without
   * putting mutable connection state on the shared adapter. */
  bind(
    adapter: CodexResponsesUpstream, entryId: string, req: CodexResponsesRequest, conversationId: string, warmup: boolean,
  ): UpstreamAdapter {
    if (!req.previous_response_id) {
      const key = req.prompt_cache_key || this.poolKey;
      if (adapter !== this.owner || req.model !== this.model || key !== this.cacheKey) this.close();
      this.lastId = undefined;
      this.entryId = entryId;
      this.owner = adapter;
      this.model = req.model;
      this.cacheKey = key;
      this.conversationId = conversationId;
    }
    const cacheKey = this.cacheKey;
    const session = this;
    return {
      tag: adapter.tag,
      createResponse: (request, signal) =>
        adapter.createResponse({ ...request, prompt_cache_key: cacheKey }, signal, this, warmup),
      async *parseStream(response) {
        const done: unknown[] = [];
        for await (const event of adapter.parseStream(response)) {
          const data = event.data;
          if (isRecord(data)) {
            if (data.type === "response.output_item.done") done.push(data.item);
            if (data.type === "response.completed" && isRecord(data.response)) {
              const { id, output } = data.response;
              const items = Array.isArray(output) && output.length ? output : done;
              session.complete(req, id, items, warmup);
            }
          }
          yield event;
        }
      },
    };
  }

  private complete(req: CodexResponsesRequest, id: unknown, output: unknown[], warmup: boolean): void {
    this.lastId = typeof id === "string" ? id : undefined;
    if (!req.previous_response_id) {
      this.history = [];
      this.historyBytes = 0;
    }
    if (!this.history) return;
    // Some gateways acknowledge an empty warmup in the relay, then close
    // the connection with 1011 on the first real input. There is no state
    // to resume here, so start generation on a clean socket.
    if (warmup && !req.input.length && !output.length && !this.history.length) {
      this.ws?.closeGracefully();
      this.ws = undefined;
    }
    // Never reconstruct a partial branch (e.g. a missing function call).
    if ((!output.length && !warmup) || !output.every(isRecord)) {
      this.history = null;
      return;
    }
    const additions = [...req.input, ...output as CodexInputItem[]];
    this.historyBytes += Buffer.byteLength(JSON.stringify(additions));
    this.history = this.historyBytes <= MAX_REPLAY_BYTES ? this.history.concat(additions) : null;
  }

  private fullInput(frame: WsCreateRequest): WsCreateRequest {
    if (!frame.previous_response_id) return frame;
    if (!this.history) throw missingHistory();
    const { previous_response_id: _, ...full } = frame;
    return { ...full, input: this.history.concat(frame.input) };
  }

  async send(
    wsUrl: string,
    headers: Record<string, string>,
    proxyUrl: string | null | undefined,
    frame: WsCreateRequest,
    signal: AbortSignal,
    http: (full: WsCreateRequest) => Promise<Response>,
  ): Promise<Response> {
    const fallback = () => {
      signal.throwIfAborted();
      if (frame.generate === false) throw new CodexApiError(426, "WebSocket warmup unavailable");
      const full = this.fullInput(frame);
      console.info(`[codex-responses] transport=http mode=${frame.previous_response_id ? "replay" : "full"}`);
      return http(full);
    };
    if (this.httpOnly) return fallback();

    if (frame.previous_response_id && this.history?.length === 0) frame = this.fullInput(frame);

    // Only repair a reused connection before any response has been exposed.
    // A fresh connection failure or an upstream rejection must propagate.
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      let acquired;
      try {
        acquired = await getWsPool().acquire(`codex-responses:${this.entryId}`, this.poolKey, (deps) => {
          if (frame.previous_response_id && !this.history) throw missingHistory();
          return createPersistentWsConnection({
            ...deps, wsUrl, headers, proxyUrl, handshakeTimeout: 15_000,
            // Keep custom gateway IDs out of the shared ChatGPT owner map.
            hooks: { onDead: deps.hooks.onDead },
          });
        });
      } catch (err) {
        if (err instanceof CodexApiError) throw err;
        const status = err instanceof Error && /^Unexpected server response: (\d{3})$/.exec(err.message);
        if (status) {
          const code = Number(status[1]);
          if (![404, 405, 426, 501].includes(code)) {
            throw new CodexApiError(code, "Responses WebSocket upgrade rejected");
          }
          this.httpOnly = true;
        }
        return fallback();
      }
      if (!("ws" in acquired)) return fallback();

      const delta = Boolean(frame.previous_response_id && acquired.ws === this.ws);
      this.ws = acquired.ws;
      const request = delta ? frame : this.fullInput(frame);
      const mode = request.generate === false ? "warmup"
        : delta ? "delta" : frame.previous_response_id || attempt ? "replay" : "full";
      try {
        return await acquired.ws.send({
          request, signal, reused: acquired.reused, onRateLimits: undefined,
          onSent: (bytes) => console.info(
            `[codex-responses] transport=ws mode=${mode} reused=${acquired.reused} bytes=${bytes}`,
          ),
        });
      } catch (err) {
        const stale = delta && isPreviousResponseNotFoundError(err);
        if (attempt || signal.aborted || !(stale || err instanceof WsReusedConnectionError)) throw err;
        this.ws.closeGracefully();
        this.ws = undefined;
        if (frame.previous_response_id && !this.history) throw missingHistory();
      }
    }
  }
}
