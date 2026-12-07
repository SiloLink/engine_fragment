import * as THREE from "three";
import { VirtualBoxStructure } from "./virtual-box-structure";
import {
  BoundingBox,
  DoubleVector,
  FloatVector,
  Meshes,
  Model,
  Representation,
  Sample,
  Transform,
} from "../../../Schema";
import { MiscHelper, TransformHelper } from "../utils";

export class VirtualBoxController {
  lookup: VirtualBoxStructure | null = null;

  private readonly _boxSize = 6;
  private readonly _temp: {
    box: THREE.Box3;
    vector: THREE.Vector3;
    transform: THREE.Matrix4;
    sample: Sample;
    representation: Representation;
  };

  private _dimensionsOfSamples: Float32Array;
  private _lodSizesOfSamples: Float32Array;
  private _reprClassesOfSamples: Uint8Array;
  private _itemSampleOffsets: Int32Array = new Int32Array(0);
  private _itemSamples: Int32Array = new Int32Array(0);
  private _itemCount = 0;
  private _boxes: Float64Array;
  private _meshes: Meshes;
  private _box: THREE.Box3;

  get fullBox() {
    return this._box;
  }

  set fullBox(box: THREE.Box3) {
    this._box = box;
  }

  /** Flat [minX, minY, minZ, maxX, maxY, maxZ] per sample. */
  get boxesArray(): Float64Array {
    return this._boxes;
  }

  get dimensionsArray(): Float32Array {
    return this._dimensionsOfSamples;
  }

  get lodSizesArray(): Float32Array {
    return this._lodSizesOfSamples;
  }

  get representationClassesArray(): Uint8Array {
    return this._reprClassesOfSamples;
  }

  constructor(fragments: Model) {
    this._temp = {
      box: new THREE.Box3(),
      vector: new THREE.Vector3(),
      transform: new THREE.Matrix4(),
      sample: new Sample(),
      representation: new Representation(),
    };

    this._box = new THREE.Box3();

    const meshes = fragments.meshes();

    if (!meshes) {
      throw new Error("Fragments: Malformed fragments data!");
    }

    this._meshes = meshes;
    const sampleCount = meshes.samplesLength();
    this._dimensionsOfSamples = new Float32Array(sampleCount);
    this._lodSizesOfSamples = new Float32Array(sampleCount);
    this._reprClassesOfSamples = new Uint8Array(sampleCount);

    const boxSize = sampleCount * this._boxSize;
    this._boxes = new Float64Array(boxSize);
    this.lookup = this.newLookup();
  }

  sampleOf(id: number): Int32Array | number[] | undefined {
    if (id < 0 || id >= this._itemCount) return undefined;
    const start = this._itemSampleOffsets[id];
    const end = this._itemSampleOffsets[id + 1];
    if (start >= end) return undefined;
    return this._itemSamples.subarray(start, end);
  }

  get(id: number): THREE.Box3 {
    const off = id * 6;
    const b = this._boxes;
    const temp = this._temp.box;
    temp.min.x = b[off];
    temp.min.y = b[off + 1];
    temp.min.z = b[off + 2];
    temp.max.x = b[off + 3];
    temp.max.y = b[off + 4];
    temp.max.z = b[off + 5];
    return temp;
  }

  process(id: number): void {
    this.fetchSampleAndRepresentation(id);
    this.getBox();
    this.addToFullBox();
    const off = id * 6;
    const b = this._boxes;
    const temp = this._temp.box;
    b[off] = temp.min.x;
    b[off + 1] = temp.min.y;
    b[off + 2] = temp.min.z;
    b[off + 3] = temp.max.x;
    b[off + 4] = temp.max.y;
    b[off + 5] = temp.max.z;
  }

  getCount() {
    return this._boxes.length / this._boxSize;
  }

  dimensionOf(id: number) {
    const dimension = this._dimensionsOfSamples[id];
    if (!dimension) {
      throw new Error("Fragments: Dimension not found!");
    }
    return dimension;
  }

  private newLookup() {
    const meshes = this._meshes;
    const sampleCount = meshes.samplesLength();
    const itemsCount = meshes.globalTransformsLength();

    // Empty model
    if (sampleCount === 0) {
      return null;
    }

    const boxes = this._boxes;
    const dimensions = this._dimensionsOfSamples;
    const lodSizes = this._lodSizesOfSamples;
    const reprClasses = this._reprClassesOfSamples;

    const sampleItems = new Int32Array(sampleCount);
    const itemCounts = new Int32Array(itemsCount);

    const sample = this._temp.sample;
    const repr = this._temp.representation;
    const bbox = new BoundingBox();
    const transform = new Transform();
    const posVec = new DoubleVector();
    const dirVec = new FloatVector();
    const boxVec = new FloatVector();

    let fullMinX = Infinity;
    let fullMinY = Infinity;
    let fullMinZ = Infinity;
    let fullMaxX = -Infinity;
    let fullMaxY = -Infinity;
    let fullMaxZ = -Infinity;

    // Cache last parsed global & local transforms: samples frequently share
    // an item's globalTransform or the identity localTransform (index 0).
    let lastItemId = -1;
    let g00 = 1, g01 = 0, g02 = 0, g03 = 0;
    let g10 = 0, g11 = 1, g12 = 0, g13 = 0;
    let g20 = 0, g21 = 0, g22 = 1, g23 = 0;

    let lastLocalId = -1;
    let l00 = 1, l01 = 0, l02 = 0, l03 = 0;
    let l10 = 0, l11 = 1, l12 = 0, l13 = 0;
    let l20 = 0, l21 = 0, l22 = 1, l23 = 0;

    for (let i = 0; i < sampleCount; i++) {
      meshes.samples(i, sample);
      const itemId = sample.item();
      const reprId = sample.representation();
      const localId = sample.localTransform();

      sampleItems[i] = itemId;
      if (itemId >= 0 && itemId < itemsCount) {
        itemCounts[itemId]++;
      }

      meshes.representations(reprId, repr);
      reprClasses[i] = repr.representationClass();
      repr.bbox(bbox);

      bbox.min(boxVec);
      const bMinX = MiscHelper.fixNumber(boxVec.x());
      const bMinY = MiscHelper.fixNumber(boxVec.y());
      const bMinZ = MiscHelper.fixNumber(boxVec.z());
      bbox.max(boxVec);
      const bMaxX = MiscHelper.fixNumber(boxVec.x());
      const bMaxY = MiscHelper.fixNumber(boxVec.y());
      const bMaxZ = MiscHelper.fixNumber(boxVec.z());

      const dx = bMaxX - bMinX;
      const dy = bMaxY - bMinY;
      const dz = bMaxZ - bMinZ;
      dimensions[i] = Math.sqrt(dx * dx + dy * dy + dz * dz);

      // Exact median of (dx, dy, dz), matching BoxUtils.getWidth().
      let sa = dx;
      let sb = dy;
      let sc = dz;
      if (sa > sb) { const t = sa; sa = sb; sb = t; }
      if (sb > sc) { const t = sb; sb = sc; sc = t; }
      if (sa > sb) { const t = sa; sa = sb; sb = t; }
      lodSizes[i] = sb;

      if (localId !== lastLocalId) {
        lastLocalId = localId;
        meshes.localTransforms(localId, transform);
        transform.position(posVec);
        l03 = MiscHelper.fixNumber(posVec.x());
        l13 = MiscHelper.fixNumber(posVec.y());
        l23 = MiscHelper.fixNumber(posVec.z());
        transform.xDirection(dirVec);
        l00 = MiscHelper.fixNumber(dirVec.x());
        l10 = MiscHelper.fixNumber(dirVec.y());
        l20 = MiscHelper.fixNumber(dirVec.z());
        transform.yDirection(dirVec);
        l01 = MiscHelper.fixNumber(dirVec.x());
        l11 = MiscHelper.fixNumber(dirVec.y());
        l21 = MiscHelper.fixNumber(dirVec.z());
        l02 = l10 * l21 - l20 * l11;
        l12 = l20 * l01 - l00 * l21;
        l22 = l00 * l11 - l10 * l01;
      }

      if (itemId !== lastItemId) {
        lastItemId = itemId;
        meshes.globalTransforms(itemId, transform);
        transform.position(posVec);
        g03 = MiscHelper.fixNumber(posVec.x());
        g13 = MiscHelper.fixNumber(posVec.y());
        g23 = MiscHelper.fixNumber(posVec.z());
        transform.xDirection(dirVec);
        g00 = MiscHelper.fixNumber(dirVec.x());
        g10 = MiscHelper.fixNumber(dirVec.y());
        g20 = MiscHelper.fixNumber(dirVec.z());
        transform.yDirection(dirVec);
        g01 = MiscHelper.fixNumber(dirVec.x());
        g11 = MiscHelper.fixNumber(dirVec.y());
        g21 = MiscHelper.fixNumber(dirVec.z());
        g02 = g10 * g21 - g20 * g11;
        g12 = g20 * g01 - g00 * g21;
        g22 = g00 * g11 - g10 * g01;
      }

      // Affine product M = G * L (3x4).
      const m00 = g00 * l00 + g01 * l10 + g02 * l20;
      const m01 = g00 * l01 + g01 * l11 + g02 * l21;
      const m02 = g00 * l02 + g01 * l12 + g02 * l22;
      const m03 = g00 * l03 + g01 * l13 + g02 * l23 + g03;

      const m10 = g10 * l00 + g11 * l10 + g12 * l20;
      const m11 = g10 * l01 + g11 * l11 + g12 * l21;
      const m12 = g10 * l02 + g11 * l12 + g12 * l22;
      const m13 = g10 * l03 + g11 * l13 + g12 * l23 + g13;

      const m20 = g20 * l00 + g21 * l10 + g22 * l20;
      const m21 = g20 * l01 + g21 * l11 + g22 * l21;
      const m22 = g20 * l02 + g21 * l12 + g22 * l22;
      const m23 = g20 * l03 + g21 * l13 + g22 * l23 + g23;

      // Exact affine AABB transform (Arvo's method).
      let wMinX: number;
      let wMinY: number;
      let wMinZ: number;
      let wMaxX: number;
      let wMaxY: number;
      let wMaxZ: number;

      if (bMinX > bMaxX || bMinY > bMaxY || bMinZ > bMaxZ) {
        // Empty source box stays empty, matching THREE.Box3.applyMatrix4().
        wMinX = Infinity;
        wMinY = Infinity;
        wMinZ = Infinity;
        wMaxX = -Infinity;
        wMaxY = -Infinity;
        wMaxZ = -Infinity;
      } else {
        const x0a = m00 * bMinX, x0b = m00 * bMaxX;
        const x1a = m01 * bMinY, x1b = m01 * bMaxY;
        const x2a = m02 * bMinZ, x2b = m02 * bMaxZ;
        wMinX = m03 + (x0a < x0b ? x0a : x0b) + (x1a < x1b ? x1a : x1b) + (x2a < x2b ? x2a : x2b);
        wMaxX = m03 + (x0a > x0b ? x0a : x0b) + (x1a > x1b ? x1a : x1b) + (x2a > x2b ? x2a : x2b);

        const y0a = m10 * bMinX, y0b = m10 * bMaxX;
        const y1a = m11 * bMinY, y1b = m11 * bMaxY;
        const y2a = m12 * bMinZ, y2b = m12 * bMaxZ;
        wMinY = m13 + (y0a < y0b ? y0a : y0b) + (y1a < y1b ? y1a : y1b) + (y2a < y2b ? y2a : y2b);
        wMaxY = m13 + (y0a > y0b ? y0a : y0b) + (y1a > y1b ? y1a : y1b) + (y2a > y2b ? y2a : y2b);

        const z0a = m20 * bMinX, z0b = m20 * bMaxX;
        const z1a = m21 * bMinY, z1b = m21 * bMaxY;
        const z2a = m22 * bMinZ, z2b = m22 * bMaxZ;
        wMinZ = m23 + (z0a < z0b ? z0a : z0b) + (z1a < z1b ? z1a : z1b) + (z2a < z2b ? z2a : z2b);
        wMaxZ = m23 + (z0a > z0b ? z0a : z0b) + (z1a > z1b ? z1a : z1b) + (z2a > z2b ? z2a : z2b);

        if (wMinX < fullMinX) fullMinX = wMinX;
        if (wMinY < fullMinY) fullMinY = wMinY;
        if (wMinZ < fullMinZ) fullMinZ = wMinZ;
        if (wMaxX > fullMaxX) fullMaxX = wMaxX;
        if (wMaxY > fullMaxY) fullMaxY = wMaxY;
        if (wMaxZ > fullMaxZ) fullMaxZ = wMaxZ;
      }

      const off = i * 6;
      boxes[off] = wMinX;
      boxes[off + 1] = wMinY;
      boxes[off + 2] = wMinZ;
      boxes[off + 3] = wMaxX;
      boxes[off + 4] = wMaxY;
      boxes[off + 5] = wMaxZ;
    }

    this._box.min.set(fullMinX, fullMinY, fullMinZ);
    this._box.max.set(fullMaxX, fullMaxY, fullMaxZ);

    // Build flat CSR item -> sampleIds index.
    this._itemCount = itemsCount;
    const offsets = new Int32Array(itemsCount + 1);
    const cursor = new Int32Array(itemsCount);
    let total = 0;
    for (let item = 0; item < itemsCount; item++) {
      offsets[item] = total;
      cursor[item] = total;
      total += itemCounts[item];
    }
    offsets[itemsCount] = total;
    const itemSamples = new Int32Array(total);
    for (let i = 0; i < sampleCount; i++) {
      const itemId = sampleItems[i];
      if (itemId >= 0 && itemId < itemsCount) {
        itemSamples[cursor[itemId]++] = i;
      }
    }
    this._itemSampleOffsets = offsets;
    this._itemSamples = itemSamples;

    if (!this.getCount()) {
      throw new Error("Fragments: Malformed boxes!");
    }

    return new VirtualBoxStructure(this);
  }

  private getBox() {
    TransformHelper.get(this._temp.sample, this._meshes, this._temp.transform);
    TransformHelper.getBox(this._temp.representation, this._temp.box);
    this._temp.box.applyMatrix4(this._temp.transform);
  }

  private fetchSampleAndRepresentation(id: number) {
    this._meshes.samples(id, this._temp.sample);
    const representationId = this._temp.sample.representation();
    this._meshes.representations(representationId, this._temp.representation);
  }

  private addToFullBox() {
    this.fullBox.union(this._temp.box);
  }
}
