/**
 * End-to-end integration test for issue #903:
 * VS Code Copilot / Responses API old-session stale `previous_response_id` recovery.
 *
 * Wires the real route, proxy-handler, CodexApi, ws-transport, WsConnectionPool,
 * SessionAffinityMap, and ResponsesWebSocketServer against a real local
 * WebSocketServer mimicking the ChatGPT Codex WS backend.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { WebSocketServer, WebSocket } from "ws";
import { serve } from "@hono/node-server";
import type { AddressInfo } from "net";
import type { Server } from "http";
import { createMockConfig, createMockFingerprint } from "@helpers/config.js";
import { createValidJwt } from "@helpers/jwt.js";
import type { WsCreateRequest } from "@src/proxy/ws-transport.js";

const mockConfig = createMockConfig();
const mockFingerprint = createMockFingerprint();
let tempDataDir = "";

vi.mock("@src/config.js", () => ({
  getConfig: vi.fn(() => mockConfig),
  getFingerprint: vi.fn(() => mockFingerprint),
}));

vi.mock("@src/paths.js", () => ({
  getDataDir: vi.fn(() => tempDataDir),
  getConfigDir: vi.fn(() => resolve(process.cwd(), "tests/_fixtures")),
}));

vi.mock("@src/models/model-fetcher.js", () => ({
  triggerImmediateRefresh: vi.fn(),
  startModelRefresh: vi.fn(),
  stopModelRefresh: vi.fn(),
}));

import { AccountPool } from "@src/auth/account-pool.js";
import { getSessionAffinityMap } from "@src/auth/session-affinity.js";
import { loadStaticModels } from "@src/models/model-store.js";
import { _resetWsPoolForTests, getWsPool } from "@src/proxy/ws-pool.js";
import { createResponsesRoutes } from "@src/routes/responses.js";
import { ResponsesWebSocketServer } from "@src/routes/responses-websocket.js";

interface UpstreamSeen {
  connection: number;
  payload: WsCreateRequest;
}

function receiveJsonFrames(ws: WebSocket, count: number): Promise<unknown[]> {
  const frames: unknown[] = [];
  return new Promise((resolve, reject) => {
    const onMessage = (data: Buffer | string) => {
      const raw = typeof data === "string" ? data : data.toString("utf-8");
      frames.push(JSON.parse(raw));
      if (frames.length >= count) {
        cleanup();
        resolve(frames);
      }
    };
    const onClose = () => {
      cleanup();
      reject(new Error(`socket closed after ${frames.length}/${count} frames`));
    };
    const cleanup = () => {
      ws.off("message", onMessage);
      ws.off("close", onClose);
    };
    ws.on("message", onMessage);
    ws.on("close", onClose);
  });
}

describe("integration: stale explicit previous_response_id self-healing (#903)", () => {
  let upstreamServer: WebSocketServer;
  let upstreamPort: number;
  let upstreamConnections: number;
  let upstreamSeen: UpstreamSeen[];
  let responseSeq: number;

  let accountPool: AccountPool;
  let httpServer: Server;
  let httpPort: number;
  let wsServer: ResponsesWebSocketServer;

  beforeEach(async () => {
    tempDataDir = mkdtempSync(join(tmpdir(), "codex-proxy-stale-session-"));
    _resetWsPoolForTests();
    getSessionAffinityMap().dispose();
    loadStaticModels();

    upstreamConnections = 0;
    upstreamSeen = [];
    responseSeq = 0;

    upstreamServer = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    upstreamServer.on("connection", (socket) => {
      const connection = ++upstreamConnections;
      socket.on("message", (raw) => {
        const payload = JSON.parse(raw.toString("utf-8")) as WsCreateRequest;
        upstreamSeen.push({ connection, payload });
        const id = `resp_live_${++responseSeq}`;
        socket.send(JSON.stringify({
          type: "response.created",
          response: { id, status: "in_progress" },
        }));
        socket.send(JSON.stringify({
          type: "response.output_text.delta",
          delta: `reply-${responseSeq}`,
        }));
        socket.send(JSON.stringify({
          type: "response.completed",
          response: {
            id,
            status: "completed",
            output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: `reply-${responseSeq}` }] }],
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
          },
        }));
      });
    });
    await new Promise<void>((resolve) => upstreamServer.once("listening", resolve));
    const upAddr = upstreamServer.address() as AddressInfo;
    upstreamPort = upAddr.port;
    mockConfig.api.base_url = `ws://127.0.0.1:${upstreamPort}`;
    mockConfig.auth.request_interval_ms = 0;

    accountPool = new AccountPool();
    accountPool.addAccount(createValidJwt({
      accountId: "acct-stale-test",
      email: "stale@test.com",
      planType: "plus",
    }));

    const app = createResponsesRoutes(accountPool);
    const handle = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    httpServer = handle as unknown as Server;
    await new Promise<void>((resolve) => httpServer.once("listening", () => resolve()));
    httpPort = (httpServer.address() as AddressInfo).port;
    wsServer = new ResponsesWebSocketServer({ server: httpServer, app, accountPool });
  });

  afterEach(async () => {
    await wsServer?.close();
    if (httpServer) {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
    await getWsPool().shutdown();
    _resetWsPoolForTests();
    getSessionAffinityMap().dispose();
    accountPool?.destroy();
    if (upstreamServer) {
      await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
    }
    if (tempDataDir) {
      rmSync(tempDataDir, { recursive: true, force: true });
      tempDataDir = "";
    }
  });

  it("HTTP streaming POST /v1/responses returns 400 JSON previous_response_not_found after WS loss and heals on full-history retry", async () => {
    const baseUrl = `http://127.0.0.1:${httpPort}/v1/responses`;

    // Turn 1: fresh session establishes resp_live_1 on pooled WS #1
    const turn1 = await fetch(baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "codex",
        prompt_cache_key: "vscode-session-1",
        input: [{ role: "user", content: "turn 1" }],
        stream: true,
      }),
    });
    expect(turn1.status).toBe(200);
    const turn1Text = await turn1.text();
    expect(turn1Text).toContain("resp_live_1");
    expect(upstreamConnections).toBe(1);

    // Simulate old session: owning upstream WS closes (idle timeout / 1006 / restart)
    for (const client of upstreamServer.clients) {
      client.terminate();
    }
    for (let i = 0; i < 100 && getWsPool().ownerWsId("resp_live_1") !== null; i++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    expect(getWsPool().ownerWsId("resp_live_1")).toBeNull();

    // Turn 2 (stale): VS Code Copilot sends previous_response_id: resp_live_1 with stream: true
    const turn2Stale = await fetch(baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "codex",
        prompt_cache_key: "vscode-session-1",
        previous_response_id: "resp_live_1",
        input: [{ role: "user", content: "turn 2" }],
        stream: true,
      }),
    });

    // Must match VS Code Copilot's exact check in chatMLFetcher.ts:
    //   response.status === 400 && (jsonData?.error ?? jsonData)?.code === 'previous_response_not_found'
    expect(turn2Stale.status).toBe(400);
    expect(turn2Stale.headers.get("content-type")).toContain("application/json");
    const parsed = await turn2Stale.json() as { error?: { code?: string; type?: string; param?: string; message?: string } };
    const errObj = parsed.error ?? (parsed as Record<string, unknown>);
    expect(errObj.code).toBe("previous_response_not_found");
    expect(errObj.type).toBe("invalid_request_error");
    expect(errObj.param).toBe("previous_response_id");
    // Must NOT have wasted a fresh upstream WS carrying the dead store=false ID
    expect(upstreamConnections).toBe(1);
    expect(upstreamSeen).toHaveLength(1);

    // Turn 2 (auto-retry by client with ignoreStatefulMarker: true): full history, no previous_response_id
    const turn2Retry = await fetch(baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "codex",
        prompt_cache_key: "vscode-session-1",
        input: [
          { role: "user", content: "turn 1" },
          { role: "assistant", content: "reply-1" },
          { role: "user", content: "turn 2" },
        ],
        stream: true,
      }),
    });
    expect(turn2Retry.status).toBe(200);
    expect(turn2Retry.headers.get("content-type")).toContain("text/event-stream");
    const turn2RetryText = await turn2Retry.text();
    expect(turn2RetryText).toContain("resp_live_2");
    expect(upstreamConnections).toBe(2);
    expect(upstreamSeen[1].payload.previous_response_id).toBeUndefined();

    // Turn 3: subsequent turn chains smoothly on the newly established WS #2
    const turn3 = await fetch(baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "codex",
        prompt_cache_key: "vscode-session-1",
        previous_response_id: "resp_live_2",
        input: [{ role: "user", content: "turn 3" }],
        stream: true,
      }),
    });
    expect(turn3.status).toBe(200);
    const turn3Text = await turn3.text();
    expect(turn3Text).toContain("resp_live_3");
    expect(upstreamConnections).toBe(2);
    expect(upstreamSeen[2].connection).toBe(2);
    expect(upstreamSeen[2].payload.previous_response_id).toBe("resp_live_2");
  });

  it("client-facing WS /v1/responses emits structured 400 previous_response_not_found frame and heals on retry", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${httpPort}/v1/responses`);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });

    try {
      const errFramesPromise = receiveJsonFrames(ws, 1);
      ws.send(JSON.stringify({
        type: "response.create",
        model: "codex",
        previous_response_id: "resp_ancient_missing",
        input: [{ role: "user", content: "hello old session" }],
        stream: true,
      }));
      const [errFrame] = await errFramesPromise;
      expect(errFrame).toEqual({
        type: "error",
        status: 400,
        code: "previous_response_not_found",
        param: "previous_response_id",
        message: "Previous response with id 'resp_ancient_missing' not found.",
        error: {
          type: "invalid_request_error",
          code: "previous_response_not_found",
          param: "previous_response_id",
          message: "Previous response with id 'resp_ancient_missing' not found.",
        },
      });
      expect(upstreamConnections).toBe(0);

      // Client retries without previous_response_id on the same WS
      const okFramesPromise = receiveJsonFrames(ws, 3);
      ws.send(JSON.stringify({
        type: "response.create",
        model: "codex",
        input: [{ role: "user", content: "full history replay" }],
        stream: true,
      }));
      const okFrames = await okFramesPromise as Array<{ type?: string }>;
      expect(okFrames.map((f) => f.type)).toEqual([
        "response.created",
        "response.output_text.delta",
        "response.completed",
      ]);
      expect(upstreamConnections).toBe(1);
    } finally {
      ws.close();
    }
  });
});
