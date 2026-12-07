import Pako from "pako";
import {
  LoadAbortedError,
  MultiThreadingRequestClass,
  RemoteFragmentSource,
} from "../../model/model-types";
import { isRawBuffer } from "../../utils/misc/buffer";
import { ThreadController } from "./thread-controller";
import { VirtualFragmentsModel } from "../../virtual-model";

const CACHE_OPERATION_TIMEOUT_MS = 5_000;
const CACHE_STREAM_HIGH_WATER_MARK_BYTES = 64 * 1024;
const DOWNLOAD_PROGRESS_INTERVAL_MS = 150;
const LOAD_PROGRESS_MIN_INTERVAL_MS = 150;

/**
 * Pull-driven ReadableStream with a bounded in-memory byte queue so concurrent
 * CacheStorage persistence never buffers an entire large model in RAM, while
 * both cache failures (e.g. QuotaExceededError without consuming the body) and
 * load aborts immediately wake any backpressured write and release buffered
 * chunks.
 */
class BoundedCacheStream {
  readonly readable: ReadableStream<Uint8Array>;
  private controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  private readonly queue: Uint8Array[] = [];
  private queuedBytes = 0;
  private pullRequested = false;
  private closed = false;
  private failed = false;
  private drainWaiter: (() => void) | null = null;

  constructor(
    private readonly highWaterMarkBytes = CACHE_STREAM_HIGH_WATER_MARK_BYTES,
  ) {
    this.readable = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          this.controller = controller;
        },
        pull: (controller) => {
          if (this.failed) return;
          const next = this.queue.shift();
          if (next) {
            this.queuedBytes -= next.byteLength;
            try {
              controller.enqueue(next);
            } catch (err) {
              this.fail(err);
              return;
            }
            this.maybeResolveDrain();
            if (this.closed && this.queue.length === 0) {
              this.closeController();
            }
            return;
          }
          if (this.closed) {
            this.closeController();
            return;
          }
          this.pullRequested = true;
        },
        cancel: () => {
          this.fail();
        },
      },
      { highWaterMark: 0 },
    );
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get isFailed(): boolean {
    return this.failed;
  }

  async write(chunk: Uint8Array, signal: AbortSignal): Promise<void> {
    if (this.failed || this.closed || signal.aborted) return;
    if (this.pullRequested && this.controller) {
      this.pullRequested = false;
      try {
        this.controller.enqueue(chunk);
        return;
      } catch (err) {
        this.fail(err);
        return;
      }
    }
    this.queue.push(chunk);
    this.queuedBytes += chunk.byteLength;
    while (
      !this.failed &&
      !this.closed &&
      !signal.aborted &&
      this.queuedBytes >= this.highWaterMarkBytes
    ) {
      await this.waitForDrain(signal);
    }
  }

  close(): void {
    if (this.failed || this.closed) return;
    this.closed = true;
    this.resolveDrain();
    if (this.queue.length === 0) {
      this.closeController();
    }
  }

  fail(reason?: unknown): void {
    if (this.failed) return;
    this.failed = true;
    this.closed = true;
    this.pullRequested = false;
    this.queue.length = 0;
    this.queuedBytes = 0;
    this.resolveDrain();
    if (this.controller) {
      const ctrl = this.controller;
      this.controller = null;
      try {
        ctrl.error(reason ?? new Error("Model artifact cache write aborted."));
      } catch {
        // Controller may already be closed or errored.
      }
    }
  }

  private closeController(): void {
    if (!this.controller) return;
    const ctrl = this.controller;
    this.controller = null;
    try {
      ctrl.close();
    } catch {
      // Controller may already be closed or errored.
    }
  }

  private maybeResolveDrain(): void {
    if (this.queuedBytes < this.highWaterMarkBytes) {
      this.resolveDrain();
    }
  }

  private resolveDrain(): void {
    const waiter = this.drainWaiter;
    if (!waiter) return;
    this.drainWaiter = null;
    waiter();
  }

  private waitForDrain(signal: AbortSignal): Promise<void> {
    if (
      this.failed ||
      this.closed ||
      signal.aborted ||
      this.queuedBytes < this.highWaterMarkBytes
    ) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (this.drainWaiter === finish) {
          this.drainWaiter = null;
        }
        clearTimeout(deadline);
        signal.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        this.fail(new DOMException("Aborted", "AbortError"));
        finish();
      };
      const deadline = setTimeout(() => {
        this.fail(new Error("Model artifact cache write timed out."));
        finish();
      }, CACHE_OPERATION_TIMEOUT_MS);
      this.drainWaiter = finish;
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }
}

function isQuotaExceededError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name?: unknown }).name === "QuotaExceededError"
  );
}

async function settleCacheOperation<T>(
  operation: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  let stopWaiting = () => {};
  const interruption = new Promise<never>((_resolve, reject) => {
    const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
    const deadline = setTimeout(() => {
      reject(new Error("Model artifact cache operation timed out."));
    }, CACHE_OPERATION_TIMEOUT_MS);
    stopWaiting = () => {
      clearTimeout(deadline);
      signal?.removeEventListener("abort", onAbort);
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([operation, interruption]);
  } finally {
    stopWaiting();
  }
}

async function cleanupSupersededKeys(
  cache: Cache,
  cacheKeyUrl: string,
  cacheVersionPrefixUrl: string,
): Promise<void> {
  try {
    const requests = await cache.keys();
    await Promise.all(
      requests
        .filter(
          (req) =>
            req.url !== cacheKeyUrl &&
            req.url.startsWith(cacheVersionPrefixUrl),
        )
        .map((req) => cache.delete(req).catch(() => undefined)),
    );
  } catch {
    // Best-effort cache maintenance.
  }
}

async function evictCacheEntries(
  cache: Cache,
  cacheKeyUrl: string,
  cacheVersionPrefixUrl?: string,
): Promise<void> {
  try {
    const requests = (await cache.keys()).filter(
      (req) => req.url !== cacheKeyUrl,
    );
    const superseded = cacheVersionPrefixUrl
      ? requests.filter((req) => req.url.startsWith(cacheVersionPrefixUrl))
      : [];
    const others = cacheVersionPrefixUrl
      ? requests.filter((req) => !req.url.startsWith(cacheVersionPrefixUrl))
      : requests;
    const candidates = [...superseded, ...others.slice(0, 4)];
    for (const req of candidates) {
      await cache.delete(req).catch(() => undefined);
    }
  } catch {
    // Best-effort cache maintenance.
  }
}

interface CacheSink {
  cache: Cache;
  cacheKeyUrl: string;
  cacheVersionPrefixUrl?: string;
}

export class ThreadModelCreator extends ThreadController {
  protected getId() {
    return MultiThreadingRequestClass.CREATE_MODEL;
  }

  protected async execute(input: any) {
    const { modelId } = input;
    const notify = this.createProgressNotifier(modelId);
    const throwIfAborted = () => {
      if (this.thread.aborting.has(modelId)) {
        throw new LoadAbortedError(modelId);
      }
    };

    const abortController = input.source ? new AbortController() : undefined;
    if (abortController && this.thread.abortControllers) {
      this.thread.abortControllers.set(modelId, abortController);
    }
    this.thread.loading.add(modelId);
    try {
      throwIfAborted();
      let model: VirtualFragmentsModel;
      if (input.source) {
        model = await this.loadFromRemoteSource(
          input,
          input.source as RemoteFragmentSource,
          notify,
          throwIfAborted,
          abortController!.signal,
        );
      } else {
        await this.inflate(input);
        notify("decompressing", 1);
        throwIfAborted();

        // The updater is shared by the whole worker, so the latest loaded model
        // controls the delay for every model assigned to this worker.
        this.thread.controllerManager.updater.setUpdateDelay(
          input.config?.multithreading?.threadUpdaterDelay,
        );

        model = await this.createModel(input, notify, throwIfAborted);
      }
      this.finalize(input, model);

      notify("done", 1);
    } catch (e) {
      // Clean up any partial state the worker allocated for this model.
      this.disposePartial(modelId);
      if (
        this.thread.aborting.has(modelId) ||
        abortController?.signal.aborted
      ) {
        throw new LoadAbortedError(modelId);
      }
      throw e;
    } finally {
      this.thread.abortControllers?.delete(modelId);
      this.thread.aborting.delete(modelId);
      this.thread.loading.delete(modelId);
    }
  }

  private disposePartial(modelId: string) {
    const partial = this.thread.list.get(modelId);
    if (partial) {
      try {
        partial.dispose();
      } catch {
        // swallow — best-effort disposal of partial state
      }
      this.thread.list.delete(modelId);
    }
  }

  private finalize(input: any, model: VirtualFragmentsModel) {
    input.boundingBox = model.getFullBBox();
    input.itemLocalIds = model.getItemLocalIds();
    input.modelData = undefined;
    input.source = undefined;
  }

  private async loadFromRemoteSource(
    input: any,
    source: RemoteFragmentSource,
    notify: (stage: string, progress: number) => void,
    throwIfAborted: () => void,
    signal: AbortSignal,
  ): Promise<VirtualFragmentsModel> {
    const cacheMode = source.cacheMode ?? "default";
    const canUseCache =
      cacheMode !== "bypass" &&
      Boolean(source.cacheName && source.cacheKeyUrl) &&
      typeof caches !== "undefined";

    let openedCache: Cache | null = null;
    if (canUseCache) {
      try {
        openedCache = await settleCacheOperation(
          caches.open(source.cacheName!),
          signal,
        );
      } catch {
        throwIfAborted();
        openedCache = null;
      }
    }

    if (openedCache && source.cacheKeyUrl) {
      let cachedResponse: Response | undefined;
      try {
        cachedResponse = await settleCacheOperation(
          openedCache.match(source.cacheKeyUrl),
          signal,
        );
      } catch {
        throwIfAborted();
        cachedResponse = undefined;
      }

      if (cachedResponse) {
        try {
          input.modelData = await this.decodeResponse(cachedResponse, {
            raw: input.raw,
            expectedByteLength: source.expectedByteLength,
            notify,
            throwIfAborted,
            signal,
            emitDownloadProgress: false,
          });
          notify("downloading", 1);
          notify("decompressing", 1);
          throwIfAborted();

          this.thread.controllerManager.updater.setUpdateDelay(
            input.config?.multithreading?.threadUpdaterDelay,
          );
          const model = await this.createModel(input, notify, throwIfAborted);
          input.cacheStatus = "cache";
          return model;
        } catch (error) {
          this.disposePartial(input.modelId);
          if (
            error instanceof LoadAbortedError ||
            this.thread.aborting.has(input.modelId) ||
            signal.aborted
          ) {
            throw new LoadAbortedError(input.modelId);
          }
          // Corrupted or truncated cached artifact: delete it and fall back to network.
          await openedCache.delete(source.cacheKeyUrl).catch(() => undefined);
          input.modelData = undefined;
        }
      }
    }

    throwIfAborted();
    const fetchInit: RequestInit = { signal };
    if (source.credentials !== undefined) {
      fetchInit.credentials = source.credentials;
    }
    const response = await fetch(source.url, fetchInit);
    throwIfAborted();
    if (!response.ok) {
      throw new Error(
        `Unable to download Fragments artifact: ${response.status} ${response.statusText}.`,
      );
    }

    const cacheSink: CacheSink | undefined =
      openedCache && source.cacheKeyUrl && cacheMode === "default"
        ? {
            cache: openedCache,
            cacheKeyUrl: source.cacheKeyUrl,
            cacheVersionPrefixUrl: source.cacheVersionPrefixUrl,
          }
        : undefined;

    input.modelData = await this.decodeResponse(response, {
      raw: input.raw,
      expectedByteLength: source.expectedByteLength,
      notify,
      throwIfAborted,
      signal,
      emitDownloadProgress: true,
      cacheSink,
    });
    notify("downloading", 1);
    notify("decompressing", 1);
    throwIfAborted();

    this.thread.controllerManager.updater.setUpdateDelay(
      input.config?.multithreading?.threadUpdaterDelay,
    );
    const model = await this.createModel(input, notify, throwIfAborted);
    input.cacheStatus = "network";
    return model;
  }

  private async decodeResponse(
    response: Response,
    options: {
      raw: boolean | undefined;
      expectedByteLength: number | undefined;
      notify: (stage: string, progress: number) => void;
      throwIfAborted: () => void;
      signal: AbortSignal;
      emitDownloadProgress: boolean;
      cacheSink?: CacheSink;
    },
  ): Promise<Uint8Array> {
    const {
      raw,
      expectedByteLength,
      notify,
      throwIfAborted,
      signal,
      emitDownloadProgress,
      cacheSink,
    } = options;

    if (!response.body) {
      const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
        const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
        response.arrayBuffer().then(
          (buf) => {
            signal.removeEventListener("abort", onAbort);
            resolve(buf);
          },
          (err) => {
            signal.removeEventListener("abort", onAbort);
            reject(err);
          },
        );
      });
      throwIfAborted();
      if (
        expectedByteLength !== undefined &&
        buffer.byteLength !== expectedByteLength
      ) {
        throw new Error(
          `Downloaded Fragments artifact size mismatch: expected ${expectedByteLength} bytes, received ${buffer.byteLength}.`,
        );
      }
      if (emitDownloadProgress) notify("downloading", 1);
      if (cacheSink) {
        const copy = buffer.slice(0);
        void this.persistBufferToCache(cacheSink, copy);
      }
      const bytes = new Uint8Array(buffer);
      const isRaw = raw ?? isRawBuffer(bytes);
      return isRaw ? bytes : this.inflateBytes(bytes);
    }

    const reader = response.body.getReader();
    let activeCacheStream: BoundedCacheStream | null = null;
    let activeDsWriter: WritableStreamDefaultWriter<BufferSource> | null = null;
    const onSignalAbort = () => {
      const abortError = new DOMException("Aborted", "AbortError");
      activeCacheStream?.fail(abortError);
      void reader.cancel(abortError).catch(() => undefined);
      if (activeDsWriter) {
        void activeDsWriter.abort(abortError).catch(() => undefined);
      }
    };
    if (signal.aborted) {
      onSignalAbort();
    } else {
      signal.addEventListener("abort", onSignalAbort, { once: true });
    }

    const initialChunks: Uint8Array[] = [];
    let initialBytes = 0;
    let loaded = 0;
    let lastProgressAt = 0;

    const reportProgress = () => {
      if (
        !emitDownloadProgress ||
        expectedByteLength === undefined ||
        expectedByteLength <= 0
      ) {
        return;
      }
      const now = performance.now();
      if (now - lastProgressAt >= DOWNLOAD_PROGRESS_INTERVAL_MS) {
        lastProgressAt = now;
        notify("downloading", Math.min(1, loaded / expectedByteLength));
      }
    };

    const assertWithinLimit = (chunkBytes: number) => {
      if (
        expectedByteLength !== undefined &&
        loaded + chunkBytes > expectedByteLength
      ) {
        throw new Error(
          `Downloaded Fragments artifact exceeds its immutable size: expected ${expectedByteLength} bytes.`,
        );
      }
    };

    try {
      let streamDone = false;
      try {
        while (initialBytes < 2) {
          throwIfAborted();
          const next = await reader.read();
          throwIfAborted();
          if (next.done) {
            streamDone = true;
            break;
          }
          const chunk = next.value;
          if (!chunk || chunk.byteLength === 0) continue;
          assertWithinLimit(chunk.byteLength);
          initialChunks.push(chunk);
          initialBytes += chunk.byteLength;
          loaded += chunk.byteLength;
          reportProgress();
        }
      } catch (error) {
        await reader.cancel().catch(() => undefined);
        throw error;
      }

      let isRaw: boolean;
      if (raw !== undefined) {
        isRaw = raw;
      } else if (initialBytes < 2) {
        isRaw = true;
      } else if (initialChunks[0].byteLength >= 2) {
        isRaw = isRawBuffer(initialChunks[0]);
      } else {
        const header = new Uint8Array(2);
        header[0] = initialChunks[0][0];
        header[1] = initialChunks[1][0];
        isRaw = isRawBuffer(header);
      }

      throwIfAborted();
      if (
        cacheSink &&
        typeof ReadableStream !== "undefined" &&
        typeof Response !== "undefined"
      ) {
        const cacheStream = new BoundedCacheStream();
        activeCacheStream = cacheStream;
        const handleCacheFailure = (err: unknown) => {
          cacheStream.fail(err);
          if (isQuotaExceededError(err)) {
            void evictCacheEntries(
              cacheSink.cache,
              cacheSink.cacheKeyUrl,
              cacheSink.cacheVersionPrefixUrl,
            );
          }
        };
        try {
          void Promise.resolve(
            cacheSink.cache.put(
              cacheSink.cacheKeyUrl,
              new Response(cacheStream.readable, {
                headers: { "Content-Type": "application/octet-stream" },
              }),
            ),
          )
            .then(() => {
              if (!cacheStream.isClosed) {
                cacheStream.fail();
              }
              if (cacheSink.cacheVersionPrefixUrl) {
                return cleanupSupersededKeys(
                  cacheSink.cache,
                  cacheSink.cacheKeyUrl,
                  cacheSink.cacheVersionPrefixUrl,
                );
              }
              return undefined;
            })
            .catch(handleCacheFailure);
        } catch (err) {
          handleCacheFailure(err);
        }
      }

      const writeCacheChunk = async (chunk: Uint8Array) => {
        if (!activeCacheStream || activeCacheStream.isFailed) return;
        await activeCacheStream.write(chunk, signal);
        throwIfAborted();
      };

      const canStreamDecompress =
        !isRaw &&
        typeof DecompressionStream !== "undefined" &&
        typeof Response !== "undefined";

      if (canStreamDecompress) {
        const ds = new DecompressionStream("deflate");
        const dsWriter = ds.writable.getWriter();
        activeDsWriter = dsWriter;
        let inflateError: unknown = null;
        const inflatedPromise = new Response(ds.readable)
          .arrayBuffer()
          .catch((err) => {
            inflateError = err;
            return null;
          });

        try {
          for (const chunk of initialChunks) {
            throwIfAborted();
            await dsWriter.write(chunk as BufferSource);
            await writeCacheChunk(chunk);
          }
          while (!streamDone) {
            throwIfAborted();
            const next = await reader.read();
            throwIfAborted();
            if (next.done) break;
            const chunk = next.value;
            if (!chunk || chunk.byteLength === 0) continue;
            assertWithinLimit(chunk.byteLength);
            loaded += chunk.byteLength;
            reportProgress();
            await dsWriter.write(chunk as BufferSource);
            await writeCacheChunk(chunk);
          }
          throwIfAborted();
          if (
            expectedByteLength !== undefined &&
            loaded !== expectedByteLength
          ) {
            throw new Error(
              `Downloaded Fragments artifact size mismatch: expected ${expectedByteLength} bytes, received ${loaded}.`,
            );
          }
          await dsWriter.close();
          activeCacheStream?.close();
          const rawBuffer = await inflatedPromise;
          throwIfAborted();
          if (inflateError !== null || !rawBuffer) {
            throw (
              inflateError ??
              new Error("Fragments: failed to decompress remote model stream.")
            );
          }
          return new Uint8Array(rawBuffer);
        } catch (error) {
          await reader.cancel().catch(() => undefined);
          await dsWriter.abort(error).catch(() => undefined);
          activeCacheStream?.fail(error);
          await inflatedPromise;
          throw error;
        } finally {
          activeDsWriter = null;
        }
      }

      // Raw buffer or fallback without DecompressionStream.
      try {
        let assembled: Uint8Array;
        if (expectedByteLength !== undefined) {
          assembled = new Uint8Array(expectedByteLength);
          let offset = 0;
          for (const chunk of initialChunks) {
            throwIfAborted();
            assembled.set(chunk, offset);
            offset += chunk.byteLength;
            await writeCacheChunk(chunk);
          }
          while (!streamDone) {
            throwIfAborted();
            const next = await reader.read();
            throwIfAborted();
            if (next.done) break;
            const chunk = next.value;
            if (!chunk || chunk.byteLength === 0) continue;
            assertWithinLimit(chunk.byteLength);
            assembled.set(chunk, offset);
            offset += chunk.byteLength;
            loaded += chunk.byteLength;
            reportProgress();
            await writeCacheChunk(chunk);
          }
          throwIfAborted();
          if (loaded !== expectedByteLength) {
            throw new Error(
              `Downloaded Fragments artifact size mismatch: expected ${expectedByteLength} bytes, received ${loaded}.`,
            );
          }
        } else {
          const chunks: Uint8Array[] = [...initialChunks];
          for (const chunk of initialChunks) {
            throwIfAborted();
            await writeCacheChunk(chunk);
          }
          while (!streamDone) {
            throwIfAborted();
            const next = await reader.read();
            throwIfAborted();
            if (next.done) break;
            const chunk = next.value;
            if (!chunk || chunk.byteLength === 0) continue;
            chunks.push(chunk);
            loaded += chunk.byteLength;
            reportProgress();
            await writeCacheChunk(chunk);
          }
          throwIfAborted();
          assembled = new Uint8Array(loaded);
          let offset = 0;
          for (const chunk of chunks) {
            assembled.set(chunk, offset);
            offset += chunk.byteLength;
          }
        }
        activeCacheStream?.close();
        return isRaw ? assembled : Pako.inflate(assembled);
      } catch (error) {
        await reader.cancel().catch(() => undefined);
        activeCacheStream?.fail(error);
        throw error;
      }
    } finally {
      signal.removeEventListener("abort", onSignalAbort);
      reader.releaseLock();
    }
  }

  private async persistBufferToCache(
    cacheSink: CacheSink,
    bytes: ArrayBuffer,
  ): Promise<void> {
    const put = () =>
      cacheSink.cache.put(
        cacheSink.cacheKeyUrl,
        new Response(bytes, {
          headers: { "Content-Type": "application/octet-stream" },
        }),
      );
    try {
      await put();
    } catch (err) {
      if (!isQuotaExceededError(err)) return;
      await evictCacheEntries(
        cacheSink.cache,
        cacheSink.cacheKeyUrl,
        cacheSink.cacheVersionPrefixUrl,
      );
      try {
        await put();
      } catch {
        return;
      }
    }
    if (cacheSink.cacheVersionPrefixUrl) {
      await cleanupSupersededKeys(
        cacheSink.cache,
        cacheSink.cacheKeyUrl,
        cacheSink.cacheVersionPrefixUrl,
      );
    }
  }

  private async createModel(
    input: any,
    notify: (stage: string, progress: number) => void,
    throwIfAborted: () => void,
  ) {
    const { modelId, modelData, config } = input;
    const { connection } = this.thread;
    const model = new VirtualFragmentsModel(
      modelId,
      modelData,
      connection,
      config,
    );

    // Register early so the catch block can dispose the partial model.
    this.thread.list.set(modelId, model);

    // Resume the update loop now that there is a model to drive. The loop stops
    // itself when the model list empties, so this re-arms it after idle (#234).
    this.thread.controllerManager.updater.start();

    notify("parsing", 1);
    throwIfAborted();

    await model.setupData((progress: number) => {
      notify("generating", progress);
    }, throwIfAborted);

    return model;
  }

  private async inflateBytes(bytes: Uint8Array): Promise<Uint8Array> {
    // Native DecompressionStream beats pure-JS Pako by 2-4x on large models;
    // keep Pako for small buffers where stream setup overhead dominates.
    if (
      bytes.byteLength >= 262_144 &&
      typeof DecompressionStream !== "undefined" &&
      typeof Response !== "undefined"
    ) {
      try {
        const ds = new DecompressionStream("deflate");
        const writer = ds.writable.getWriter();
        // Feed and read concurrently so large buffers never copy into a Blob
        // and never deadlock on internal stream backpressure.
        const writeDone = writer
          .write(bytes as BufferSource)
          .then(() => writer.close())
          .catch(() => undefined);
        const buffer = await new Response(ds.readable).arrayBuffer();
        await writeDone;
        return new Uint8Array(buffer);
      } catch {
        // Fall back to Pako for non-standard/corrupt inputs so callers get
        // the exact same error or lenient decode behavior as before.
      }
    }
    return Pako.inflate(bytes);
  }

  private async inflate(input: any) {
    if (!input.raw) {
      const data = input.modelData;
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
      input.modelData = await this.inflateBytes(bytes);
    }
  }

  private createProgressNotifier(modelId: string) {
    const { connection } = this.thread;
    let lastStage = "";
    let lastSentAt = -Infinity;
    return (stage: string, progress: number) => {
      const now = performance.now();
      const stageChanged = stage !== lastStage;
      const isTerminal = progress >= 1 || stage === "done";
      if (
        !stageChanged &&
        !isTerminal &&
        now - lastSentAt < LOAD_PROGRESS_MIN_INTERVAL_MS
      ) {
        return;
      }
      lastStage = stage;
      lastSentAt = now;
      // Fire-and-forget (same pattern as CREATE_MATERIAL transfer)
      connection.fetch({
        class: MultiThreadingRequestClass.LOAD_PROGRESS,
        modelId,
        stage,
        progress,
      });
    };
  }
}
