import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { serve } from "@hono/node-server";
import { WebSocket, WebSocketServer } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockConfig, createMockFingerprint } from "@helpers/config.js";
import { createTestDataDirectory } from "@helpers/test-data-directory.js";
import { ApiKeyPool } from "@src/auth/api-key-pool.js";
import { AccountPool } from "@src/auth/account-pool.js";
import { loadStaticModels } from "@src/models/model-store.js";
import { createRuntimeUpstreamRouter } from "@src/proxy/upstream-router-bootstrap.js";
import { _resetAllConversationQuarantines } from "@src/proxy/conversation-quarantine.js";
import { _resetWsPoolForTests, getWsPool } from "@src/proxy/ws-pool.js";
import type { WsCreateRequest } from "@src/proxy/ws-transport.js";
import { createResponsesRoutes } from "@src/routes/responses.js";
import { ResponsesWebSocketServer } from "@src/routes/responses-websocket.js";

const config = createMockConfig();
const fingerprint = createMockFingerprint();
const post = vi.fn();
let data: ReturnType<typeof createTestDataDirectory>;
vi.mock("@src/config.js", () => ({
  getConfig: () => config, getFingerprint: () => fingerprint,
}));
vi.mock("@src/paths.js", () => ({
  getDataDir: () => data.path,
  getConfigDir: () => resolve("tests/_fixtures"),
}));
vi.mock("@src/tls/transport.js", () => ({ getTransport: () => ({ post }) }));

const first = { role: "user", content: "Use the tool to check the number." };
const call = { type: "function_call", name: "check", call_id: "call1", arguments: "{}" };
const result = { type: "function_call_output", call_id: "call1", output: "23" };
const answer = { role: "assistant", type: "message", content: [{ type: "output_text", text: "23" }] };
const model = "test-gateway";
const completed = (id: string, output: unknown[]) => ({
  type: "response.completed", response: { id, status: "completed", output },
});

async function turn(ws: WebSocket, item: object, previous?: string) {
  const next = once(ws, "message");
  ws.send(JSON.stringify({
    type: "response.create", model, input: [item], previous_response_id: previous,
    stream: true, store: false, prompt_cache_key: "same-cache-key", service_tier: "fast",
  }));
  const [frame] = await next;
  return JSON.parse(frame.toString()) as { type: string; status?: number; code?: string; response?: { id: string } };
}

describe("custom codex-responses WS relay", () => {
  let gateway: WebSocketServer;
  let server: Server;
  let bridge: ResponsesWebSocketServer;
  let accountPool: AccountPool;
  let keys: ApiKeyPool;
  let incoming: WebSocket[];
  let seen: WsCreateRequest[];
  let rejectNext: string | undefined;
  let handshakeStatus: number | undefined;
  let client: WebSocket;
  let incompleteNext: boolean;

  async function connect() {
    const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/v1/responses`);
    await once(ws, "open");
    return ws;
  }

  beforeEach(async () => {
    data = createTestDataDirectory("gateway-ws");
    _resetWsPoolForTests();
    loadStaticModels();
    config.ws_pool = { enabled: true, codex_responses: true, max_per_account: 8, max_age_ms: 3300000 };
    config.server.proxy_api_key = null;
    incoming = [];
    seen = [];
    post.mockReset();
    rejectNext = undefined;
    incompleteNext = false;
    handshakeStatus = undefined;
    gateway = new WebSocketServer({
      host: "127.0.0.1", port: 0, path: "/v1/responses",
      verifyClient: (_info, cb) => cb(!handshakeStatus, handshakeStatus),
    });
    gateway.on("connection", (ws, req) => {
      incoming.push(ws);
      expect(req.headers["openai-beta"]).toBe("responses_websockets=2026-02-06");
      ws.on("message", (raw) => {
        seen.push(JSON.parse(raw.toString()) as WsCreateRequest);
        if (rejectNext === "close") {
          rejectNext = undefined;
          ws.close(1011, "gateway lost the upstream");
          return;
        }
        if (rejectNext) {
          ws.send(JSON.stringify({ type: "error", error: { code: rejectNext, message: "rejected" } }));
          rejectNext = undefined;
          return;
        }
        if (incompleteNext) {
          incompleteNext = false;
          ws.send(JSON.stringify({
            type: "response.incomplete",
            response: { id: "cut", status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] },
          }));
          return;
        }
        const output = seen.at(-1)?.generate === false ? [] : [seen.length === 1 ? call : answer];
        ws.send(JSON.stringify(completed(`r${seen.length}`, output)));
      });
    });
    await once(gateway, "listening");
    keys = new ApiKeyPool({ load: () => [], save: () => {} });
    for (const apiKey of ["test-one", "test-two"]) {
      keys.add({
        provider: "custom", model, apiKey, proxyId: "direct", wire: "codex-responses",
        baseUrl: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}/v1`,
      });
    }
    const router = createRuntimeUpstreamRouter(new Map(), {}, keys);
    accountPool = new AccountPool();
    const app = createResponsesRoutes(accountPool, undefined, undefined, router);
    server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }) as Server;
    await once(server, "listening");
    bridge = new ResponsesWebSocketServer({ server, app, accountPool });
    client = await connect();
  });

  afterEach(async () => {
    await bridge.close();
    await new Promise<void>((done) => server.close(() => done()));
    await getWsPool().shutdown();
    _resetWsPoolForTests();
    await new Promise<void>((done) => gateway.close(() => done()));
    keys.destroy();
    accountPool.destroy();
    data.cleanup();
  });

  it("pins the credential and socket, relays only the tool delta and rejects foreign IDs", async () => {
    expect((await turn(client, first)).response?.id).toBe("r1");
    const stranger = await connect();
    expect(await turn(stranger, result, "r1")).toMatchObject({ status: 400, code: "previous_response_not_found" });
    expect((await turn(client, result, "r1")).response?.id).toBe("r2");
    expect(incoming).toHaveLength(1);
    expect(seen).toHaveLength(2);
    expect(seen[1]).toMatchObject({
      type: "response.create", previous_response_id: "r1", input: [result], store: false,
      service_tier: "priority", prompt_cache_key: seen[0].prompt_cache_key,
    });
    expect(await turn(client, result, "r1")).toMatchObject({ status: 400, code: "previous_response_not_found" });
    expect(post).not.toHaveBeenCalled();
    client.close();
    await once(incoming[0], "close");
    expect(getWsPool().size()).toBe(0);
  });

  it.each(["disconnect", "stale", "in-flight close"])("repairs %s with the complete call and output, then resumes deltas", async (reason) => {
    await turn(client, first);
    if (reason === "disconnect") {
      incoming[0].close();
      await once(incoming[0], "close");
    } else {
      rejectNext = reason === "stale" ? "previous_response_not_found" : "close";
    }
    const restored = await turn(client, result, "r1");
    expect(incoming).toHaveLength(2);
    expect(seen.at(-1)?.input).toEqual([first, call, result]);
    expect(seen.at(-1)?.previous_response_id).toBeUndefined();
    await turn(client, first, restored.response?.id);
    expect(seen.at(-1)?.input).toEqual([first]);
    expect(seen.at(-1)?.previous_response_id).toBe(restored.response?.id);
    expect(post).not.toHaveBeenCalled();
  });

  it("never uses a gateway's empty warmup ID as model context", async () => {
    const next = once(client, "message");
    client.send(JSON.stringify({ type: "response.create", model, generate: false, input: [], prompt_cache_key: "same-cache-key" }));
    await next;
    expect(seen[0].generate).toBe(false);
    expect((await turn(client, first, "r1")).response?.id).toBe("r2");
    expect(seen[1].previous_response_id).toBeUndefined();
    expect(seen[1].input).toEqual([first]);
    expect(incoming).toHaveLength(2);
  });

  it("does not send a delta to another eligible account after its owner is disabled", async () => {
    await turn(client, first);
    const owner = keys.getAll().find((entry) => entry.lastUsedAt);
    expect(owner).toBeDefined();
    keys.setStatus(owner!.id, "disabled");
    expect(await turn(client, result, "r1")).toMatchObject({ status: 400, code: "previous_response_not_found" });
    expect(seen).toHaveLength(1);
    expect(post).not.toHaveBeenCalled();
  });

  it("requires full client input after losing a branch above the replay limit", async () => {
    await turn(client, { role: "user", content: "x".repeat(8 * 1024 * 1024) });
    incoming[0].close();
    await once(incoming[0], "close");
    expect(await turn(client, result, "r1")).toMatchObject({ status: 400, code: "previous_response_not_found" });
    expect(seen).toHaveLength(1);
    expect(post).not.toHaveBeenCalled();
  });

  it("does not replay a rate-limit error", async () => {
    await turn(client, first);
    rejectNext = "rate_limit_exceeded";
    expect(await turn(client, result, "r1")).toMatchObject({ status: 429 });
    expect(seen).toHaveLength(2);
    expect(post).not.toHaveBeenCalled();
  });

  it("treats response.incomplete as terminal and keeps the socket usable", async () => {
    incompleteNext = true;
    const frames: string[] = [];
    client.on("message", (raw) => frames.push((JSON.parse(raw.toString()) as { type: string }).type));
    expect((await turn(client, first)).type).toBe("response.incomplete");
    await new Promise((r) => setTimeout(r, 100));
    expect(frames).toEqual(["response.incomplete"]);
    expect((await turn(client, first)).response?.id).toBe("r2");
    expect(incoming).toHaveLength(1);
  });

  it("leaves continuations of responses it does not own to the normal route", async () => {
    await turn(client, first);
    post.mockImplementation(() => ({
      status: 200, headers: new Headers(),
      body: new Response(`event: response.completed\ndata: ${JSON.stringify(completed("stored", [answer]))}\n\n`).body,
    }));
    const send = async (previous?: string) => {
      const next = once(client, "message");
      client.send(JSON.stringify({
        type: "response.create", model, input: [first], store: true, stream: true, previous_response_id: previous,
      }));
      const [frame] = await next;
      return JSON.parse(frame.toString()) as { type: string; code?: string };
    };
    expect((await send()).type).toBe("response.completed");
    expect((await send("stored")).type).toBe("response.completed");
    expect(JSON.parse(post.mock.calls[1][2])).toMatchObject({ previous_response_id: "stored" });
    // The relay's own store:false id still cannot be continued as a stored one.
    expect(await send("r1")).toMatchObject({ code: "previous_response_not_found" });
  });

  it("keeps the policy quarantine across sockets when the client sends no cache key", async () => {
    config.policy_guard = {
      enabled: true, ttl_seconds: 3600, status_codes: [], error_codes: ["cyber_policy"], message_patterns: [],
    };
    try {
      const flagged = { role: "user", content: "content the gateway rejects" };
      const send = async (ws: WebSocket) => {
        const next = once(ws, "message");
        ws.send(JSON.stringify({ type: "response.create", model, input: [flagged], store: false, stream: true }));
        await next;
      };
      rejectNext = "cyber_policy";
      await send(client);
      await new Promise((r) => setTimeout(r, 50));
      await send(await connect());
      expect(seen).toHaveLength(1);
    } finally {
      config.policy_guard.enabled = false;
      _resetAllConversationQuarantines();
    }
  });

  it("does not share an upstream identity between keyless sockets with the same opening", async () => {
    const send = async (ws: WebSocket) => {
      const next = once(ws, "message");
      ws.send(JSON.stringify({ type: "response.create", model, input: [first], store: false, stream: true }));
      await next;
    };
    await send(client);
    await send(await connect());
    expect(seen[0].prompt_cache_key).toBeTruthy();
    expect(seen[1].prompt_cache_key).not.toBe(seen[0].prompt_cache_key);
  });

  it("uses only full HTTP bodies when the gateway does not upgrade", async () => {
    handshakeStatus = 404;
    post.mockImplementation(() => ({
      status: 200, headers: new Headers(),
      body: new Response(`event: response.completed\ndata: ${JSON.stringify(completed("http", [call]))}\n\n`).body,
    }));
    expect((await turn(client, first)).response?.id).toBe("http");
    await turn(client, result, "http");
    expect(post).toHaveBeenCalledTimes(2);
    const body = JSON.parse(post.mock.calls[1][2]);
    expect(body.input).toEqual([first, call, result]);
    expect(body).not.toHaveProperty("previous_response_id");
    expect(body).not.toHaveProperty("type");
  });
});
