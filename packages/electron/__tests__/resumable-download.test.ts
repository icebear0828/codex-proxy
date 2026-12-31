import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CancellationToken, type AppUpdater } from "electron-updater";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableResumableDownloads } from "../electron/resumable-download.js";

const content = "0123456789";
const digest = (data: string) => createHash("sha512").update(data).digest("base64");
const url = new URL("https://example.org/update.exe");
let directory: string;
let destination: string;
let cache: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "codex-update-"));
  destination = join(directory, "temp-update.exe");
  cache = join(directory, "partials");
});
afterEach(() => rm(directory, { recursive: true, force: true }));

function setup(data = content) {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const original = vi.fn().mockResolvedValue(destination);
  const updater = Object.assign(new EventEmitter(), {
    httpExecutor: { download: original }, netSession: { fetch }, disableDifferentialDownload: false,
  });
  const restore = enableResumableDownloads(updater as unknown as AppUpdater, cache);
  const options = {
    sha512: digest(data), cancellationToken: new CancellationToken(),
    headers: { accept: "application/octet-stream" }, onProgress: vi.fn(),
  };
  updater.emit("update-available", { files: [{ sha512: options.sha512, size: data.length }] });
  const download = () => updater.httpExecutor.download(url, destination, options);
  const headers = (i = 0) => new Headers(fetch.mock.calls[i][1]?.headers);
  return { fetch, updater, restore, download, headers, options, original };
}

describe("desktop update transfers", () => {
  it("resumes at 90% after a restart and verifies the assembled installer", async () => {
    const first = setup();
    first.fetch.mockResolvedValue(new Response(content.slice(0, 9)));
    await expect(first.download()).rejects.toThrow("Incomplete");
    expect(first.headers().has("Range")).toBe(false);
    first.restore();
    expect(first.updater.httpExecutor.download).toBe(first.original);

    const next = setup();
    expect(next.updater.disableDifferentialDownload).toBe(true);
    next.fetch.mockResolvedValue(new Response("9", {
      status: 206, headers: { "Content-Range": "bytes 9-9/10" },
    }));
    await expect(next.download()).resolves.toBe(destination);
    expect(next.headers().get("Range")).toBe("bytes=9-");
    expect(next.headers().get("accept")).toBe("application/octet-stream");
    expect(next.options.onProgress.mock.calls.map(([p]) => p.percent)).toEqual([90, 100]);
    expect(await readFile(destination, "utf8")).toBe(content);
    expect(await readdir(cache)).toEqual([]);
    expect(next.updater.disableDifferentialDownload).toBe(false);
  });

  it.each([200, 416])("recovers when the server returns HTTP %i for a range", async status => {
    const { fetch, download, headers } = setup();
    // Prefix reconstructed by electron-updater before differential download failed.
    await writeFile(destination, "0123");
    if (status === 416) fetch.mockResolvedValueOnce(new Response(null, { status }));
    fetch.mockResolvedValue(new Response(content));
    await download();
    expect(fetch).toHaveBeenCalledTimes(status === 416 ? 2 : 1);
    if (status === 416) expect(headers(1).has("Range")).toBe(false);
    else expect(headers().get("Range")).toBe("bytes=4-");
    expect(await readFile(destination, "utf8")).toBe(content);
  });

  it("does not append a mismatched range or discard a good prefix", async () => {
    const { fetch, download } = setup();
    await writeFile(destination, "0123");
    fetch.mockResolvedValue(new Response("56789", {
      status: 206, headers: { "content-range": "bytes 5-9/10" },
    }));
    await expect(download()).rejects.toThrow("Invalid update response");
    const [file] = await readdir(cache);
    expect(await readFile(join(cache, file), "utf8")).toBe("0123");
  });

  it("drops a corrupt prefix and never hands it to the installer", async () => {
    const { fetch, download, headers } = setup();
    await writeFile(destination, "bad");
    fetch.mockResolvedValueOnce(new Response("3456789", {
      status: 206, headers: { "content-range": "bytes 3-9/10" },
    }));
    await expect(download()).rejects.toThrow("checksum mismatch");
    expect(await readdir(cache)).toEqual([]);
    expect(await readdir(directory)).not.toContain("temp-update.exe");
    fetch.mockResolvedValue(new Response(content));
    await download();
    expect(headers(1).has("Range")).toBe(false);
  });

  it("never mixes different release digests, even when the URL is unchanged", async () => {
    const first = setup();
    first.fetch.mockResolvedValue(new Response("012"));
    await expect(first.download()).rejects.toThrow("Incomplete");
    const next = setup("new");
    next.fetch.mockResolvedValue(new Response("new"));
    await next.download();
    expect(next.headers().has("Range")).toBe(false);
    expect(await readdir(cache)).toEqual([]);
    expect(await readFile(destination, "utf8")).toBe("new");
  });

  it("aborts the request on cancellation and keeps the partial for later", async () => {
    const { fetch, download, options } = setup();
    await writeFile(destination, "0123");
    fetch.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(new Error("aborted")));
      options.cancellationToken.cancel();
    }));
    await expect(download()).rejects.toThrow("cancelled");
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
    const [file] = await readdir(cache);
    expect(await readFile(join(cache, file), "utf8")).toBe("0123");
  });

  it("delegates downloads without size metadata to the original executor", async () => {
    const { updater, original, download, fetch } = setup();
    updater.emit("update-available", { files: [{ sha512: digest(content) }] });
    await download();
    expect(original).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
  });
});
