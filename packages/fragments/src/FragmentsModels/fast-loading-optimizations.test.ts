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

      const empty = EditUtils.newModel({ raw: true });
      const core = EditUtils.getModelFromBuffer(empty, true);
      const { model: bytes } = EditUtils.edit(
        core,
        [
          {
            type: EditRequestType.CREATE_REPRESENTATION,
            localId: 1,
            data: {
              bbox: [-2, -2, -2, 2, 2, 2],
              representationClass: RepresentationClass.SHELL,
              geometry: {
                points,
                profiles,
                holes: new Map(),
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

      // Brute-force reference over exact Float32 triangle normals:
      // only profile 0 (0 deg) and the 22.499 deg face exceed cos(pi/8).
      const allDegs = [0, ...Array(16).fill(60), pair[0], pair[1]];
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

      // Verify exact match AND verify the naive whole-bin bug would have differed!
      expect(indexer.normalX[v0]).toBe(expectedQx);
      expect(indexer.normalY[v0]).toBe(expectedQy);
      expect(indexer.normalZ[v0]).toBe(expectedQz);
      expect(expectedQx).toBeGreaterThan(0); // proves 22.499 deg WAS included
      // If 22.501 deg had ALSO been included, normalX would be ~8100 instead of ~6300.
      expect(indexer.normalX[v0]).toBeLessThan(7000);
    }
  });
});
