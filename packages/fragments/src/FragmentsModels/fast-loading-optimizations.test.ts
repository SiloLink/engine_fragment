import * as fs from "node:fs";
import * as path from "node:path";
import * as THREE from "three";
import pako from "pako";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EditRequestType,
  EditUtils,
  RepresentationClass,
  ShellType,
} from "../index";
import { BoxManager } from "./src/model/box-manager";
import {
  LoadAbortedError,
  MultiThreadingRequestClass,
} from "./src/model/model-types";
import { ThreadBoxFetcher } from "./src/multithreading/thread-controllers/thread-box-fetcher";
import { ThreadModelAborter } from "./src/multithreading/thread-controllers/thread-model-aborter";
import { ThreadModelCreator } from "./src/multithreading/thread-controllers/thread-model-creator";
import { ThreadsData } from "./src/multithreading/threads-data";
import { VirtualFragmentsModel } from "./src/virtual-model/virtual-fragments-model";
import {
  ShellTopology,
  ShellVertexIndexer,
} from "./src/virtual-model/virtual-meshes/shell/shell-topology";
import { normalizationValue } from "./src/virtual-model/virtual-meshes/types";

const disposals: (() => void)[] = [];

afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function createSampleRawModel() {
  const base = EditUtils.getModelFromBuffer(
    EditUtils.newModel({ raw: true }),
    true,
  );
  return EditUtils.edit(
    base,
    [
      {
        type: EditRequestType.CREATE_ITEM,
        localId: 101,
        data: {
          guid: "guid-101",
          category: "IFCWALL",
          data: { Name: "Wall A" },
        },
      },
      {
        type: EditRequestType.CREATE_ITEM,
        localId: 202,
        data: {
          guid: "guid-202",
          category: "IFCSLAB",
          data: { Name: "Slab B" },
        },
      },
    ],
    { raw: true },
  ).model;
}

function createFakeThread() {
  return {
    actions: {} as Record<number, (input: any) => Promise<void>>,
    loading: new Set<string>(),
    aborting: new Set<string>(),
    abortControllers: new Map<string, AbortController>(),
    list: new Map<string, VirtualFragmentsModel>(),
    connection: { fetch: vi.fn(), fetchMeshCompute: vi.fn() },
    controllerManager: {
      updater: { start: vi.fn(), setUpdateDelay: vi.fn() },
    },
    getModel(id: string) {
      const m = this.list.get(id);
      if (!m) throw new Error(`Missing model ${id}`);
      return m;
    },
  };
}

function createChunkedStream(bytes: Uint8Array, chunkSize = 17) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (let off = 0; off < bytes.byteLength; off += chunkSize) {
        controller.enqueue(bytes.subarray(off, off + chunkSize));
      }
      controller.close();
    },
  });
}

describe("Fast loading optimizations", () => {
  it("returns localIds and parallel guids in one call and reports hasGrids", async () => {
    const raw = createSampleRawModel();
    const model = new VirtualFragmentsModel("m1", raw, undefined as any);
    disposals.push(() => model.dispose());
    await model.setupData();

    const { localIds, guids } = model.getLocalIdsAndGuids();
    expect(localIds).toBeInstanceOf(Uint32Array);
    expect(Array.from(localIds)).toEqual(model.getLocalIds());
    expect(guids).toEqual(model.getGuidsByLocalIds(Array.from(localIds)));
    expect(guids).toContain("guid-101");
    expect(guids).toContain("guid-202");
    expect(model.hasGrids()).toBe(false);
  });

  it("returns false from setGeometryCacheBudget when no tiles are evicted", async () => {
    const raw = createSampleRawModel();
    const model = new VirtualFragmentsModel("m2", raw, undefined as any);
    disposals.push(() => model.dispose());
    await model.setupData();

    expect(await model.setGeometryCacheBudget(10_000_000)).toBe(false);
    expect(await model.setGeometryCacheBudget(0)).toBe(false);
  });

  it("fetches flat world-transformed boxes via FETCH_BOXES and supports omitEmpty", async () => {
    const thread = createFakeThread();
    new ThreadBoxFetcher(thread as any);
    const fakeModel = {
      boxes: {
        boxesArray: new Float64Array([1, 2, 3, 4, 5, 6]),
        sampleOf: (itemId: number) => (itemId === 0 ? new Int32Array([0]) : null),
      },
      properties: {
        getGeometryIdsForLocalId: (localId: number) =>
          localId === 10 ? [0] : undefined,
      },
      getGeometriesLength: () => 2,
    };
    thread.list.set("box-model", fakeModel as any);

    const boxManager = new BoxManager();
    const modelObj = new THREE.Object3D();
    modelObj.position.set(10, 20, 30);
    modelObj.updateMatrixWorld(true);
    const fragmentsModelStub = {
      modelId: "box-model",
      object: modelObj,
      threads: {
        fetch: async (req: any) => {
          await thread.actions[req.class](req);
          return req;
        },
      },
    } as any;

    const omitted = await boxManager.getBoxesFlat(
      fragmentsModelStub,
      [10, 99],
      true,
    );
    expect(Array.from(omitted)).toEqual([11, 22, 33, 14, 25, 36]);

    const withEmpty = await boxManager.getBoxesFlat(
      fragmentsModelStub,
      [10, 99],
      false,
    );
    expect(withEmpty.length).toBe(12);
    expect(Array.from(withEmpty.slice(0, 6))).toEqual([11, 22, 33, 14, 25, 36]);
    expect(withEmpty[6]).toBe(Infinity);
    expect(withEmpty[9]).toBe(-Infinity);
  });

  it("balances models across worker threads by byte weight", () => {
    const data = new ThreadsData("/worker.mjs");
    const t1 = { terminate: vi.fn() } as any;
    const t2 = { terminate: vi.fn() } as any;
    const p1 = { id: "p1" } as any;
    const p2 = { id: "p2" } as any;

    data.setPort(t1, p1);
    data.setPort(t2, p2);
    data.setThreadGroup(t1, undefined);
    data.setThreadGroup(t2, undefined);
    data.setAmount(t1, 1);
    data.setAmount(t2, 1);
    data.set("huge", t1);
    data.set("small-1", t2);
    data.recordModelWeight(t1, "huge", {
      source: { expectedByteLength: 140_000_000 },
    });
    data.recordModelWeight(t2, "small-1", {
      source: { expectedByteLength: 20_000_000 },
    });

    // Should land on t2 (20 MB) instead of t1 (140 MB)
    const assignedPort = data.balanceThreadLoad(
      { modelId: "small-2", source: { expectedByteLength: 30_000_000 } },
      undefined,
    );
    expect(assignedPort).toBe(p2);

    // After removing huge from t1 (0 MB vs 50 MB), next model goes to t1
    data.deleteModel("huge");
    const nextPort = data.balanceThreadLoad(
      { modelId: "med", modelData: new Uint8Array(50_000) },
      undefined,
    );
    expect(nextPort).toBe(p1);
  });

  it("streams remote deflated model in worker, persists to cache, and recovers from corrupt cache", async () => {
    const raw = createSampleRawModel();
    const compressed = pako.deflate(raw);

    const store = new Map<string, Uint8Array>();
    const fakeCache = {
      async match(key: string) {
        const hit = store.get(key);
        if (!hit) return undefined;
        return new Response(createChunkedStream(hit, 11));
      },
      async put(key: string, response: Response) {
        const buf = await response.arrayBuffer();
        store.set(key, new Uint8Array(buf));
      },
      async delete(key: string | Request) {
        const k = typeof key === "string" ? key : key.url;
        return store.delete(k);
      },
      async keys() {
        return Array.from(store.keys()).map((url) => ({ url }) as Request);
      },
    };
    vi.stubGlobal("caches", {
      open: vi.fn(async () => fakeCache),
    });

    // Pre-seed a superseded revision and a corrupted current entry to test recovery!
    const cacheKey = "https://app.local/__silolink_cache__/v3/fragments/u:v1:rev2";
    const oldKey = "https://app.local/__silolink_cache__/v3/fragments/u:v1:rev1";
    const prefix = "https://app.local/__silolink_cache__/v3/fragments/u:v1:";
    store.set(oldKey, new Uint8Array([1, 2, 3]));
    store.set(cacheKey, new Uint8Array([0x78, 0x9c, 0xff, 0xff])); // corrupt deflate

    const fetchMock = vi.fn(async () => {
      return new Response(createChunkedStream(compressed, 13), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const thread = createFakeThread();
    new ThreadModelCreator(thread as any);

    const input: any = {
      modelId: "remote-1",
      source: {
        url: "https://storage.local/model.frag",
        expectedByteLength: compressed.byteLength,
        cacheName: "silolink-test-cache",
        cacheKeyUrl: cacheKey,
        cacheVersionPrefixUrl: prefix,
        cacheMode: "default",
      },
    };

    await thread.actions[MultiThreadingRequestClass.CREATE_MODEL](input);
    const model = thread.list.get("remote-1")!;
    disposals.push(() => model.dispose());

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(input.cacheStatus).toBe("network");
    expect(model.getLocalIds()).toContain(101);
    expect(model.getLocalIds()).toContain(202);

    // Wait a tick for background cache write + superseded key cleanup
    await new Promise((r) => setTimeout(r, 25));
    expect(store.get(cacheKey)?.byteLength).toBe(compressed.byteLength);
    expect(store.has(oldKey)).toBe(false);

    // Second load should hit CacheStorage without calling fetch again!
    const input2: any = {
      modelId: "remote-2",
      source: {
        url: "https://storage.local/model.frag",
        expectedByteLength: compressed.byteLength,
        cacheName: "silolink-test-cache",
        cacheKeyUrl: cacheKey,
        cacheVersionPrefixUrl: prefix,
        cacheMode: "default",
      },
    };
    await thread.actions[MultiThreadingRequestClass.CREATE_MODEL](input2);
    const model2 = thread.list.get("remote-2")!;
    disposals.push(() => model2.dispose());

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(input2.cacheStatus).toBe("cache");
    expect(model2.getLocalIds()).toContain(101);
  });

  it("aborts in-flight remote fetch via ABORT_MODEL with LoadAbortedError", async () => {
    const thread = createFakeThread();
    new ThreadModelCreator(thread as any);
    new ThreadModelAborter(thread as any);

    let capturedSignal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => {
        capturedSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }),
    );

    const loadPromise = thread.actions[MultiThreadingRequestClass.CREATE_MODEL]({
      modelId: "abort-me",
      source: {
        url: "https://storage.local/slow.frag",
        cacheMode: "bypass",
      },
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(capturedSignal?.aborted).toBe(false);
    await thread.actions[MultiThreadingRequestClass.ABORT_MODEL]({
      modelId: "abort-me",
    });
    expect(capturedSignal?.aborted).toBe(true);

    await expect(loadPromise).rejects.toBeInstanceOf(LoadAbortedError);
    expect(thread.loading.size).toBe(0);
    expect(thread.abortControllers.size).toBe(0);
  });

  it("completes network load and triggers eviction when Cache.put rejects without consuming body under backpressure", async () => {
    const smallFragPath = path.resolve(
      __dirname,
      "../../../../resources/frags/small_test.frag",
    );
    const smallFragBytes = new Uint8Array(fs.readFileSync(smallFragPath));
    // small_test.frag (~70 KB) exceeds the 64 KiB cache stream high-water mark,
    // so an unconsumed Cache.put body deterministically engages backpressure.
    expect(smallFragBytes.byteLength).toBeGreaterThan(64 * 1024);

    const chunkSize = 16 * 1024;
    const chunks: Uint8Array[] = [];
    for (let off = 0; off < smallFragBytes.byteLength; off += chunkSize) {
      chunks.push(smallFragBytes.subarray(off, off + chunkSize));
    }
    expect(chunks.length).toBeGreaterThanOrEqual(5);

    let pulledChunks = 0;
    let resolveBackpressureReached!: () => void;
    const backpressureReached = new Promise<void>((resolve) => {
      resolveBackpressureReached = resolve;
    });

    const networkBody = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (pulledChunks >= chunks.length) {
            controller.close();
            return;
          }
          controller.enqueue(chunks[pulledChunks]);
          pulledChunks += 1;
          // 4 * 16 KiB === 64 KiB hits CACHE_STREAM_HIGH_WATER_MARK_BYTES.
          if (pulledChunks === 4) {
            resolveBackpressureReached();
          }
        },
      },
      { highWaterMark: 0 },
    );

    const deletedKeys: string[] = [];
    const oldKey = "https://app.local/__silolink_cache__/v3/fragments/m:v1:old";
    const cacheKey =
      "https://app.local/__silolink_cache__/v3/fragments/m:v1:cur";
    let resolvePutCalled!: () => void;
    const putCalled = new Promise<void>((resolve) => {
      resolvePutCalled = resolve;
    });
    let rejectPut!: (err: Error) => void;
    let capturedCacheResponse: Response | null = null;

    const fakeCache = {
      match: vi.fn(async () => undefined),
      put: vi.fn((_key: string, response: Response) => {
        capturedCacheResponse = response;
        resolvePutCalled();
        // Deliberately do NOT consume response.body before rejecting.
        return new Promise<void>((_resolve, reject) => {
          rejectPut = reject;
        });
      }),
      keys: vi.fn(async () => [{ url: oldKey } as Request]),
      delete: vi.fn(async (req: string | Request) => {
        deletedKeys.push(typeof req === "string" ? req : req.url);
        return true;
      }),
    };
    vi.stubGlobal("caches", { open: vi.fn(async () => fakeCache) });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(networkBody, { status: 200 })),
    );

    const thread = createFakeThread();
    new ThreadModelCreator(thread as any);

    const input: any = {
      modelId: "cache-quota-recover",
      source: {
        url: "https://storage.local/small_test.frag",
        expectedByteLength: smallFragBytes.byteLength,
        cacheName: "silolink-test-cache",
        cacheKeyUrl: cacheKey,
        cacheVersionPrefixUrl:
          "https://app.local/__silolink_cache__/v3/fragments/m:v1:",
        cacheMode: "default",
      },
    };

    let loadSettled = false;
    const loadPromise = thread.actions[
      MultiThreadingRequestClass.CREATE_MODEL
    ](input).finally(() => {
      loadSettled = true;
    });

    await Promise.all([putCalled, backpressureReached]);
    // Give the stream loop a chance to advance if backpressure were NOT active.
    await new Promise((r) => setTimeout(r, 20));
    expect(pulledChunks).toBe(4);
    expect(loadSettled).toBe(false);
    expect(capturedCacheResponse?.bodyUsed).toBe(false);

    // Reject Cache.put with QuotaExceededError without cancelling response.body.
    const quotaError = Object.assign(new Error("Storage quota exceeded"), {
      name: "QuotaExceededError",
    });
    rejectPut(quotaError);

    await loadPromise;
    const model = thread.list.get("cache-quota-recover")!;
    disposals.push(() => model.dispose());

    expect(pulledChunks).toBe(chunks.length);
    expect(input.cacheStatus).toBe("network");
    expect(model.getLocalIds().length).toBeGreaterThan(0);
    expect(thread.loading.size).toBe(0);
    expect(thread.abortControllers.size).toBe(0);

    // Best-effort quota eviction should have cleaned the superseded entry.
    await new Promise((r) => setTimeout(r, 15));
    expect(deletedKeys).toContain(oldKey);
  });

  it("aborts promptly with LoadAbortedError and cleans state when ABORT_MODEL arrives while cache write is blocked", async () => {
    const smallFragPath = path.resolve(
      __dirname,
      "../../../../resources/frags/small_test.frag",
    );
    const smallFragBytes = new Uint8Array(fs.readFileSync(smallFragPath));

    const chunkSize = 16 * 1024;
    const chunks: Uint8Array[] = [];
    for (let off = 0; off < smallFragBytes.byteLength; off += chunkSize) {
      chunks.push(smallFragBytes.subarray(off, off + chunkSize));
    }

    let pulledChunks = 0;
    let resolveBackpressureReached!: () => void;
    const backpressureReached = new Promise<void>((resolve) => {
      resolveBackpressureReached = resolve;
    });

    const networkBody = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (pulledChunks >= chunks.length) {
            controller.close();
            return;
          }
          controller.enqueue(chunks[pulledChunks]);
          pulledChunks += 1;
          if (pulledChunks === 4) {
            resolveBackpressureReached();
          }
        },
      },
      { highWaterMark: 0 },
    );

    let resolvePutCalled!: () => void;
    const putCalled = new Promise<void>((resolve) => {
      resolvePutCalled = resolve;
    });
    let capturedCacheResponse: Response | null = null;

    const fakeCache = {
      match: vi.fn(async () => undefined),
      put: vi.fn((_key: string, response: Response) => {
        capturedCacheResponse = response;
        resolvePutCalled();
        // Simulates a stalled Cache.put that neither consumes body nor settles.
        return new Promise<void>(() => {});
      }),
      keys: vi.fn(async () => []),
      delete: vi.fn(async () => true),
    };
    vi.stubGlobal("caches", { open: vi.fn(async () => fakeCache) });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(networkBody, { status: 200 })),
    );

    const thread = createFakeThread();
    new ThreadModelCreator(thread as any);
    new ThreadModelAborter(thread as any);

    let loadSettled = false;
    const loadPromise = thread.actions[MultiThreadingRequestClass.CREATE_MODEL](
      {
        modelId: "abort-while-cache-blocked",
        source: {
          url: "https://storage.local/small_test.frag",
          expectedByteLength: smallFragBytes.byteLength,
          cacheName: "silolink-test-cache",
          cacheKeyUrl:
            "https://app.local/__silolink_cache__/v3/fragments/m:v1:hang",
          cacheMode: "default",
        },
      },
    ).finally(() => {
      loadSettled = true;
    });

    await Promise.all([putCalled, backpressureReached]);
    await new Promise((r) => setTimeout(r, 20));
    expect(pulledChunks).toBe(4);
    expect(loadSettled).toBe(false);
    expect(thread.loading.has("abort-while-cache-blocked")).toBe(true);

    const abortStartedAt = performance.now();
    await thread.actions[MultiThreadingRequestClass.ABORT_MODEL]({
      modelId: "abort-while-cache-blocked",
    });

    await expect(loadPromise).rejects.toBeInstanceOf(LoadAbortedError);
    expect(performance.now() - abortStartedAt).toBeLessThan(1_000);
    expect(thread.loading.size).toBe(0);
    expect(thread.aborting.size).toBe(0);
    expect(thread.abortControllers.size).toBe(0);
    expect(thread.list.has("abort-while-cache-blocked")).toBe(false);

    // The unconsumed cache stream should also be errored rather than left open.
    await expect(capturedCacheResponse!.arrayBuffer()).rejects.toThrow();
  });

  it("sorts samples in descending dimension order while preserving sample index order on ties", async () => {
    const smallFragPath = path.resolve(
      __dirname,
      "../../../../resources/frags/small_test.frag",
    );
    const raw = pako.inflate(new Uint8Array(fs.readFileSync(smallFragPath)));
    const model = new VirtualFragmentsModel("sort-check", raw, undefined as any);
    disposals.push(() => model.dispose());
    await model.setupData();

    const sorted: Int32Array = (model.tiles as any)._samplesDimensions;
    const dims: Float32Array = model.boxes.dimensionsArray;

    expect(sorted.length).toBeGreaterThan(10);
    let sawTie = false;
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1];
      const curr = sorted[i];
      expect(dims[prev]).toBeGreaterThanOrEqual(dims[curr]);
      if (dims[prev] === dims[curr]) {
        sawTie = true;
        expect(prev).toBeLessThan(curr);
      }
    }
    expect(sawTie).toBe(true);
  });

  it("deduplicates hashed vertices cleanly after reset and bucket growth over prior direct slots", () => {
    const indexer = new ShellVertexIndexer();

    // Case 1: exact repro — 513 direct vertices, reset, 512 direct vertices,
    // then two identical hashed vertices must collapse to index 512.
    for (let i = 0; i < 513; i++) {
      expect(indexer.addDirect(i, 0, 0, normalizationValue, i, 0)).toBe(i);
    }
    indexer.reset();
    for (let i = 0; i < 512; i++) {
      expect(indexer.addDirect(i, 0, 0, normalizationValue, i, 0)).toBe(i);
    }
    const first = indexer.add(900, 0, 0, normalizationValue, 0, 0);
    const second = indexer.add(900, 0, 0, normalizationValue, 1, 0);
    expect(first).toBe(512);
    expect(second).toBe(512);
    expect(indexer.size).toBe(513);

    // Case 2: force growBuckets() directly onto an index whose _bucketOf held a
    // negative direct-indexed sentinel from the previous shell.
    indexer.reset();
    for (let i = 0; i < 1100; i++) {
      indexer.addDirect(i, 0, 0, normalizationValue, i, 0);
    }
    indexer.reset();
    for (let i = 0; i < 512; i++) {
      indexer.addDirect(i, 0, 0, normalizationValue, i, 0);
    }
    for (let i = 0; i < 513; i++) {
      const idx = indexer.add(2000 + i, 0, 0, normalizationValue, i, i);
      expect(idx).toBe(512 + i);
    }
    // The 513th hashed vertex sits at index 1024 (which triggered growBuckets()
    // and previously held a negative addDirect sentinel) and must deduplicate.
    expect(indexer.add(2512, 0, 0, normalizationValue, 999, 512)).toBe(1024);
    expect(indexer.size).toBe(1025);

    // Rollback across the newly grown hashed entry and verify clean re-add.
    indexer.rollback(1024);
    expect(indexer.size).toBe(1024);
    expect(indexer.add(2512, 0, 0, normalizationValue, 999, 512)).toBe(1024);
  });

  it("matches exact brute-force smooth normals when high-degree faces straddle the 22.5 deg crease in one bin", () => {
    const FACE_THRESHOLD = Math.cos(Math.PI / 8);

    // Build a triangle through point 0 = (0,0,0) whose exact unit normal is
    // n(deg) = (sin(deg), 0, cos(deg)).
    // Edge a = (0, 1, 0), edge b = (cos(deg), 0, -sin(deg)) => a x b = (-sin, 0, -cos)
    // So use edge a = (0, -1, 0) => a x b = (sin(deg), 0, cos(deg)).
    const addTiltedTriangle = (
      points: number[][],
      profiles: Map<number, number[]>,
      faceIds: number[],
      deg: number,
    ) => {
      const rad = (deg * Math.PI) / 180;
      const p1 = points.length;
      const p2 = p1 + 1;
      points.push([0, -1, 0]);
      points.push([Math.cos(rad), 0, -Math.sin(rad)]);
      const id = profiles.size;
      profiles.set(id, [0, p1, p2]);
      faceIds.push(0);
    };

    // Confirm 22.499 deg and 22.501 deg indeed land in the same 1/1024 bin.
    const binKey = (deg: number) => {
      const rad = (deg * Math.PI) / 180;
      const nx = Math.fround(Math.sin(rad));
      const nz = Math.fround(Math.cos(rad));
      return `${Math.round(nx * 1024)}:${Math.round(nz * 1024)}`;
    };
    expect(binKey(22.499)).toBe(binKey(22.501));

    for (const pair of [
      [22.499, 22.501],
      [22.501, 22.499],
    ]) {
      const points: number[][] = [[0, 0, 0]];
      const profiles = new Map<number, number[]>();
      const faceIds: number[] = [];

      // Profile 0: query face with normal (0, 0, 1).
      addTiltedTriangle(points, profiles, faceIds, 0);
      // 16 more faces well outside crease (60 deg) so point 0 has degree > 16.
      for (let i = 0; i < 16; i++) {
        addTiltedTriangle(points, profiles, faceIds, 60);
      }
      // Two faces sharing the exact same 1/1024 bin on opposite sides of 22.5 deg.
      addTiltedTriangle(points, profiles, faceIds, pair[0]);
      addTiltedTriangle(points, profiles, faceIds, pair[1]);

      // Also attach a hole contour touching point 0 on a separate 0-deg outer profile
      // so both indexOuterRangeInto and indexContour exercise accumulateHighDegreeNormal.
      const holeOuterP0 = points.length;
      points.push([10, 0, 0], [10, -1, 0], [11, 0, 0]);
      const holeProfileId = profiles.size;
      profiles.set(holeProfileId, [holeOuterP0, holeOuterP0 + 1, holeOuterP0 + 2]);
      faceIds.push(1);
      const holeAux1 = points.length;
      points.push([0.1, 0, 0], [0, 0.1, 0]);
      const holes = new Map<number, number[][]>([
        [holeProfileId, [[0, holeAux1, holeAux1 + 1]]],
      ]);

      const empty = EditUtils.newModel({ raw: true });
      const core = EditUtils.getModelFromBuffer(empty, true);
      const { model: bytes } = EditUtils.edit(
        core,
        [
          {
            type: EditRequestType.CREATE_REPRESENTATION,
            localId: 1,
            data: {
              bbox: [-2, -2, -2, 12, 2, 2],
              representationClass: RepresentationClass.SHELL,
              geometry: {
                points,
                profiles,
                holes,
                bigProfiles: new Map(),
                bigHoles: new Map(),
                type: ShellType.NONE,
                profilesFaceIds: faceIds,
              },
            },
          },
        ],
        { raw: true },
      );

      const schemaShell = EditUtils.getModelFromBuffer(bytes, true)
        .meshes()!
        .shells(0)!;
      const topology = new ShellTopology();
      const indexer = new ShellVertexIndexer();
      topology.setup(schemaShell);
      const profile0 = topology.get(0, indexer, true);
      const v0 = profile0.outer.vertexIds![0];
      const holeProfile = topology.get(holeProfileId, indexer, true);
      const vHole0 = holeProfile.holes[0].vertexIds![0];

      // Brute-force reference over exact Float32 triangle normals:
      // profile 0 (0 deg), holeProfile (0 deg via hole), and the 22.499 deg face exceed cos(pi/8).
      const allDegs = [0, ...Array(16).fill(60), pair[0], pair[1], 0];
      let rx = 0;
      let ry = 0;
      let rz = 0;
      for (const deg of allDegs) {
        const rad = (deg * Math.PI) / 180;
        const p1x = Math.fround(0);
        const p1y = Math.fround(-1);
        const p1z = Math.fround(0);
        const p2x = Math.fround(Math.cos(rad));
        const p2y = Math.fround(0);
        const p2z = Math.fround(-Math.sin(rad));
        const cx = p1y * p2z - p1z * p2y;
        const cy = p1z * p2x - p1x * p2z;
        const cz = p1x * p2y - p1y * p2x;
        const inv = 1 / (Math.sqrt(cx * cx + cy * cy + cz * cz) || 1);
        const fnx = Math.fround(cx * inv);
        const fny = Math.fround(cy * inv);
        const fnz = Math.fround(cz * inv);
        if (fnz > FACE_THRESHOLD) {
          rx += fnx;
          ry += fny;
          rz += fnz;
        }
      }
      const rInv = 1 / (Math.sqrt(rx * rx + ry * ry + rz * rz) || 1);
      const expectedQx = (rx * rInv * normalizationValue) | 0;
      const expectedQy = (ry * rInv * normalizationValue) | 0;
      const expectedQz = (rz * rInv * normalizationValue) | 0;

      // Verify exact match on both outer contour and hole contour!
      for (const v of [v0, vHole0]) {
        expect(indexer.normalX[v]).toBe(expectedQx);
        expect(indexer.normalY[v]).toBe(expectedQy);
        expect(indexer.normalZ[v]).toBe(expectedQz);
      }
      expect(expectedQx).toBeGreaterThan(0); // proves 22.499 deg WAS included
      // If 22.501 deg had ALSO been included, normalX would be ~7500+ instead of ~4300.
      expect(indexer.normalX[v0]).toBeLessThan(6000);
    }
  });
});
