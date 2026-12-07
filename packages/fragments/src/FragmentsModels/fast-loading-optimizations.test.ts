import * as THREE from "three";
import pako from "pako";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditRequestType, EditUtils } from "../index";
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
});
