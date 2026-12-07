import { RenderView, TileRenderData } from "../../multithreading/protocol";
import * as THREE from "three";
import {
  TileData,
  LodClass,
  normalizationValue,
  VirtualMeshManager,
  VirtualShellManager,
  VirtualCircleExtrusionManager,
} from "../virtual-meshes";
import {
  ObjectClass,
  CurrentLod,
  DataBuffer,
  limitOf2Bytes,
  TileRequestClass,
  SnappingClass,
  LodMode,
  VirtualMultithreadingConfig,
} from "../../model/model-types";
import { VirtualBoxController } from "../../bounding-boxes";
import {
  CRC,
  CameraUtils,
  MultiBufferData,
  TransformHelper,
  MiscHelper,
} from "../../utils";

import { Connection } from "../../multithreading/connection";
import {
  RepresentationClass,
  Model,
  Meshes,
  Sample,
  Representation,
} from "../../../../Schema";
import { ItemConfigController } from "./item-config-controller";
import { MeshConnection } from "../../multithreading/mesh-connection";
import { RaycastController } from "./raycast-controller";
import { VirtualMemoryController } from "./virtual-memory-controller";
import { VirtualMaterialController } from "./virtual-material-controller";
import { encodeFaceColors } from "../../utils/face-color-encoder";
import { TileCache } from "./tile-cache";

type VirtualMeshes = Map<RepresentationClass, VirtualMeshManager>;

export type VirtualTileData = {
  modelId: string;
  connection: Connection;
  multithreading?: VirtualMultithreadingConfig;
  model: Model;
  boxes: VirtualBoxController;
  items: ItemConfigController;
  materials: number[];
  materialController: VirtualMaterialController;
};

enum TileDimension {
  SMALL = 0,
  MEDIUM = 1,
  LARGE = 2,
}

export class VirtualTilesController {
  meshes: Meshes;
  tilesUpdated = false;

  private static _graphicMemoryConsumed = 0;

  private readonly _sampleAmount: number;
  private readonly _tileDimension: number;
  private readonly _tileBySample: Array<number | number[]>;
  private readonly _lodBySample: number[];
  private readonly _virtualMeshes: VirtualMeshes = new Map();
  private readonly _meshConnection: MeshConnection;
  private readonly _samples: ItemConfigController;
  private readonly _tileIdGenerator = new CRC();
  private readonly _tiles = new Map<number, TileData>();
  private readonly _tilesChanged = new Set<number>();
  private readonly _tileIds = new Map<TileData, number>();
  private readonly _cache = new TileCache<TileData>((tile) => {
    const tileId = this._tileIds.get(tile)!;
    this._tilesChanged.delete(tileId);
    this.deleteGeometry(tileId);
    this.releaseTileMemory(tile);
  });
  private readonly _sizeByTile = new Map<number, number>();
  private readonly _samplesDimensions: DataBuffer;
  private readonly _sampleLodClass: DataBuffer;
  private readonly _sampleLodState: DataBuffer;
  private readonly _sampleLodSize: DataBuffer;
  private readonly _boxes: VirtualBoxController;
  private readonly _items: ItemConfigController;
  private readonly _materials: number[];
  private readonly _materialController: VirtualMaterialController;
  private readonly _modelId: string;
  private readonly _rendersTiles: boolean;
  private _shells!: VirtualShellManager;

  private readonly _lastView = {
    rotation: new THREE.Vector3(),
    location: new THREE.Vector3(),
  };
  private readonly _params = {
    updateTime: 16,
    updateSamples: 64,
    updateviewOrientation: (8 * Math.PI) / 180,
    updateViewPosition: 256,
    smallTileSize: 0.32,
    mediumTileSize: 4,
    smallObjectSize: 2,
    smallScreenSize: 2,
    mediumScreenSize: 4,
    largeScreenSize: 16,
    tempTileDataSize: 6,
    tileIdIncrement: 1,
    tileSizeMultiplier: 10,
    wireTileSizeMultiplier: 2,
    minTileDimension: 32,
    tileDimensionFactor: 8,
  };

  private readonly _temp = {
    sample: new Sample(),
    representation: new Representation(),
    vector: new THREE.Vector3(),
    matrix: new THREE.Matrix4(),
    transform: new THREE.Matrix4(),
    boundingBox: new THREE.Box3(),
    sampleGeometry: {} as any,
    box: new THREE.Box3(),
    raycastPoints: [] as any[],
    tileData: {
      positionCount: this._params.tempTileDataSize,
      objectClass: ObjectClass.LINE,
      positionBuffer: new Float32Array(this._params.tempTileDataSize),
    } as TileData,
    tileCenter: new THREE.Vector3(),
    tile: {
      objectClass: ObjectClass.LINE,
      positionCount: 6,
    } as TileData,
    viewDimension: 0,
    pastFieldOfview: 0 as number | void,
  };

  private _currentSample = 0;
  /**
   * Whether the sweep may rewind to the largest samples on the next big
   * view change. Cleared by a rewind, set again when the cursor wraps, so
   * the sweep rewinds at most once per full lap (see {@link rewindSweep}).
   */
  private _rewindArmed = true;
  private _virtualPlanes: THREE.Plane[] = [];
  private _changedSamples = 0;
  private _virtualView!: RenderView;

  /**
   * Per-sample frustum verdict from the spatial hierarchy, refreshed on
   * every real view change: 1 = the sample's box is provably outside
   * the frustum/clipping planes (skip all per-sample plane math in
   * {@link fetchLodLevel}), 0 = candidate (run the exact per-sample
   * test as before, so the final classification is unchanged). All
   * zeroes when no view or lookup exists — the pass then behaves
   * exactly like the flat version.
   */
  private _outsideMask: Uint8Array;

  private _lodMode = LodMode.DEFAULT;
  private readonly _geometryPinnedItems = new Set<number>();
  private _updateFailed = false;

  constructor(data: VirtualTileData) {
    this._modelId = data.modelId;
    this._boxes = data.boxes;
    this._items = data.items;
    this._materials = data.materials;
    this._materialController = data.materialController;
    this._rendersTiles = data.connection !== undefined;
    this._meshConnection = new MeshConnection(
      data.modelId,
      data.connection,
      data.multithreading,
    );
    this.meshes = data.model.meshes() as Meshes;
    this._sampleAmount = this.meshes.samplesLength();
    this._samples = new ItemConfigController(this._sampleAmount);
    this._samplesDimensions = new Int32Array(this._sampleAmount);
    this._sampleLodClass = new Uint8Array(this._sampleAmount);
    this._sampleLodState = new Uint8Array(this._sampleAmount);
    this._sampleLodSize = new Float32Array(this._sampleAmount);
    this._outsideMask = new Uint8Array(this._sampleAmount);
    this._tileDimension = this.computeTileSize();
    this._tileBySample = new Array(this._sampleAmount);
    this._lodBySample = new Array(this._sampleAmount);
    this.init();
  }

  /**
   * Full potential geometry-buffer footprint, including unrealized and evicted
   * tiles. Generated counts stay stable as the view changes, so allocation
   * between models does not oscillate with camera movement.
   */
  get geometryCacheSize() {
    let bytes = 0;
    for (const tile of this._tiles.values()) bytes += this.tileCacheBytes(tile);
    return bytes;
  }

  /** Bounds only inactive geometry. Visible tiles are never cache victims. */
  setCacheBudget(bytes: number): boolean {
    return this._cache.setBudget(bytes);
  }

  flushTileRequests() {
    return this._meshConnection.flush();
  }

  restart() {
    this.resetUpdateProcess();
    this._meshConnection.clean();
  }

  fetchSample(id: number, lod: CurrentLod) {
    this.fetchSampleAndRepresentation(id);
    const mesh = this.fetchCurrentMesh();
    const sample = this.sampleTemplate(id);
    sample.geometries = this.sampleGeoms(sample, lod, mesh);
    return sample;
  }

  fetchGeometry(id: number) {
    this.meshes.representations(id, this._temp.representation);
    const mesh = this.fetchCurrentMesh();
    return mesh.fetchMeshes(id, true);
  }

  dispose() {
    this._cache.clear();
    this._tileIds.clear();
    this._tilesChanged.clear();
    for (const tile of this._tiles.values()) this.releaseTileMemory(tile);
    this._meshConnection.dispose();
    for (const [, mesh] of this._virtualMeshes) {
      mesh.dispose();
    }
  }

  async generate(
    onProgress?: (progress: number) => void,
    throwIfAborted?: () => void,
  ) {
    for (const [, mesh] of this._virtualMeshes) {
      mesh.setupTemplates();
    }
    if (this._rendersTiles) {
      await this._shells.prepareRenderLayouts();
      throwIfAborted?.();
    }
    const step = Math.max(1, Math.floor(this._sampleAmount / 20));
    let lastYield = performance.now();
    // Fill tiles in descending sample-dimension order (the same order the
    // cull sweep uses) instead of file order. A tile's index buffer is
    // laid out in insertion order and the per-sample LOD decision is
    // driven by screen size, so with size-sorted samples the geometry /
    // wires / invisible cut through a tile becomes one or two contiguous
    // runs instead of dozens of interleaved ones — and every visible run
    // is a separate `geometry.groups` entry, i.e. a separate draw call on
    // the main thread. Tile membership itself is unchanged.
    for (let i = 0; i < this._sampleAmount; i++) {
      this.generateSampleInTiles(this._samplesDimensions[i]);
      if (i % step === 0) {
        onProgress?.(i / this._sampleAmount);
        // Yield periodically so progress messages get dispatched and pending
        // ABORT_MODEL messages can be processed without hitting browser
        // nested-timer clamping on every progress tick.
        const now = performance.now();
        if (i === 0 || now - lastYield >= 32) {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
          throwIfAborted?.();
          lastYield = performance.now();
        }
      }
    }
    throwIfAborted?.();
    this.setupTileVisibilityAndHighlight();
  }

  setupView(view: RenderView) {
    const previous = this._virtualView;
    this._virtualView = view;
    VirtualMemoryController.setCapacity(view.meshThreshold);
    if (!this._updateFailed && previous && this.viewEquals(previous, view)) {
      // Same view as before (typically a forced update used as a
      // completion fence): adopt the new view object but skip the full
      // re-cull. If the previous pass already finished, emit a FINISH directly so
      // main-side `forceUpdateFinish` fences settle; if a pass is
      // still running, its natural FINISH will carry the latest view revision.
      this.setupViewPlanes();
      if (this.tilesUpdated) {
        this.emitFinish();
      }
      return;
    }
    // FINISH means "the latest view is complete", so the pass count
    // starts over and a FINISH still queued for the superseded view is
    // dropped. The sweep itself carries on from where it is: tile state
    // is kept, and a rewind to the largest samples is rate-limited.
    this.restart();
    this.updateOrientationIfNeeded();
    this.updatePositionIfNeeded();
    this.setupViewPlanes();
    this.updateOutsideMask();
  }

  /**
   * Rebuilds {@link _outsideMask} from the spatial hierarchy for the
   * current view. One hierarchy walk per view change replaces the
   * per-sample plane tests for everything that is provably outside —
   * with a zoomed-in camera that is typically most of the model. Falls
   * back to all-candidates (no skipping) when the model has no lookup
   * (empty model) or no view yet.
   */
  private updateOutsideMask() {
    const lookup = this._boxes.lookup;
    const frustum = this._virtualView?.cameraFrustum;
    if (!lookup || !frustum) {
      this._outsideMask.fill(0);
      return;
    }
    const clipping = this._virtualView.clippingPlanes ?? [];
    lookup.fillOutsideFrustumMask(clipping, frustum, this._outsideMask);
  }

  updateVirtualMeshes(itemIds: number[]) {
    if (!itemIds || !this._virtualView) {
      return;
    }
    for (const itemId of itemIds) {
      this.updateItem(itemId);
    }
    this.restart();
  }

  getSampleTransform(id: number) {
    this.fetchSampleAndRepresentation(id);
    const sample = this.sampleTemplate(id);
    return sample.transform;
  }

  /**
   * For every loaded tile that contains at least one of the given items,
   * returns the index-buffer chunks those items occupy in the tile.
   *
   * Lets a renderer clone the tile mesh sharing its `geometry.attributes`
   * and `index`, then add `geometry.groups` for just the returned chunks
   * to draw only the outlined slices. No highlight bookkeeping, no
   * per-item slot allocation, no material array growth.
   *
   * Geometry chunks are stored in tile-slot insertion order. A sample can own
   * more than one contiguous slot, recorded by `sampleSpans`;
   * `indexLocation[i]` is the start of slot `i` in the tile's index buffer.
   * A contiguous run of selected slots maps to one `(position, size)` chunk.
   *
   * @param itemIds - Internal item ids to look up. Public callers go
   *   through {@link VirtualFragmentsModel.getItemDrawChunks}, which
   *   accepts localIds and converts.
   * @returns One entry per affected tile. `position[i]` and `size[i]`
   *   are parallel arrays giving start index and index count.
   */
  getDrawChunksForItems(
    itemIds: Set<number>,
  ): Array<{ tileId: number; position: Uint32Array; size: Uint32Array }> {
    const result: Array<{
      tileId: number;
      position: Uint32Array;
      size: Uint32Array;
    }> = [];
    if (itemIds.size === 0) return result;

    const samplesByTile = new Map<number, Set<number>>();
    const addTile = (tileId: number, sampleId: number) => {
      let samples = samplesByTile.get(tileId);
      if (!samples) {
        samples = new Set();
        samplesByTile.set(tileId, samples);
      }
      samples.add(sampleId);
    };
    const addTiles = (
      tileIds: number | number[] | undefined,
      sampleId: number,
    ) => {
      if (tileIds === undefined) return;
      if (typeof tileIds === "number") {
        addTile(tileIds, sampleId);
        return;
      }
      for (const tileId of tileIds) addTile(tileId, sampleId);
    };

    for (const itemId of itemIds) {
      const sampleIds = this._boxes.sampleOf(itemId);
      if (!sampleIds) continue;
      for (const sampleId of sampleIds) {
        addTiles(this._tileBySample[sampleId], sampleId);
        addTiles(this._lodBySample[sampleId], sampleId);
      }
    }

    for (const [tileId, sampleIds] of samplesByTile) {
      const tile = this._tiles.get(tileId);
      // `notVirtual === true` means the tile has been realized (buffers
      // exist, a CREATE message was sent to main thread). Virtual
      // placeholders have nothing to outline.
      if (!tile || !tile.notVirtual) continue;
      const totalIndices = tile.indexCount ?? 0;
      if (!totalIndices) continue;

      const locations: number[] = [];
      for (const sampleId of sampleIds) {
        const span = tile.sampleSpans.get(sampleId);
        if (!span) continue;
        const end = span.start + span.count;
        for (let location = span.start; location < end; location++) {
          locations.push(location);
        }
      }
      if (locations.length === 0) continue;
      locations.sort((a, b) => a - b);

      const positions: number[] = [];
      const sizes: number[] = [];
      let runStart = locations[0];
      let runEnd = runStart;
      const pushRun = () => {
        const startIdx = tile.indexLocation[runStart];
        const nextLocation = runEnd + 1;
        const endIdx =
          nextLocation < tile.indexLocation.length
            ? tile.indexLocation[nextLocation]
            : totalIndices;
        positions.push(startIdx);
        sizes.push(endIdx - startIdx);
      };

      for (let i = 1; i < locations.length; i++) {
        const location = locations[i];
        if (location === runEnd + 1) {
          runEnd = location;
          continue;
        }
        pushRun();
        runStart = location;
        runEnd = location;
      }
      pushRun();
      result.push({
        tileId,
        position: new Uint32Array(positions),
        size: new Uint32Array(sizes),
      });
    }

    return result;
  }

  // Synchronous so that a failure reaches the caller, which reports it
  // through `failUpdate`.
  update(time: number) {
    if (this._updateFailed) return;
    this.updateTiles(time);
    for (const tileId of this._tilesChanged) {
      const tile = this._tiles.get(tileId) as TileData;
      this._meshConnection.process({
        tileRequestClass: TileRequestClass.UPDATE,
        modelId: this._modelId,
        tileId,
        objectClass: tile.objectClass,
        material: tile.materialId as number,
        tileData: this.getTileData(tile),
        indexUpdates: tile.indexUpdatesBySample
          ? [...tile.indexUpdatesBySample.values()].flat()
          : undefined,
        currentLod: tile.lod as number,
      });
      tile.indexUpdatesBySample?.clear();
    }
    this._tilesChanged.clear();
    this.notifyUpdateFinished();
  }

  /**
   * Completes the current view with the error that interrupted its update,
   * so that main-thread waiters for that view reject instead of waiting
   * forever. Updates stay paused until the sweep restarts, e.g. for a new
   * view.
   */
  failUpdate(error: unknown) {
    this._updateFailed = true;
    this.tilesUpdated = true;
    if (!this._virtualView) return;
    this._meshConnection.process({
      tileRequestClass: TileRequestClass.FINISH,
      modelId: this._modelId,
      renderRevision: this._virtualView.renderRevision,
      error: String(error),
    });
  }

  raycast(
    representation: Representation,
    ray: THREE.Ray,
    frustum: THREE.Frustum,
    snap?: SnappingClass,
  ) {
    this._temp.raycastPoints = [];
    const rClass = representation.representationClass();
    const mesh = this._virtualMeshes.get(rClass) as VirtualMeshManager;
    this.manageRaycast(mesh, representation, ray, frustum, snap);
    return this._temp.raycastPoints;
  }

  setLodMode(lodMode: LodMode) {
    this._lodMode = lodMode;
    this.restart();
  }

  setItemsGeometryPinned(itemIds: number[], pinned: boolean) {
    const changedItemIds: number[] = [];
    for (const itemId of itemIds) {
      if (this._geometryPinnedItems.has(itemId) === pinned) continue;
      if (pinned) this._geometryPinnedItems.add(itemId);
      else this._geometryPinnedItems.delete(itemId);
      changedItemIds.push(itemId);
    }
    if (changedItemIds.length > 0) this.updateVirtualMeshes(changedItemIds);
  }

  private init() {
    const shells = new VirtualShellManager(
      this._modelId,
      this.meshes,
      this._rendersTiles,
    );
    this._shells = shells;
    const shellsRepresentation = shells.getRepresentation();
    this._virtualMeshes.set(shellsRepresentation, shells);
    const ces = new VirtualCircleExtrusionManager(this._modelId, this.meshes);
    const cesRepresentation = ces.getRepresentation();
    this._virtualMeshes.set(cesRepresentation, ces);
    this.processSamplesDimension();
    this.fetchSampleLodSize();
  }

  private fetchSampleAndRepresentation(id: number) {
    this.meshes.samples(id, this._temp.sample);
    this.meshes.representations(
      this._temp.sample.representation(),
      this._temp.representation,
    );
  }

  private fetchCurrentMesh() {
    const rClass = this._temp.representation.representationClass();
    return this._virtualMeshes.get(rClass) as VirtualMeshManager;
  }

  private fetchCurrentMaterial() {
    const materialId = this._temp.sample.material();
    return this._materials[materialId];
  }

  private fetchSampleLodSize() {
    const lodSizes = this._boxes.lodSizesArray;
    const reprClasses = this._boxes.representationClassesArray;
    const shellRepr = this._shells.getRepresentation();
    const shellLodClass = this._shells.getLodClass();
    for (let i = 0; i < this._sampleAmount; i++) {
      const rClass = reprClasses[i];
      this._sampleLodClass[i] =
        rClass === shellRepr
          ? shellLodClass
          : (
              this._virtualMeshes.get(rClass) as VirtualMeshManager
            ).getLodClass();
      this._sampleLodState[i] = CurrentLod.INVISIBLE;
      this._sampleLodSize[i] = lodSizes[i];
    }
  }

  private setupTileVisibilityAndHighlight() {
    for (const [, tile] of this._tiles) {
      tile.visibilities = new MultiBufferData<boolean>(tile.size, false);
      tile.highlights = new MultiBufferData<number>(tile.size, 0);
    }
  }

  private addLodToTile(mesh: VirtualMeshManager, id: number, material: number) {
    if (mesh.getLodClass() === LodClass.AABB) {
      this.addBoxLodToTile(id, material);
      return;
    }

    if (mesh.getLodClass() === LodClass.CUSTOM) {
      this.addCustomLodToTile(mesh, id, material);
    }
  }

  private addBoxLodToTile(id: number, material: number) {
    this._lodBySample[id] = this.lodTileAppendSample(id, material);
  }

  private notifyUpdateFinished() {
    const noficationNotSentYet = !this.tilesUpdated;
    const samplesUpdated = this._changedSamples >= this._sampleAmount;
    const updateFinished = samplesUpdated && noficationNotSentYet;
    if (!updateFinished || !this._virtualView) {
      return;
    }
    this.emitFinish();
    this.tilesUpdated = true;
  }

  private emitFinish() {
    this._meshConnection.process({
      tileRequestClass: TileRequestClass.FINISH,
      modelId: this._modelId,
      renderRevision: this._virtualView.renderRevision,
    });
  }

  /**
   * Structural equality of two worker-side views, covering every field
   * the culling/LOD pass reads. Cache allocation is independent of the view.
   */
  private viewEquals(a: any, b: any): boolean {
    if (
      a.fov !== b.fov ||
      a.orthogonalDimension !== b.orthogonalDimension ||
      a.viewSize !== b.viewSize ||
      a.graphicQuality !== b.graphicQuality
    ) {
      return false;
    }
    if (!this.vectorEquals(a.cameraPosition, b.cameraPosition)) {
      return false;
    }
    const aPlanes = a.cameraFrustum.planes;
    const bPlanes = b.cameraFrustum.planes;
    for (let i = 0; i < aPlanes.length; i++) {
      if (!this.planeEquals(aPlanes[i], bPlanes[i])) {
        return false;
      }
    }
    const aClipping = a.clippingPlanes || [];
    const bClipping = b.clippingPlanes || [];
    if (aClipping.length !== bClipping.length) {
      return false;
    }
    for (let i = 0; i < aClipping.length; i++) {
      if (!this.planeEquals(aClipping[i], bClipping[i])) {
        return false;
      }
    }
    return true;
  }

  private planeEquals(a: THREE.Plane, b: THREE.Plane) {
    return a.constant === b.constant && this.vectorEquals(a.normal, b.normal);
  }

  private vectorEquals(a: THREE.Vector3, b: THREE.Vector3) {
    return a.x === b.x && a.y === b.y && a.z === b.z;
  }

  private updatePositionIfNeeded() {
    const positionThreshold = this._params.updateViewPosition;
    const pos = this._virtualView.cameraPosition;
    const positionChange = pos.distanceToSquared(this._lastView.location);
    const positionNeedsUpdate = positionChange > positionThreshold;
    if (positionNeedsUpdate && this.rewindSweep()) {
      this._lastView.location.copy(pos);
    }
  }

  /**
   * Restarts the sweep at the largest samples, so a big view change
   * repaints what dominates the screen first. At most once per full lap:
   * under continuous motion (#300) every refresh crossed a threshold, the
   * sweep kept going back to the start and the smaller samples were never
   * revisited until the camera stopped. Returns whether the cursor is now
   * at the start of the sweep.
   */
  private rewindSweep() {
    if (!this._rewindArmed && this._currentSample !== 0) {
      return false;
    }
    this._currentSample = 0;
    this._rewindArmed = false;
    return true;
  }

  private updateCurrentSample() {
    this._currentSample++;
    if (this._currentSample >= this._sampleAmount) {
      this._currentSample = 0;
      this._rewindArmed = true;
    }
    this._changedSamples++;
  }

  private processSamplesDimension() {
    const count = this._sampleAmount;
    const indices = this._samplesDimensions as Int32Array;
    const dims = this._boxes.dimensionsArray;
    for (let i = 0; i < count; i++) {
      indices[i] = i;
    }
    if (count <= 1) return;
    // In-place iterative introsort-style quicksort over typed arrays avoids
    // crossing the JS/C++ boundary on every comparison in TypedArray.sort.
    const stack = new Int32Array(128);
    let sp = 0;
    stack[sp++] = 0;
    stack[sp++] = count - 1;
    while (sp > 0) {
      const right = stack[--sp];
      const left = stack[--sp];
      if (right - left <= 24) {
        for (let i = left + 1; i <= right; i++) {
          const key = indices[i];
          const keyDim = dims[key];
          let j = i - 1;
          while (j >= left) {
            const cur = indices[j];
            const curDim = dims[cur];
            if (curDim > keyDim || (curDim === keyDim && cur < key)) break;
            indices[j + 1] = cur;
            j--;
          }
          indices[j + 1] = key;
        }
        continue;
      }
      // Median-of-three pivot
      const mid = (left + right) >>> 1;
      const a = indices[left];
      const b = indices[mid];
      const c = indices[right];
      const da = dims[a];
      const db = dims[b];
      const dc = dims[c];
      let pivotIdx = mid;
      if (
        (da > db || (da === db && a < b)) !==
        (da > dc || (da === dc && a < c))
      ) {
        pivotIdx = left;
      } else if (
        (dc > db || (dc === db && c < b)) !==
        (dc > da || (dc === da && c < a))
      ) {
        pivotIdx = right;
      }
      const pivot = indices[pivotIdx];
      const pivotDim = dims[pivot];
      indices[pivotIdx] = indices[right];
      indices[right] = pivot;

      let store = left;
      for (let i = left; i < right; i++) {
        const cur = indices[i];
        const curDim = dims[cur];
        if (curDim > pivotDim || (curDim === pivotDim && cur < pivot)) {
          indices[i] = indices[store];
          indices[store] = cur;
          store++;
        }
      }
      indices[right] = indices[store];
      indices[store] = pivot;

      const leftSize = store - 1 - left;
      const rightSize = right - (store + 1);
      if (leftSize > rightSize) {
        if (leftSize > 0) {
          stack[sp++] = left;
          stack[sp++] = store - 1;
        }
        if (rightSize > 0) {
          stack[sp++] = store + 1;
          stack[sp++] = right;
        }
      } else {
        if (rightSize > 0) {
          stack[sp++] = store + 1;
          stack[sp++] = right;
        }
        if (leftSize > 0) {
          stack[sp++] = left;
          stack[sp++] = store - 1;
        }
      }
    }
  }

  private setupViewPlanes() {
    this._virtualPlanes = [];
    const frustum = this._virtualView.cameraFrustum;
    if (frustum) {
      for (const plane of frustum.planes) {
        this._virtualPlanes.push(plane);
      }
    }
    if (this._virtualView.clippingPlanes) {
      for (const plane of this._virtualView.clippingPlanes) {
        this._virtualPlanes.push(plane);
      }
    }
  }

  private updateOrientationIfNeeded() {
    const orientation = this.getCurrentViewOrientation();
    // No frustum → no camera → orientation tracking is meaningless.
    if (!orientation) return;
    const orientationThreshold = this._params.updateviewOrientation;
    const orientationChange = orientation.angleTo(this._lastView.rotation);
    const orientationNeedsUpdate = orientationChange > orientationThreshold;
    if (orientationNeedsUpdate && this.rewindSweep()) {
      this._lastView.rotation.copy(orientation);
    }
  }

  private getCurrentViewOrientation() {
    const frustum = this._virtualView.cameraFrustum;
    if (!frustum) {
      return undefined;
    }
    return frustum.planes[4].normal;
  }

  private resetUpdateProcess() {
    this._changedSamples = 0;
    this.tilesUpdated = false;
    this._updateFailed = false;
  }

  private manageRaycast(
    mesh: VirtualMeshManager,
    repr: Representation,
    ray: THREE.Ray,
    frustum: THREE.Frustum,
    snap?: SnappingClass,
  ) {
    const found = RaycastController.cast(mesh, repr, ray, frustum, snap);
    if (found) {
      for (const point of found) {
        point.representationClass = mesh.getObjectClass();
        this._temp.raycastPoints.push(point);
      }
    }
  }

  private setTileShellBuffer(tile: TileData) {
    if (
      tile.usedMemory === undefined ||
      tile.objectClass !== ObjectClass.SHELL
    ) {
      return;
    }
    // Per-vertex localId is stored as 4 contiguous bytes per vertex.
    // Bound on the main thread as `BufferAttribute(buf, 4, false)`,
    // the GPU picker shader reads the localId as `attribute vec4 id`
    // (each component a 0–255 float) and writes those bytes
    // unchanged into `gl_FragColor` — no decode math, no precision
    // games, full uint32 range. Stored as `Uint8Array(N * 4)`, which
    // is the same byte cost as the previous `Float32Array(N)` per-
    // vertex storage but supports the full localId range exactly.
    tile.ids = new Uint8Array((tile.positionCount! / 3) * 4);
    tile.usedMemory += tile.ids.byteLength;
  }

  private getTileWhenSamplePut(
    tileId: number,
    tileData: TileData,
    material: number,
  ) {
    let tile = this._tiles.get(tileId);
    if (tile === undefined) {
      const lod = tileData.lod || CurrentLod.GEOMETRY;
      tile = this.newTile(tileData.objectClass, material, lod);
      this._tiles.set(tileId, tile);
    }
    return tile;
  }

  private getPerspTrueDim(fov: number | void, distance: number) {
    const radFactor = Math.PI / 180;
    const tan = Math.tan(Number(fov) * 0.5 * radFactor);
    return distance * tan;
  }

  private getTileHighlight(tile: TileData, locations: number[]) {
    let highlightData: any = undefined as any;
    let highlightIds: any = undefined as any;
    const highlights = tile.highlights;
    if (!highlights) {
      return { highlightData: undefined, highlightIds: undefined };
    }

    const highlightSize = highlights.size((id) => id !== 0);
    if (highlightSize > 0) {
      highlightIds = new Uint16Array(highlightSize);
      const f = (id: number) => id !== 0;
      const c = (id: number, data: number) => (highlightIds[id] = data);
      highlightData = MultiBufferData.get(highlights, locations, f, c);
    }

    return { highlightData, highlightIds };
  }

  private setupTileSampleAttributes(
    tile: TileData,
    location: number,
    geometry: any,
    sample: any,
  ) {
    const oldToNewVertex = this.getRenderLayout(tile, geometry)?.oldToNewVertex;
    const vertexStart = tile.vertexLocation[location];
    const positions = geometry.positionBuffer!;
    const targetPositions = tile.positionBuffer!;
    const normals = geometry.normalBuffer;
    const targetNormals = tile.normalBuffer;
    const faceIds = geometry.faceIdBuffer;
    const targetFaceIds = tile.faceIdBuffer;
    const matrix = this._temp.matrix.elements;
    const m0 = matrix[0];
    const m1 = matrix[1];
    const m2 = matrix[2];
    const m3 = matrix[3];
    const m4 = matrix[4];
    const m5 = matrix[5];
    const m6 = matrix[6];
    const m7 = matrix[7];
    const m8 = matrix[8];
    const m9 = matrix[9];
    const m10 = matrix[10];
    const m11 = matrix[11];
    const m12 = matrix[12];
    const m13 = matrix[13];
    const m14 = matrix[14];
    const m15 = matrix[15];
    const sampleOffset = sample.sample * 100;
    const posLen = positions.length;
    const isAffine = m3 === 0 && m7 === 0 && m11 === 0 && m15 === 1;
    const isTranslationOnly =
      isAffine &&
      m0 === 1 &&
      m5 === 1 &&
      m10 === 1 &&
      m1 === 0 &&
      m2 === 0 &&
      m4 === 0 &&
      m6 === 0 &&
      m8 === 0 &&
      m9 === 0;

    // Transform each vertex once, sharing the remapped destination across its
    // attributes. Keep the arithmetic order of Vector3.applyMatrix4 and
    // transformDirection so the uploaded Float32/Int16 values stay identical.
    if (!oldToNewVertex && isTranslationOnly) {
      const dstBase = vertexStart * 3;
      if (m12 === 0 && m13 === 0 && m14 === 0) {
        targetPositions.set(positions, dstBase);
      } else {
        for (let i = 0; i < posLen; i += 3) {
          const offset = dstBase + i;
          targetPositions[offset] = positions[i] + m12;
          targetPositions[offset + 1] = positions[i + 1] + m13;
          targetPositions[offset + 2] = positions[i + 2] + m14;
        }
      }
      if (targetNormals && normals) {
        // Pure identity rotation preserves unit normals; copy normalized Int16 directly.
        for (let i = 0; i < posLen; i += 3) {
          const nx = normals[i];
          const ny = normals[i + 1];
          const nz = normals[i + 2];
          const inverseLength =
            1 / (Math.sqrt(nx * nx + ny * ny + nz * nz) || 1);
          const offset = dstBase + i;
          targetNormals[offset] = nx * inverseLength * normalizationValue;
          targetNormals[offset + 1] = ny * inverseLength * normalizationValue;
          targetNormals[offset + 2] = nz * inverseLength * normalizationValue;
        }
      }
      if (targetFaceIds && faceIds) {
        const vertCount = posLen / 3;
        for (let v = 0; v < vertCount; v++) {
          targetFaceIds[vertexStart + v] = faceIds[v] + sampleOffset;
        }
      }
    } else if (!oldToNewVertex && isAffine) {
      const dstBase = vertexStart * 3;
      for (let i = 0, oldVertex = 0; i < posLen; i += 3, oldVertex++) {
        const offset = dstBase + i;
        const x = positions[i];
        const y = positions[i + 1];
        const z = positions[i + 2];
        targetPositions[offset] = m0 * x + m4 * y + m8 * z + m12;
        targetPositions[offset + 1] = m1 * x + m5 * y + m9 * z + m13;
        targetPositions[offset + 2] = m2 * x + m6 * y + m10 * z + m14;

        if (targetNormals) {
          const nx = normals![i];
          const ny = normals![i + 1];
          const nz = normals![i + 2];
          const tx = m0 * nx + m4 * ny + m8 * nz;
          const ty = m1 * nx + m5 * ny + m9 * nz;
          const tz = m2 * nx + m6 * ny + m10 * nz;
          const inverseLength =
            1 / (Math.sqrt(tx * tx + ty * ty + tz * tz) || 1);
          targetNormals[offset] = tx * inverseLength * normalizationValue;
          targetNormals[offset + 1] = ty * inverseLength * normalizationValue;
          targetNormals[offset + 2] = tz * inverseLength * normalizationValue;
        }

        if (targetFaceIds && faceIds) {
          targetFaceIds[vertexStart + oldVertex] =
            faceIds[oldVertex] + sampleOffset;
        }
      }
    } else {
      for (let i = 0, oldVertex = 0; i < posLen; i += 3, oldVertex++) {
        const vertex =
          vertexStart +
          (oldToNewVertex ? oldToNewVertex[oldVertex] : oldVertex);
        const offset = vertex * 3;
        const x = positions[i];
        const y = positions[i + 1];
        const z = positions[i + 2];
        const w = isAffine ? 1 : 1 / (m3 * x + m7 * y + m11 * z + m15);
        targetPositions[offset] = (m0 * x + m4 * y + m8 * z + m12) * w;
        targetPositions[offset + 1] = (m1 * x + m5 * y + m9 * z + m13) * w;
        targetPositions[offset + 2] = (m2 * x + m6 * y + m10 * z + m14) * w;

        if (targetNormals) {
          const nx = normals![i];
          const ny = normals![i + 1];
          const nz = normals![i + 2];
          const tx = m0 * nx + m4 * ny + m8 * nz;
          const ty = m1 * nx + m5 * ny + m9 * nz;
          const tz = m2 * nx + m6 * ny + m10 * nz;
          const inverseLength =
            1 / (Math.sqrt(tx * tx + ty * ty + tz * tz) || 1);
          targetNormals[offset] = tx * inverseLength * normalizationValue;
          targetNormals[offset + 1] = ty * inverseLength * normalizationValue;
          targetNormals[offset + 2] = tz * inverseLength * normalizationValue;
        }

        if (targetFaceIds && faceIds) {
          // Distinguish the faces of separate instances of the same geometry.
          targetFaceIds[vertex] = faceIds[oldVertex] + sampleOffset;
        }
      }
    }

    if (tile.indexBuffer) {
      const indicesPosition = tile.indexLocation[location];
      const position = tile.vertexLocation[location];
      this.writeSampleIndices(
        tile,
        geometry,
        sample.sample,
        tile.indexBuffer,
        indicesPosition,
        position,
      );
    }

    if (geometry.objectClass === ObjectClass.SHELL) {
      const start = tile.vertexLocation[location];
      const end = start + geometry.positionCount! / 3;
      // Per-vertex `id` attribute on tile geometry stores the internal
      // **itemId** (the FlatBuffer's `sample.item()` index, also the key
      // for `boxes.sampleOf`). We chose itemId rather than the user-
      // facing `localId` because picker consumers that need geometry —
      // snap, item-shell extraction — can pull samples for an itemId
      // in O(1) via `boxes.sampleOf`, whereas a localId-keyed fetch
      // has to scan the whole sample table to find matches. That scan
      // dominates first-snap latency on big models (~1 s on superbig).
      //
      // Consumers that want the user-facing localId translate via the
      // `meshes_items[itemId] → localIds[..]` path. Fragments exposes
      // a flat lookup table on the main thread (`itemIdToLocalIdMap`)
      // so this stays synchronous.
      //
      // Encoding: `itemId + 1` so the decoded `0` byte stays reserved
      // as the "no item under cursor" void sentinel — itemId 0 is a
      // valid item, so we can't write it raw. Decoder subtracts 1.
      const itemId = this.itemId(sample.sample);
      const encoded = (itemId + 1) >>> 0;
      // Big-endian byte split of the uint32 encoded value. The picker
      // shader reads this as `attribute vec4 id` (itemSize=4,
      // normalized=false) and writes it straight to gl_FragColor, so
      // the readback yields the four bytes in the same order. Top
      // byte uses division (not `>>> 24`) because JS bitwise ops are
      // 32-bit signed and would mishandle ids with the high bit set.
      const b0 = Math.floor(encoded / 0x1000000) & 0xff;
      const b1 = Math.floor(encoded / 0x10000) & 0xff;
      const b2 = Math.floor(encoded / 0x100) & 0xff;
      const b3 = encoded & 0xff;
      const buf = tile.ids! as Uint8Array;
      for (let i = start; i < end; i++) {
        const o = i * 4;
        buf[o] = b0;
        buf[o + 1] = b1;
        buf[o + 2] = b2;
        buf[o + 3] = b3;
      }
    }
  }

  private getRenderLayout(tile: TileData, geometry: TileData) {
    // Vertex order stays fixed for the lifetime of a realized tile. Only its
    // triangle order changes when a sample crosses the opacity boundary.
    if (
      tile.objectClass === ObjectClass.SHELL &&
      tile.lod === CurrentLod.GEOMETRY
    ) {
      return geometry.renderLayout;
    }
    return undefined;
  }

  private writeSampleIndices(
    tile: TileData,
    geometry: TileData,
    sampleId: number,
    target: DataBuffer,
    offset: number,
    vertexOffset: number,
  ) {
    const layout = this.getRenderLayout(tile, geometry);
    const optimized = layout && this.shouldUseOptimizedLayout(tile, sampleId);
    const indices = optimized ? layout.indices : geometry.indexBuffer!;
    for (let i = 0; i < indices.length; i++) {
      // Alpha blending must retain canonical triangle order, but its vertex
      // indices address the same remapped attributes used by opaque samples.
      const vertex =
        layout && !optimized ? layout.oldToNewVertex[indices[i]] : indices[i];
      target[offset + i] = vertex + vertexOffset;
    }
  }

  private updateSampleIndices(tile: TileData, sampleId: number) {
    const sample = this.fetchSample(sampleId, tile.lod!);
    const span = tile.sampleSpans.get(sampleId)!;
    const updates = [];
    const end = span.start + span.count;
    for (let location = span.start; location < end; location++) {
      const geometry = this.getSampleGeometries(
        sample,
        tile.geometriesLocation[location],
      );
      const indices = new Uint16Array(geometry.indexCount!);
      this.writeSampleIndices(
        tile,
        geometry,
        sampleId,
        indices,
        0,
        tile.vertexLocation[location],
      );
      updates.push({ start: tile.indexLocation[location], indices });
    }
    tile.indexUpdatesBySample ??= new Map();
    tile.indexUpdatesBySample.set(sampleId, updates);
    tile.optimizedLayoutBySample!.set(
      sampleId,
      this.shouldUseOptimizedLayout(tile, sampleId),
    );
  }

  private shouldUseOptimizedLayout(tile: TileData, sampleId: number) {
    return (
      tile.objectClass === ObjectClass.SHELL &&
      tile.lod === CurrentLod.GEOMETRY &&
      this._materialController.shouldUseOptimizedLayout(
        tile.materialId!,
        this._samples.getHighlight(sampleId),
      )
    );
  }

  private getTileVisibility(tile: TileData, locations: number[]) {
    if (!tile.visibilities) {
      throw new Error("Fragments: Malformed tile!");
    }
    if (tile.visibilities.fullOf(false)) {
      return undefined;
    }
    const filter = (data: boolean) => data;
    return MultiBufferData.get(tile.visibilities!, locations, filter);
  }

  private updateMesh(sample: number) {
    let current = this.fetchLodLevel(sample);
    const past = this._sampleLodState[sample];
    current = this.hideHighlightedLods(current, sample);
    if (current === past) {
      this.updateSampleIfSeen(current, sample);
      return;
    }
    this.updateVisible(past, current, sample);
  }

  private tileLoadSample(
    tile: TileData,
    sample: any,
    geomIndex: number,
    location: number,
  ) {
    const geometry = this.getSampleGeometries(sample, geomIndex);
    this.setupTileLocation(tile, geometry, sample);
    this.fetchSampleTransform(tile, sample);
    this.setupTileSampleAttributes(tile, location, geometry, sample);
  }

  private updateSampleIfSeen(current: CurrentLod, sample: number) {
    if (current !== CurrentLod.INVISIBLE) {
      this.updateSample(sample, current);
    }
  }

  private hideHighlightedLods(current: CurrentLod, _sample: number) {
    return current;
  }

  private updateVisible(past: CurrentLod, current: CurrentLod, sample: number) {
    if (past !== CurrentLod.INVISIBLE) {
      this.makeSampleInvisible(sample, past);
    }
    const isSeen = current !== CurrentLod.INVISIBLE;
    if (isSeen) {
      this.updateSample(sample, current);
    }
    this._samples.setVisible(sample, isSeen);
    this._sampleLodState[sample] = current;
  }

  private makeInvisibleFromTile(tileId: number, sample: number) {
    const tile = this._tiles.get(tileId) as TileData;
    this.updateTileData(tile, sample, false, 0);
    this.updateTileCache(tile, tileId);
  }

  private updateSample(id: number, lod: CurrentLod) {
    const itemId = this.itemId(id);
    const visible = this._items.visible(itemId);
    const highlight = this._items.getHighlight(itemId);
    const changed = this.hasChanged(id, lod, visible, highlight);
    if (changed) {
      this.setSample(id, visible, highlight, lod);
    }
  }

  private hasHighlightChanged(id: number, highlight: number) {
    const currentHighlight = this._samples.getHighlight(id);
    return highlight !== currentHighlight;
  }

  private hasVisibleChanged(id: number, visible: boolean) {
    const currentVisible = this._samples.visible(id);
    return visible !== currentVisible;
  }

  private newTile(objectClass: ObjectClass, material: number, lod: CurrentLod) {
    const tile = {} as Partial<TileData>;
    tile.notVirtual = false;
    tile.materialId = material;
    tile.indexLocation = [];
    tile.box = new THREE.Box3();
    tile.objectClass = objectClass;
    tile.lod = lod;
    tile.normalCount = 0;
    tile.indexCount = 0;
    tile.vertexLocation = [];
    tile.size = 0;
    tile.geometriesLocation = [];
    tile.positionCount = 0;
    tile.sampleSpans = new Map();
    tile.optimizedLayoutBySample = new Map();
    tile.faceIdBuffer = new Uint32Array(0);
    return tile as TileData;
  }

  private createLod(box: THREE.Box3) {
    const line = TransformHelper.boxSize(box);
    const position = this._temp.tileData.positionBuffer;
    if (!position) {
      throw new Error("Fragments: Malformed tiles!");
    }
    position[0] = line.start.x;
    position[1] = line.start.y;
    position[2] = line.start.z;
    position[3] = line.end.x;
    position[4] = line.end.y;
    position[5] = line.end.z;
    return this._temp.tileData;
  }

  private sampleTemplate(id: number) {
    const sample = this._temp.sample;
    const representation = this._temp.representation;
    TransformHelper.get(sample, this.meshes, this._temp.transform);
    TransformHelper.getBox(representation, this._temp.boundingBox);
    this._temp.sampleGeometry.sample = id;
    const materialId = sample.material();
    this._temp.sampleGeometry.material = this._materials[materialId];
    this._temp.sampleGeometry.transform = this._temp.transform;
    this._temp.sampleGeometry.aabb = this._temp.boundingBox;
    this._temp.sampleGeometry.geometries = undefined;

    const reprIndex = this._temp.sample.representation();
    const reprId = this.meshes.representationIds(reprIndex);
    this._temp.sampleGeometry.representationId = reprId;

    return this._temp.sampleGeometry;
  }

  private makeSampleInvisible(id: number, lod: CurrentLod) {
    const tileIds = this.getTileIds(id, lod);
    if (!tileIds) {
      return;
    }
    const callback = (tileId: number) => this.makeInvisibleFromTile(tileId, id);
    MiscHelper.forEach(tileIds, callback);
  }

  private setSample(id: number, vis: boolean, high: number, lod: CurrentLod) {
    this._samples.setVisible(id, vis);
    this._samples.setHighlight(id, high);
    const tileIds = this.getTileIds(id, lod);
    if (tileIds === undefined) return;
    // A tile draws its visible samples with its own material and its
    // highlighted ones with their highlight's, over the same index ranges.
    // A shown sample is in exactly one of the two: drawn with both, the
    // opaque tile material would hide a translucent highlight. A hidden one
    // is in neither.
    const highlight = vis ? high : 0;
    MiscHelper.forEach(tileIds, (tileId) => {
      this.updateTile(tileId, id, highlight, vis && highlight === 0);
    });
  }

  private getTileIds(sample: number, lod: number) {
    if (lod === CurrentLod.GEOMETRY) {
      return this._tileBySample[sample];
    }
    return this._lodBySample[sample];
  }

  private addBasicTileData(a: TileData, sample: number, id: number) {
    const span = a.sampleSpans.get(sample);
    if (span) {
      span.count++;
    } else {
      a.sampleSpans.set(sample, { start: a.size, count: 1 });
    }
    a.size++;
    a.geometriesLocation.push(id);
    a.indexLocation.push(a.indexCount || 0);
    a.vertexLocation.push((a.positionCount || 0) / 3);
  }

  private buildNewVirtualTile(tile: TileData, tileId: number) {
    tile.indexUpdatesBySample?.clear();
    this.constructTile(tile);
    this.loadTile(tileId, tile);
    tile.notVirtual = true;
    delete tile.indexBuffer;
    delete tile.positionBuffer;
    delete tile.normalBuffer;
    delete tile.faceIdBuffer;
    delete tile.ids;
  }

  private updateTileCache(tile: TileData, tileId: number) {
    if (!tile.notVirtual) return;
    if (!tile.visibilities || !tile.highlights) {
      throw new Error("Fragments: Malformed tile!");
    }
    const inactive =
      tile.visibilities.fullOf(false) && tile.highlights.fullOf(0);
    if (inactive) {
      this._tileIds.set(tile, tileId);
      this._cache.retain(tile, this.tileCacheBytes(tile));
    } else {
      this._cache.remove(tile);
      this._tileIds.delete(tile);
    }
    // retain may evict this tile synchronously. Never send UPDATE after DELETE.
    if (tile.notVirtual) this._tilesChanged.add(tileId);
  }

  private tileCacheBytes(tile: TileData) {
    if (tile.cacheBytes !== undefined) return tile.cacheBytes;
    const positions = tile.positionCount ?? 0;
    if (tile.objectClass === ObjectClass.LINE) {
      // Two endpoints per segment, plus the visibility byte and optional
      // highlight colour/opacity. Reserve these even before first highlight.
      // The small shared quad is counted conservatively once per tile.
      return positions * 4 + (positions / 6) * 17 + 8 * 3 * 4 + 18;
    }
    // Float32 positions and encoded face colours, Int16 normals, Uint8 item
    // IDs; reserve both canonical and compact Uint16 indices. The compact
    // buffer may be allocated later without changing the cache allowance.
    return (
      positions * 4 +
      (tile.normalCount ?? 0) * 2 +
      (positions / 3) * 16 +
      (tile.indexCount ?? 0) * 4
    );
  }

  private checkTileMemoryOverflow(tileId: number, tileData: TileData) {
    const tile = this._tiles.get(tileId);
    const bufferSize = tile ? tile.positionCount! / 3 : 0;
    const geometrySize = tileData.positionCount! / 3;
    const memoryOverflow = bufferSize + geometrySize > limitOf2Bytes;
    return memoryOverflow;
  }

  private updateTileData(
    tile: TileData,
    sample: number,
    visible: boolean,
    highlight: number,
  ) {
    if (!tile.visibilities || !tile.highlights) {
      throw new Error("Fragments: Malformed tile!");
    }
    const span = tile.sampleSpans.get(sample)!;
    const end = span.start + span.count;
    for (let location = span.start; location < end; location++) {
      tile.visibilities.update(location, visible);
      tile.highlights.update(location, highlight);
    }
  }

  private getKeepUpdating(sampleId: number, time: number) {
    const maxTime = this._params.updateTime;
    const minSamples = this._params.updateSamples;
    const samplesLeft = this._changedSamples < this._sampleAmount;
    const passedTime = performance.now() - time;
    const isFirstSamples = sampleId < minSamples;
    const timeLeft = passedTime < maxTime || isFirstSamples;
    const shouldKeepUpdating = samplesLeft && timeLeft;
    return shouldKeepUpdating;
  }

  private computeTileSize() {
    const dimension = this._boxes.fullBox.getSize(this._temp.vector);
    const maxDimension = Math.max(dimension.x, dimension.y, dimension.z);
    const fraction = maxDimension / this._params.tileDimensionFactor;
    const maxIntFraction = Math.ceil(fraction);
    return Math.max(this._params.minTileDimension, maxIntFraction);
  }

  private newTileId(sample: number, material: number, tileData: TileData) {
    this.logBufferOverflowIfNeeded(tileData);
    const lod = tileData.lod || CurrentLod.GEOMETRY;
    const code = this.generateTileCode(sample, material, tileData, lod);
    const tileSize = this._sizeByTile.get(code) || 1;
    let tileId = code + tileSize - 1;
    const memoryOverflow = this.checkTileMemoryOverflow(tileId, tileData);
    if (memoryOverflow) {
      tileId += this._params.tileIdIncrement;
      this._sizeByTile.set(code, tileSize + 1);
    }
    return tileId;
  }

  private logBufferOverflowIfNeeded(tileData: TileData) {
    const geometrySize = tileData.positionCount! / 3;
    if (geometrySize > limitOf2Bytes) {
      console.log("Fragments: Buffer overflow");
    }
  }

  private fetchLodLevel(sample: number) {
    this.meshes.samples(sample, this._temp.sample);
    const itemId = this._temp.sample.item();

    if (this._lodMode === LodMode.ALL_VISIBLE) {
      const isSeen = this._items.visible(itemId);
      if (!isSeen) {
        return CurrentLod.INVISIBLE;
      }
      return CurrentLod.GEOMETRY;
    }

    // Hierarchy verdict first: samples in branches that miss the view
    // entirely skip the per-sample plane math. Candidates (mask 0) go
    // through the exact same test as before, so the classification any
    // sample ends up with is unchanged.
    if (this._outsideMask[sample]) {
      return CurrentLod.INVISIBLE;
    }

    const item = this._boxes.get(sample);
    const notClipped = CameraUtils.collides(item, this._virtualPlanes);
    if (!notClipped) {
      return CurrentLod.INVISIBLE;
    }

    const isSeen = this._items.visible(itemId);
    if (!isSeen) {
      return CurrentLod.INVISIBLE;
    }

    // A geometry pin retains hard clipping and explicit visibility while
    // bypassing only distance-based LOD reduction.
    if (this._geometryPinnedItems.has(itemId)) {
      return CurrentLod.GEOMETRY;
    }

    const quality = this._virtualView.graphicQuality;
    const dimension = this._boxes.dimensionOf(sample);
    const offset = item.distanceToPoint(this._virtualView.cameraPosition);
    const screenDimension = this.screenSize(dimension, offset);

    const isSmall = dimension < this._params.smallObjectSize;
    const isLarge = !isSmall;

    const smallScreen = this._params.smallScreenSize * quality;
    const mediumScreen = this._params.mediumScreenSize * quality;
    const largeScreen = this._params.largeScreenSize * quality;

    const isSmallInScreen = screenDimension < smallScreen;
    const isMediumInScreen = screenDimension < mediumScreen;
    const isLargeInScreen = screenDimension < largeScreen;

    const smallAndFar = isSmall && isMediumInScreen;
    const largeAndVeryFar = isLarge && isSmallInScreen;
    const smallAndClose = isSmall && isLargeInScreen;
    const largeAndFar = isLarge && isMediumInScreen;

    if (smallAndFar || largeAndVeryFar) {
      return CurrentLod.INVISIBLE;
    }

    if (this._lodMode === LodMode.ALL_GEOMETRY) {
      return CurrentLod.GEOMETRY;
    }

    if (smallAndClose || largeAndFar) {
      return CurrentLod.WIRES;
    }

    const lodSize = this._sampleLodSize[sample];
    const screenSize = this.screenSize(lodSize, offset);
    const wireLimit = Math.max(mediumScreen, this._params.mediumScreenSize);
    const isWireLike = screenSize < wireLimit;
    if (isWireLike) {
      return CurrentLod.WIRES;
    }

    return CurrentLod.GEOMETRY;
  }

  private generateTileCode(
    sample: number,
    material: number,
    tile: TileData,
    lod: CurrentLod,
  ) {
    const gen = this._tileIdGenerator;
    gen.reset();
    gen.computeInt(tile.objectClass !== undefined ? tile.objectClass : 0);
    gen.computeInt(material);
    gen.computeInt(lod);

    const boxes = this._boxes.boxesArray;
    const off = sample * 6;
    const minX = boxes[off];
    const minY = boxes[off + 1];
    const minZ = boxes[off + 2];
    const maxX = boxes[off + 3];
    const maxY = boxes[off + 4];
    const maxZ = boxes[off + 5];

    const x = (minX + maxX) * 0.5;
    const y = (minY + maxY) * 0.5;
    const z = (minZ + maxZ) * 0.5;
    const tileDimension = this.getTileDimension(lod);
    gen.computeNumber(x - (x % tileDimension));
    gen.computeNumber(y - (y % tileDimension));
    gen.computeNumber(z - (z % tileDimension));

    const dx = maxX - minX;
    const dy = maxY - minY;
    const dz = maxZ - minZ;
    const size = dx * dx + dy * dy + dz * dz;
    const sizeCategory =
      size > this._params.mediumTileSize
        ? TileDimension.LARGE
        : size > this._params.smallTileSize
          ? TileDimension.MEDIUM
          : TileDimension.SMALL;
    gen.computeInt(sizeCategory);
    return gen.value;
  }

  private deleteGeometry(tileId: number) {
    this._tiles.get(tileId)?.indexUpdatesBySample?.clear();
    this._meshConnection.process({
      tileRequestClass: TileRequestClass.DELETE,
      modelId: this._modelId,
      tileId,
    });
  }

  /** @internal */
  processTileSpatialId(sample: number, lod: CurrentLod) {
    const box = this._boxes.get(sample);
    box.getCenter(this._temp.tileCenter);
    const x = this._temp.tileCenter.x;
    const y = this._temp.tileCenter.y;
    const z = this._temp.tileCenter.z;
    const tileDimension = this.getTileDimension(lod);
    const tx = x - (x % tileDimension);
    const ty = y - (y % tileDimension);
    const tz = z - (z % tileDimension);
    this._tileIdGenerator.compute(tx);
    this._tileIdGenerator.compute(ty);
    this._tileIdGenerator.compute(tz);
    return box;
  }

  private addCustomLodToTile(
    mesh: VirtualMeshManager,
    id: number,
    material: number,
  ) {
    const lods = this.meshData(mesh, false, CurrentLod.WIRES) as TileData;
    this._sampleLodSize[id] = lods.lodThickness || 0;
    this._lodBySample[id] = this.putSampleInTiles(id, material, lods) as number;
  }

  private getTileLocations(tile: TileData) {
    if (tile.indexCount) {
      return tile.indexLocation;
    }
    return tile.vertexLocation;
  }

  private getTileDimension(lod: CurrentLod) {
    let tileDimension = this._tileDimension;
    if (lod === CurrentLod.GEOMETRY) {
      tileDimension *= this._params.tileSizeMultiplier;
    } else if (lod === CurrentLod.WIRES) {
      tileDimension *= this._params.wireTileSizeMultiplier;
    }
    return tileDimension;
  }

  private tileAppend(a: TileData, b: TileData, sample: number, id: number) {
    this.addBasicTileData(a, sample, id);
    if (b.exactCount === false) a.exactLayout = false;
    this.tileAppendAttribute(a, b, "indexCount", false);
    this.tileAppendAttribute(a, b, "positionCount", false);
    this.tileAppendAttribute(a, b, "normalCount", false);
    this.tileAppendAttribute(a, b, "materialId", true);
  }

  private putSampleInTiles(
    sample: number,
    material: number,
    tiles: TileData | TileData[],
  ) {
    if (!Array.isArray(tiles)) {
      if (tiles.objectClass === ObjectClass.SHELL && !tiles.indexCount) {
        return undefined as any;
      }
      const tileId = this.newTileId(sample, material, tiles);
      const tile = this.getTileWhenSamplePut(tileId, tiles, material);
      this.tileAppend(tile, tiles, sample, 0);
      return tileId;
    }

    let tileIds: number | number[] = undefined as any;
    for (let id = 0; id < tiles.length; id++) {
      const tileData = tiles[id];
      // A SHELL chunk without triangles (e.g. an empty shell) has nothing to
      // draw. Keeping it out of every tile means it is never realized or
      // sent, and never provides the tile origin.
      if (tileData.objectClass === ObjectClass.SHELL && !tileData.indexCount) {
        continue;
      }
      const tileId = this.newTileId(sample, material, tileData);
      tileIds = this.getTileIdsWhenSamplePut(tileIds, tileId);
      const tile = this.getTileWhenSamplePut(tileId, tileData, material);
      this.tileAppend(tile, tileData, sample, id);
    }
    return tileIds;
  }

  private hasLodChanged(id: number, lod: CurrentLod) {
    const currentLod = this._sampleLodState[id];
    return lod !== currentLod;
  }

  private getTileIdsWhenSamplePut(tileIds: number | number[], tileId: number) {
    if (tileIds === undefined) {
      tileIds = tileId;
    } else if (typeof tileIds === "number") {
      if (tileIds !== tileId) tileIds = [tileIds, tileId];
    } else if (!tileIds.includes(tileId)) {
      tileIds.push(tileId);
    }
    return tileIds;
  }

  private updateTile(
    tileId: number,
    sample: number,
    highlight: number,
    visible: boolean,
  ) {
    const tile = this._tiles.get(tileId) as TileData;
    this.updateTileData(tile, sample, visible, highlight);
    if (tile.notVirtual) {
      // Remove reactivated geometry before the fallible layout update, so
      // a later cache-budget change cannot evict a visible tile after a failure.
      if (visible || highlight !== 0) {
        this._cache.remove(tile);
        this._tileIds.delete(tile);
      }
      const realizedOptimizedLayout = tile.optimizedLayoutBySample?.get(sample);
      const renderLayoutClassChanged =
        tile.objectClass === ObjectClass.SHELL &&
        tile.lod === CurrentLod.GEOMETRY &&
        realizedOptimizedLayout !== undefined &&
        realizedOptimizedLayout !== this.shouldUseOptimizedLayout(tile, sample);
      if (renderLayoutClassChanged) this.updateSampleIndices(tile, sample);
      this.updateTileCache(tile, tileId);
      return;
    }
    // A hidden, never-realized tile needs no geometry allocation.
    if (tile.visibilities!.fullOf(false) && tile.highlights!.fullOf(0)) return;
    this.buildNewVirtualTile(tile, tileId);
  }

  private getLodTileWhenPutSample(tileId: number, material: number) {
    let tile = this._tiles.get(tileId);
    if (!tile) {
      const objectClass = this._temp.tile.objectClass;
      tile = this.newTile(objectClass, material, CurrentLod.WIRES);
      this._tiles.set(tileId, tile);
    }
    return tile;
  }

  private lodTileAppendSample(sample: number, material: number) {
    const wires = CurrentLod.WIRES;
    const tempTile = this._temp.tile;
    const tileId = this.generateTileCode(sample, material, tempTile, wires);
    const tile = this.getLodTileWhenPutSample(tileId, material);
    this.tileAppend(tile, tempTile, sample, 0);
    return tileId;
  }

  private addSampleToTile(
    mesh: VirtualMeshManager,
    id: number,
    material: number,
  ) {
    const meshes = this.meshData(mesh, false, CurrentLod.GEOMETRY);
    this._tileBySample[id] = this.putSampleInTiles(id, material, meshes);
  }

  private setTileBuffer(
    tile: TileData,
    key: "index" | "normal",
    unsigned: boolean,
  ) {
    if (tile.usedMemory === undefined) {
      return;
    }
    const count = tile[`${key}Count`] as number;
    if (count > 0) {
      const buffer = unsigned ? new Uint16Array(count) : new Int16Array(count);
      tile[`${key}Buffer`] = buffer;
      tile.usedMemory += buffer.byteLength;
    }
  }

  private updateTiles(time: number) {
    const needsUpdate = this._changedSamples < this._sampleAmount;
    const viewAvailable = this._virtualView !== undefined;
    if (!viewAvailable || !needsUpdate) {
      return;
    }
    let keepUpdating = true;
    let updatingSampleId = 0;
    while (keepUpdating) {
      const meshId = this._samplesDimensions[this._currentSample];
      this.updateMesh(meshId);
      this.updateCurrentSample();
      updatingSampleId++;
      keepUpdating = this.getKeepUpdating(updatingSampleId, time);
    }
  }

  private sampleGeoms(sample: any, lod: CurrentLod, mesh: VirtualMeshManager) {
    if (mesh.getLodClass() === LodClass.AABB && lod === CurrentLod.WIRES) {
      return this.createLod(sample.aabb);
    }
    return this.meshData(mesh, true, lod);
  }

  private generateSampleInTiles(id: number) {
    this.fetchSampleAndRepresentation(id);
    const material = this.fetchCurrentMaterial();
    const mesh = this.fetchCurrentMesh();
    this.addSampleToTile(mesh, id, material);
    this.addLodToTile(mesh, id, material);
  }

  private buildSampleInTile(
    tile: TileData,
    position: number,
    sample: any,
    isStart: boolean,
    id: number,
  ) {
    const found = tile.geometriesLocation[position];
    this.tileLoadSample(tile, sample, found, position);
    if (isStart) {
      const box = this._boxes.get(id);
      this._temp.vector.copy(tile.location!);
      this._temp.vector.negate();
      box.translate(this._temp.vector);
      tile.box.union(box);
    }
  }

  private getSampleGeometries(sample: any, geomIndex: number) {
    if (Array.isArray(sample.geometries)) {
      return sample.geometries[geomIndex];
    }
    return sample.geometries;
  }

  private constructTile(tile: TileData) {
    tile.optimizedLayoutBySample ??= new Map();
    tile.optimizedLayoutBySample.clear();
    const isStart = !tile.location;
    const needsExactShellLayout = tile.exactLayout === false;

    if (needsExactShellLayout) {
      // Keep the pre-realization cache estimate fixed so geometryCacheSize
      // stays invariant across realization, hiding, and eviction.
      tile.cacheBytes ??= this.tileCacheBytes(tile);
      const fetchedGeometries = new Array<any>(tile.sampleSpans.size);
      let entryIndex = 0;
      let totalPositionCount = 0;
      let totalNormalCount = 0;
      for (const [id, span] of tile.sampleSpans) {
        this.fetchSampleAndRepresentation(id);
        const mesh = this.fetchCurrentMesh();
        const geoms = this.meshData(mesh, true, tile.lod!);
        fetchedGeometries[entryIndex++] = geoms;
        const end = span.start + span.count;
        for (let position = span.start; position < end; position++) {
          const geom = this.getSampleGeometries(
            { geometries: geoms },
            tile.geometriesLocation[position],
          );
          tile.vertexLocation[position] = totalPositionCount / 3;
          totalPositionCount += geom.positionCount!;
          totalNormalCount += geom.normalCount!;
        }
      }
      tile.positionCount = totalPositionCount;
      tile.normalCount = totalNormalCount;
      tile.exactLayout = true;

      tile.positionBuffer = new Float32Array(tile.positionCount);
      tile.usedMemory = tile.positionBuffer.byteLength;
      this.setTileBuffer(tile, "index", true);
      this.setTileBuffer(tile, "normal", false);
      this.setTileShellBuffer(tile);
      tile.faceIdBuffer = new Uint32Array(tile.positionCount / 3);
      tile.usedMemory += tile.faceIdBuffer.byteLength;

      entryIndex = 0;
      for (const [id, span] of tile.sampleSpans) {
        tile.optimizedLayoutBySample.set(
          id,
          this.shouldUseOptimizedLayout(tile, id),
        );
        this.fetchSampleAndRepresentation(id);
        const sample = this.sampleTemplate(id);
        sample.geometries = fetchedGeometries[entryIndex++];
        if (sample.geometries) {
          const end = span.start + span.count;
          for (let position = span.start; position < end; position++) {
            this.buildSampleInTile(
              tile,
              position,
              sample,
              isStart && position === span.start,
              id,
            );
          }
        }
      }
      return;
    }

    if (tile.positionBuffer === undefined) {
      tile.positionBuffer = new Float32Array(tile.positionCount!);
      tile.usedMemory = tile.positionBuffer.byteLength;
      this.setTileBuffer(tile, "index", true);
      this.setTileBuffer(tile, "normal", false);
      this.setTileShellBuffer(tile);
      tile.faceIdBuffer = new Uint32Array(tile.positionCount! / 3);
      tile.usedMemory += tile.faceIdBuffer.byteLength;
    }
    for (const [id, span] of tile.sampleSpans) {
      tile.optimizedLayoutBySample.set(
        id,
        this.shouldUseOptimizedLayout(tile, id),
      );
      const sample = this.fetchSample(id, tile.lod!);
      if (sample && sample.geometries) {
        const end = span.start + span.count;
        for (let position = span.start; position < end; position++) {
          this.buildSampleInTile(
            tile,
            position,
            sample,
            isStart && position === span.start,
            id,
          );
        }
      }
    }
  }

  private fetchSampleTransform(tile: TileData, sample: any) {
    this._temp.vector.copy(tile.location!);
    this._temp.vector.negate();
    this._temp.matrix.identity();
    this._temp.matrix.setPosition(this._temp.vector);
    this._temp.matrix.multiply(sample.transform);
  }

  private hasChanged(id: number, lod: CurrentLod, vis: boolean, high: number) {
    const lodNeedsChanged = this.hasLodChanged(id, lod);
    const visibleChangd = this.hasVisibleChanged(id, vis);
    const highlightChanged = this.hasHighlightChanged(id, high);
    return lodNeedsChanged || visibleChangd || highlightChanged;
  }

  private setupTileLocation(tile: TileData, geometry: any, sample: any) {
    if (tile.location) {
      return;
    }
    const result = new THREE.Vector3();
    result.fromArray(geometry.positionBuffer!);
    result.applyMatrix4(sample.transform);
    tile.location = result;
  }

  private getTileData(tile: TileData) {
    const locations = this.getTileLocations(tile);
    const visibilityData = this.getTileVisibility(tile, locations);
    const highlight = this.getTileHighlight(tile, locations);
    const { highlightData, highlightIds } = highlight;
    const visibleItemIds = this.getVisibleItemIds(tile, locations, [
      visibilityData,
      highlightData,
    ]);
    return { visibilityData, highlightData, highlightIds, visibleItemIds };
  }

  private getVisibleItemIds(
    tile: TileData,
    locations: number[],
    ranges: TileRenderData["visibilityData"][],
  ) {
    const items = new Set<number>();
    const cursors = ranges.map(() => 0);
    const total = tile.indexCount || (tile.positionCount ?? 0) / 3;
    // Sample spans and draw ranges are both in tile-slot order. Walking them
    // together is linear in samples/ranges, independent of the vertex count.
    // Use the tile's applied ranges: global sample state may be ahead of a
    // partially processed tile, and highlights have their own draw ranges.
    for (const [sample, span] of tile.sampleSpans) {
      const start = locations[span.start];
      const end = locations[span.start + span.count] ?? total;
      if (end <= start) continue;
      let drawn = false;
      for (let i = 0; i < ranges.length; i++) {
        const range = ranges[i];
        if (!range) continue;
        let cursor = cursors[i];
        while (cursor < range.position.length) {
          const count = range.size[cursor];
          const rangeEnd =
            count === 0xffffffff ? total : range.position[cursor] + count;
          if (count > 0 && rangeEnd > start) break;
          cursor++;
        }
        cursors[i] = cursor;
        drawn ||=
          cursor < range.position.length && range.position[cursor] < end;
      }
      if (drawn) items.add(this.itemId(sample));
    }
    return Uint32Array.from(items);
  }

  private updateMemoryOnTileLoad(tile: TileData) {
    VirtualTilesController._graphicMemoryConsumed += tile.usedMemory!;
  }

  private releaseTileMemory(tile: TileData) {
    this._cache.remove(tile);
    this._tileIds.delete(tile);
    if (!tile.notVirtual) return;
    VirtualTilesController._graphicMemoryConsumed -= tile.usedMemory!;
    tile.notVirtual = false;
  }

  private fetchTileMatrixOnLoad(tile: TileData) {
    if (tile.location) {
      this._temp.matrix.identity();
      this._temp.matrix.setPosition(tile.location);
    }
  }

  private updateItem(itemId: number) {
    const sampleIds = this._boxes.sampleOf(itemId);
    if (sampleIds) {
      for (const sampleId of sampleIds) {
        this.updateMesh(sampleId);
      }
    }
  }

  private screenSize(dimension: number, distance: number) {
    const viewDimension = this.getViewDimension(distance);
    const screenDimension = dimension / viewDimension;
    return screenDimension * this._virtualView.viewSize;
  }

  private getViewDimension(distance: number) {
    if (this._virtualView.orthogonalDimension) {
      return this._virtualView.orthogonalDimension;
    }
    const currentFov = this._virtualView.fov;
    const fovChanged = currentFov !== this._temp.pastFieldOfview;
    if (fovChanged) {
      this._temp.viewDimension = this.getPerspTrueDim(currentFov, 1);
      this._temp.pastFieldOfview = currentFov;
    }
    return distance * this._temp.viewDimension;
  }

  private loadTile(tileId: number, tile: TileData) {
    const tileData = this.getTileData(tile);
    this.fetchTileMatrixOnLoad(tile);
    const faceIds = this.getFaceIds(tile);
    if (tile.objectClass === ObjectClass.SHELL) {
      // Count the realized GPU attributes before their transfer detaches them.
      // The canonical face-ID scratch buffer is not uploaded.
      tile.usedMemory =
        tile.positionBuffer!.byteLength +
        tile.indexBuffer!.byteLength +
        tile.normalBuffer!.byteLength +
        tile.ids!.byteLength +
        faceIds.byteLength;
    }
    this._meshConnection.process({
      tileRequestClass: TileRequestClass.CREATE,
      modelId: this._modelId,
      objectClass: tile.objectClass,
      tileId,
      itemId: undefined,
      tileData,
      indices: tile.indexBuffer,
      positions: tile.positionBuffer,
      normals: tile.normalBuffer,
      faceIds,
      itemIds: tile.ids,
      material: tile.materialId,
      matrix: this._temp.matrix.clone(),
      aabb: tile.box.clone(),
      currentLod: tile.lod,
    });
    this.updateMemoryOnTileLoad(tile);
  }

  private getFaceIds(tile: TileData) {
    return encodeFaceColors(tile.faceIdBuffer!);
  }

  private meshData(mesh: VirtualMeshManager, allowVoid: boolean, lod: number) {
    const id = this._temp.representation.id();
    const customLod = mesh.getLodClass() === LodClass.CUSTOM;
    const wiresLod = lod === CurrentLod.WIRES;
    if (customLod && wiresLod) {
      const meshWithLod = mesh as any;
      const result = meshWithLod.fetchLod(id, allowVoid);
      return result;
    }
    const result = mesh.fetchMeshes(id, allowVoid);
    return result;
  }

  private tileAppendAttribute(
    a: TileData,
    b: TileData,
    name: keyof TileData,
    equal: boolean,
  ) {
    if (b[name] === undefined) {
      return;
    }

    if (equal) {
      (a[name] as any) = b[name] as any;
      return;
    }

    (a[name] as any) += b[name] as any;
  }

  private itemId(sample: number) {
    this.meshes.samples(sample, this._temp.sample);
    return this._temp.sample.item();
  }
}
