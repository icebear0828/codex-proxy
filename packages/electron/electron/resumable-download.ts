import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { AppUpdater, UpdateInfo } from "electron-updater";
import type { ElectronHttpExecutor } from "electron-updater/out/electronHttpExecutor.js";

type DownloadOptions = Parameters<ElectronHttpExecutor["download"]>[2];

function partialName(sha512: string): string {
  return createHash("sha256").update(sha512).digest("hex") + ".part";
}

async function fileSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
}

// electron-updater clears its pending directory on failure. Keep only the current
// asset outside it, keyed by the release digest (GitHub redirect URLs expire).
export function enableResumableDownloads(updater: AppUpdater, directory: string): () => void {
  // electron-updater 6.x has no public download hook. Adapt only the file
  // transfer, leaving release lookup, differential updates and installation intact.
  const executor = (updater as AppUpdater & { httpExecutor?: ElectronHttpExecutor }).httpExecutor;
  if (typeof executor?.download !== "function") return () => {};

  const original = executor.download;
  const disableDifferential = updater.disableDifferentialDownload;
  let files: UpdateInfo["files"] = [];
  const onAvailable = (info: UpdateInfo) => {
    files = info.files ?? [];
    updater.disableDifferentialDownload = disableDifferential || files.some(
      file => file.sha512 && existsSync(join(directory, partialName(file.sha512))),
    );
  };
  updater.on("update-available", onAvailable);

  executor.download = async (url, destination, options) => {
    const { sha512, cancellationToken } = options;
    const size = files.find(file => file.sha512 === sha512)?.size;
    if (!sha512 || size == null || !Number.isSafeInteger(size) || size < 1) {
      return original.call(executor, url, destination, options);
    }

    const name = partialName(sha512);
    const partial = join(directory, name);
    await mkdir(directory, { recursive: true });
    for (const other of await readdir(directory)) {
      if (other !== name && /^[a-f0-9]{64}\.part$/.test(other)) {
        await rm(join(directory, other), { force: true });
      }
    }

    // A failed differential transfer may already have reconstructed a prefix.
    const prefix = await fileSize(destination);
    if (prefix > 0 && prefix < size && prefix > (await fileSize(partial))) {
      await rename(destination, partial);
    }

    updater.disableDifferentialDownload = true;
    return cancellationToken.createPromise<string>((resolve, reject, onCancel) => {
      const controller = new AbortController();
      onCancel(() => controller.abort());
      transfer(updater.netSession, url, partial, size, sha512, options, controller)
        .then(async () => {
          controller.signal.throwIfAborted();
          await rename(partial, destination);
          updater.disableDifferentialDownload = disableDifferential;
          return destination;
        })
        .then(resolve, reject);
    });
  };

  return () => {
    updater.off("update-available", onAvailable);
    executor.download = original;
    updater.disableDifferentialDownload = disableDifferential;
  };
}

async function requestRange(
  session: Electron.Session, url: URL, options: DownloadOptions,
  offset: number, total: number, signal: AbortSignal,
) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(options.headers ?? {})) {
    if (value != null) headers.set(key, String(value));
  }
  if (offset) headers.set("Range", `bytes=${offset}-`);
  let response = await session.fetch(url.href, { headers, signal });
  if (offset && response.status === 416) {
    await response.body?.cancel();
    const fullHeaders = new Headers(headers);
    fullHeaders.delete("Range");
    response = await session.fetch(url.href, { headers: fullHeaders, signal });
    offset = 0;
  }
  if (response.status === 200) {
    // Range ignored: overwrite the partial with this full response.
    offset = 0;
  } else if (response.status !== 206 ||
    response.headers.get("content-range") !== `bytes ${offset}-${total - 1}/${total}`) {
    await response.body?.cancel();
    throw new Error(`Invalid update response (HTTP ${response.status})`);
  }
  if (!response.body) throw new Error("Empty update response");
  return { body: response.body, offset };
}

async function transfer(
  session: Electron.Session, url: URL, partial: string, total: number,
  sha512: string, options: DownloadOptions, controller: AbortController,
): Promise<void> {
  let offset = await fileSize(partial);
  if (offset > total) {
    await rm(partial);
    offset = 0;
  }

  const { signal } = controller;
  const started = Date.now();
  let last = started;
  let transferred = offset;
  let delta = 0;
  const report = (delta: number) => options.onProgress?.({
    transferred, delta, total, percent: transferred * 100 / total,
    bytesPerSecond: (transferred - offset) * 1000 / Math.max(1, Date.now() - started),
  });

  const timeout = setTimeout(() => controller.abort(), 60_000);
  try {
    if (offset < total) {
      const result = await requestRange(session, url, options, offset, total, signal);
      offset = result.offset;
      transferred = offset;
      report(0);
      await pipeline(result.body, async function* (source) {
        for await (const chunk of source) {
          timeout.refresh();
          transferred += chunk.length;
          if (transferred > total) throw new Error("Update exceeds expected size");
          delta += chunk.length;
          if (Date.now() - last >= 500 && transferred < total) {
            report(delta);
            last = Date.now();
            delta = 0;
          }
          yield chunk;
        }
      }, createWriteStream(partial, { flags: offset ? "a" : "w" }), { signal });
      if (transferred !== total) throw new Error("Incomplete update download");
    }
  } finally {
    clearTimeout(timeout);
  }

  // Verify the complete file, including any bytes saved by an earlier process.
  const hash = createHash("sha512");
  for await (const chunk of createReadStream(partial, { signal })) hash.update(chunk);
  if (hash.digest("base64") !== sha512) {
    await rm(partial);
    throw new Error("Update SHA-512 checksum mismatch");
  }
  report(delta);
}
