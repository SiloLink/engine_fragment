import {
  BigShellHole,
  BigShellProfile,
  Shell,
  ShellHole,
  ShellProfile,
  ShellType,
} from "../../../../../Schema";
import { DataBuffer, limitOf2Bytes } from "../../../model/model-types";
import { normalizationValue } from "../types";
import { ShellUtils } from "./shell-utils";

const FACE_THRESHOLD = Math.cos(Math.PI / 8);
// By the spherical triangle inequality, if every face normal around a point is
// within pi/16 of the first face normal, then every pair of face normals around
// that point is within pi/8, so every incident face shares one smooth normal.
const HALF_FACE_THRESHOLD = Math.cos(Math.PI / 16);
const IS_LITTLE_ENDIAN =
  new Uint16Array(new Uint8Array([1, 0]).buffer)[0] === 1;
const EMPTY_UINT16 = new Uint16Array(0);
const EMPTY_FLOAT32 = new Float32Array(0);
const EMPTY_CONTOURS: ShellContour[] = [];

export interface ShellVertex {
  pointId: number;
  normalX: number;
  normalY: number;
  normalZ: number;
  profileId: number;
  faceGroup: number;
}

export interface ShellContour {
  pointIds: Uint16Array | Uint32Array;
  vertexIds?: Uint16Array;
}

export interface ShellTopologyProfile {
  outer: ShellContour;
  holes: ShellContour[];
}

export class ShellVertexIndexer {
  pointIds = new Uint32Array(256);
  normalX = new Int16Array(256);
  normalY = new Int16Array(256);
  normalZ = new Int16Array(256);
  profileIds = new Uint32Array(256);
  faceGroups = new Uint32Array(256);

  private _next = new Int32Array(256);
  private _bucketOf = new Int32Array(256);
  private _buckets = new Int32Array(1024).fill(-1);
  private _bucketMask = 1023;
  private _touchedBuckets = new Int32Array(256);
  private _touchedCount = 0;
  private _pointHead = new Int32Array(256).fill(-1);
  private _touchedPoints = new Int32Array(256);
  private _touchedPointCount = 0;
  private _hashedCount = 0;
  private _size = 0;

  get size() {
    return this._size;
  }

  reset() {
    const buckets = this._buckets;
    const touchedBuckets = this._touchedBuckets;
    for (let i = 0; i < this._touchedCount; i++) {
      buckets[touchedBuckets[i]] = -1;
    }
    this._touchedCount = 0;
    const pointHead = this._pointHead;
    const touchedPoints = this._touchedPoints;
    for (let i = 0; i < this._touchedPointCount; i++) {
      pointHead[touchedPoints[i]] = -1;
    }
    this._touchedPointCount = 0;
    this._hashedCount = 0;
    this._size = 0;
  }

  rollback(size: number) {
    const bucketOf = this._bucketOf;
    const buckets = this._buckets;
    const pointHead = this._pointHead;
    const next = this._next;
    for (let index = this._size - 1; index >= size; index--) {
      const b = bucketOf[index];
      if (b >= 0) {
        buckets[b] = next[index];
        this._hashedCount--;
      } else {
        pointHead[-(b + 2)] = next[index];
      }
    }
    this._size = size;
  }

  ensurePointCapacity(domain: number) {
    if (this._pointHead.length < domain) {
      let nextLen = this._pointHead.length;
      while (nextLen < domain) nextLen *= 2;
      const grown = new Int32Array(nextLen).fill(-1);
      grown.set(this._pointHead);
      this._pointHead = grown;
    }
  }

  /**
   * Direct-indexed vertex dedup for low-degree points (<= 16 incident faces).
   * Avoids hashing and bucket rehashing while staying O(1) per vertex.
   */
  addDirect(
    pointId: number,
    nx: number,
    ny: number,
    nz: number,
    profileId: number,
    faceGroup: number,
  ): number {
    let pointHead = this._pointHead;
    if (pointId >= pointHead.length) {
      let nextLen = pointHead.length;
      while (nextLen <= pointId) nextLen *= 2;
      const grown = new Int32Array(nextLen).fill(-1);
      grown.set(pointHead);
      this._pointHead = grown;
      pointHead = grown;
    }

    const next = this._next;
    const normalX = this.normalX;
    const normalY = this.normalY;
    const normalZ = this.normalZ;
    const faceGroups = this.faceGroups;
    let existing = pointHead[pointId];
    while (existing !== -1) {
      if (
        faceGroups[existing] === faceGroup &&
        normalX[existing] === nx &&
        normalY[existing] === ny &&
        normalZ[existing] === nz
      ) {
        return existing;
      }
      existing = next[existing];
    }

    const index = this._size;
    if (index >= this.pointIds.length) {
      this.growVertices(index + 1);
    }
    this.pointIds[index] = pointId;
    this.normalX[index] = nx;
    this.normalY[index] = ny;
    this.normalZ[index] = nz;
    this.profileIds[index] = profileId;
    this.faceGroups[index] = faceGroup;
    this._size = index + 1;

    const prevHead = pointHead[pointId];
    if (prevHead === -1) {
      if (this._touchedPointCount >= this._touchedPoints.length) {
        const grown = new Int32Array(this._touchedPoints.length * 2);
        grown.set(this._touchedPoints);
        this._touchedPoints = grown;
      }
      this._touchedPoints[this._touchedPointCount++] = pointId;
    }
    this._bucketOf[index] = -(pointId + 2);
    this._next[index] = prevHead;
    pointHead[pointId] = index;
    return index;
  }

  add(
    pointId: number,
    nx: number,
    ny: number,
    nz: number,
    profileId: number,
    faceGroup: number,
  ): number {
    const buckets = this._buckets;
    const next = this._next;
    const pointIds = this.pointIds;
    const normalX = this.normalX;
    const normalY = this.normalY;
    const normalZ = this.normalZ;
    const faceGroups = this.faceGroups;

    // Hash (pointId, faceGroup) so high-degree fan vertices with distinct
    // face groups stay O(1) instead of scanning an O(degree) chain.
    const bucket =
      (Math.imul(pointId, 2654435761) ^ Math.imul(faceGroup, 2246822519)) &
      this._bucketMask;

    let existing = buckets[bucket];
    while (existing !== -1) {
      if (
        pointIds[existing] === pointId &&
        faceGroups[existing] === faceGroup &&
        normalX[existing] === nx &&
        normalY[existing] === ny &&
        normalZ[existing] === nz
      ) {
        return existing;
      }
      existing = next[existing];
    }

    const index = this._size;
    if (index >= this.pointIds.length) {
      this.growVertices(index + 1);
    }
    this.pointIds[index] = pointId;
    this.normalX[index] = nx;
    this.normalY[index] = ny;
    this.normalZ[index] = nz;
    this.profileIds[index] = profileId;
    this.faceGroups[index] = faceGroup;
    this._size = index + 1;
    this._hashedCount += 1;
    // Mark as hashed (>= 0) before any rehash so growBuckets never skips this
    // slot due to a stale negative direct-indexed sentinel from a prior shell.
    this._bucketOf[index] = 0;

    if (this._hashedCount * 2 > this._buckets.length) {
      this.growBuckets();
      return index;
    }

    const prevHead = this._buckets[bucket];
    if (prevHead === -1) {
      if (this._touchedCount >= this._touchedBuckets.length) {
        const grown = new Int32Array(this._touchedBuckets.length * 2);
        grown.set(this._touchedBuckets);
        this._touchedBuckets = grown;
      }
      this._touchedBuckets[this._touchedCount++] = bucket;
    }
    this._bucketOf[index] = bucket;
    this._next[index] = prevHead;
    this._buckets[bucket] = index;
    return index;
  }

  private growBuckets() {
    const nextLen = this._buckets.length * 2;
    const mask = nextLen - 1;
    const buckets = new Int32Array(nextLen).fill(-1);
    if (this._touchedBuckets.length < nextLen) {
      this._touchedBuckets = new Int32Array(nextLen);
    }
    const touchedBuckets = this._touchedBuckets;
    let touchedCount = 0;
    const pointIds = this.pointIds;
    const faceGroups = this.faceGroups;
    const bucketOf = this._bucketOf;
    const next = this._next;
    for (let i = 0; i < this._size; i++) {
      if (bucketOf[i] < 0) continue;
      const b =
        (Math.imul(pointIds[i], 2654435761) ^
          Math.imul(faceGroups[i], 2246822519)) &
        mask;
      const prev = buckets[b];
      if (prev === -1) {
        touchedBuckets[touchedCount++] = b;
      }
      bucketOf[i] = b;
      next[i] = prev;
      buckets[b] = i;
    }
    this._buckets = buckets;
    this._bucketMask = mask;
    this._touchedCount = touchedCount;
  }

  private growVertices(minLength: number) {
    let nextLen = this.pointIds.length;
    while (nextLen < minLength) nextLen *= 2;
    const growU32 = (src: Uint32Array) => {
      const dst = new Uint32Array(nextLen);
      dst.set(src);
      return dst;
    };
    const growI16 = (src: Int16Array) => {
      const dst = new Int16Array(nextLen);
      dst.set(src);
      return dst;
    };
    const growI32 = (src: Int32Array) => {
      const dst = new Int32Array(nextLen);
      dst.set(src);
      return dst;
    };
    this.pointIds = growU32(this.pointIds);
    this.normalX = growI16(this.normalX);
    this.normalY = growI16(this.normalY);
    this.normalZ = growI16(this.normalZ);
    this.profileIds = growU32(this.profileIds);
    this.faceGroups = growU32(this.faceGroups);
    this._next = growI32(this._next);
    this._bucketOf = growI32(this._bucketOf);
  }
}

export class ShellChunkBoundary {
  assertProfileFits(candidateVertexCount: number) {
    if (candidateVertexCount <= limitOf2Bytes) return;
    throw new Error("Fragments: SHELL profile exceeds Uint16 vertex capacity.");
  }

  shouldStartNewChunk(
    currentVertexCount: number,
    candidateVertexCount: number,
  ) {
    if (candidateVertexCount <= limitOf2Bytes) return false;
    if (currentVertexCount === 0) {
      this.assertProfileFits(candidateVertexCount);
    }
    return true;
  }
}

export function getShellTriangleCount(profile: ShellTopologyProfile) {
  if (profile.holes.length === 0) {
    return Math.max(0, profile.outer.pointIds.length - 2);
  }

  let corners = profile.outer.pointIds.length;
  for (const hole of profile.holes) corners += hole.pointIds.length;
  return corners + (profile.holes.length - 1) * 2;
}

export class ShellTopology {
  private readonly _shellHole = new ShellHole();
  private readonly _bigShellHole = new BigShellHole();
  private readonly _shellProfile = new ShellProfile();
  private readonly _bigShellProfile = new BigShellProfile();
  private readonly _holesByProfile = new Map<
    number,
    (Uint16Array | Uint32Array)[]
  >();

  private _bbBytes: Uint8Array | null = null;
  private _bbI32: Int32Array | null = null;
  private _bbU16: Uint16Array | null = null;
  private _bbU32: Uint32Array | null = null;

  private _faceGroups: Uint16Array | null = null;
  private _hasFaceGroups = false;
  private _hasHoles = false;
  // Flat storage for outer profile point indices (avoids millions of Uint16Array wrappers).
  private _allIndices = new Uint32Array(1024);
  private _profileStarts = new Int32Array(257);
  private _faceNormals = new Float32Array(256 * 3);
  private _pointCounts = new Int32Array(256);
  private _pointOffsets = new Int32Array(257);
  private _pointCursor = new Int32Array(256);
  private _pointNormalState = new Int8Array(256);
  private _pointSmoothNormals = new Int16Array(256 * 3);
  // Packed sequential incident face normals per point (eliminates random gathers).
  private _adjNormals = new Float32Array(512 * 3);
  private _pointDomain = 0;
  private readonly _highDegNormals = new Map<number, Float64Array>();
  private readonly _highDegBinMap = new Map<number, number>();

  get hasHoles() {
    return this._hasHoles;
  }

  get pointDomain() {
    return this._pointDomain;
  }

  getProfileLength(profileId: number) {
    return this._profileStarts[profileId + 1] - this._profileStarts[profileId];
  }

  private readonly _triPointIds = new Uint32Array(3);
  private readonly _quadPointIds = new Uint32Array(4);
  private _outerVertexIds = new Uint16Array(256);
  private readonly _outerContour: ShellContour = {
    pointIds: EMPTY_UINT16,
    vertexIds: undefined,
  };
  private readonly _profileResult: ShellTopologyProfile = {
    outer: this._outerContour,
    holes: EMPTY_CONTOURS,
  };

  setup(shell: Shell) {
    if (this._highDegNormals.size > 0) {
      this._highDegNormals.clear();
    }
    const isBig = shell.type() === ShellType.BIG;
    const profileCount = isBig
      ? shell.bigProfilesLength()
      : shell.profilesLength();
    const holesCount = isBig ? shell.bigHolesLength() : shell.holesLength();
    const pointsLength = shell.pointsLength();
    const points = pointsLength > 0 ? ShellUtils.getBuffer(shell) : EMPTY_FLOAT32;

    this._faceGroups = shell.profilesFaceIdsArray();
    this._hasFaceGroups =
      this._faceGroups !== null && this._faceGroups.length > 0;

    if (this._faceNormals.length < profileCount * 3) {
      let len = this._faceNormals.length;
      while (len < profileCount * 3) len *= 2;
      this._faceNormals = new Float32Array(len);
    }
    if (this._profileStarts.length < profileCount + 1) {
      let len = this._profileStarts.length;
      while (len < profileCount + 1) len *= 2;
      this._profileStarts = new Int32Array(len);
    }

    let maxPointId = pointsLength > 0 ? pointsLength - 1 : -1;
    let totalOuterCorners = 0;
    const faceNormals = this._faceNormals;
    const profileStarts = this._profileStarts;
    const tooFewPoints = pointsLength <= 2;

    // Fast path: read FlatBuffer profile index vectors directly from typed arrays
    // without allocating one Uint16Array wrapper per profile.
    const bb = shell.bb;
    let usedDirectPath = false;
    if (bb && profileCount > 0 && IS_LITTLE_ENDIAN) {
      const fieldOffset = bb.__offset(shell.bb_pos, isBig ? 10 : 4);
      const bytes = bb.bytes();
      if (fieldOffset && (bytes.byteOffset & 3) === 0) {
        const vecStart = bb.__vector(shell.bb_pos + fieldOffset);
        if ((vecStart & 3) === 0) {
          usedDirectPath = true;
          if (this._bbBytes !== bytes) {
            this._bbBytes = bytes;
            this._bbI32 = new Int32Array(
              bytes.buffer,
              bytes.byteOffset,
              bytes.byteLength >> 2,
            );
            this._bbU16 = new Uint16Array(
              bytes.buffer,
              bytes.byteOffset,
              bytes.byteLength >> 1,
            );
            this._bbU32 = new Uint32Array(
              bytes.buffer,
              bytes.byteOffset,
              bytes.byteLength >> 2,
            );
          }
          const i32 = this._bbI32!;
          const u16 = this._bbU16!;
          const u32 = this._bbU32!;
          const baseIdx = vecStart >> 2;
          let allIndices = this._allIndices;

          for (let id = 0; id < profileCount; id++) {
            profileStarts[id] = totalOuterCorners;
            const elemPos = vecStart + (id << 2);
            const tablePos = elemPos + i32[baseIdx + id];
            const vtable = tablePos - i32[tablePos >> 2];
            const vtableIdx = vtable >> 1;
            let len = 0;
            let dataByteStart = 0;
            if (u16[vtableIdx] > 4) {
              const fOff = u16[vtableIdx + 2];
              if (fOff !== 0) {
                const vecField = tablePos + fOff;
                const vecHeader = vecField + i32[vecField >> 2];
                len = i32[vecHeader >> 2];
                dataByteStart = vecHeader + 4;
              }
            }

            if (totalOuterCorners + len > allIndices.length) {
              allIndices = this.growAllIndices(totalOuterCorners + len);
            }

            const normalOff = id * 3;
            if (len === 3 && !tooFewPoints) {
              let i0: number;
              let i1: number;
              let i2: number;
              if (isBig) {
                const s = dataByteStart >> 2;
                i0 = u32[s];
                i1 = u32[s + 1];
                i2 = u32[s + 2];
              } else {
                const s = dataByteStart >> 1;
                i0 = u16[s];
                i1 = u16[s + 1];
                i2 = u16[s + 2];
              }
              allIndices[totalOuterCorners] = i0;
              allIndices[totalOuterCorners + 1] = i1;
              allIndices[totalOuterCorners + 2] = i2;
              if (i0 > maxPointId) maxPointId = i0;
              if (i1 > maxPointId) maxPointId = i1;
              if (i2 > maxPointId) maxPointId = i2;

              const p0 = i0 * 3;
              const p1 = i1 * 3;
              const p2 = i2 * 3;
              const x0 = points[p0];
              const y0 = points[p0 + 1];
              const z0 = points[p0 + 2];
              const ax = points[p1] - x0;
              const ay = points[p1 + 1] - y0;
              const az = points[p1 + 2] - z0;
              const bx = points[p2] - x0;
              const by = points[p2 + 1] - y0;
              const bz = points[p2 + 2] - z0;
              const nx = ay * bz - az * by;
              const ny = az * bx - ax * bz;
              const nz = ax * by - ay * bx;
              const inv = 1 / (Math.sqrt(nx * nx + ny * ny + nz * nz) || 1);
              faceNormals[normalOff] = nx * inv;
              faceNormals[normalOff + 1] = ny * inv;
              faceNormals[normalOff + 2] = nz * inv;
            } else {
              if (isBig) {
                const s = dataByteStart >> 2;
                for (let k = 0; k < len; k++) {
                  const pt = u32[s + k];
                  allIndices[totalOuterCorners + k] = pt;
                  if (pt > maxPointId) maxPointId = pt;
                }
              } else {
                const s = dataByteStart >> 1;
                for (let k = 0; k < len; k++) {
                  const pt = u16[s + k];
                  allIndices[totalOuterCorners + k] = pt;
                  if (pt > maxPointId) maxPointId = pt;
                }
              }
              if (tooFewPoints || len <= 2) {
                faceNormals[normalOff] = 1;
                faceNormals[normalOff + 1] = 0;
                faceNormals[normalOff + 2] = 0;
              } else {
                let nx = 0;
                let ny = 0;
                let nz = 0;
                for (let k = 0; k < len; k++) {
                  const pt1 = allIndices[totalOuterCorners + k];
                  const pt2 =
                    allIndices[totalOuterCorners + (k + 1 < len ? k + 1 : 0)];
                  const p1 = pt1 * 3;
                  const p2 = pt2 * 3;
                  const x1 = points[p1];
                  const y1 = points[p1 + 1];
                  const z1 = points[p1 + 2];
                  const x2 = points[p2];
                  const y2 = points[p2 + 1];
                  const z2 = points[p2 + 2];
                  nx += (y1 - y2) * (z1 + z2);
                  ny += (z1 - z2) * (x1 + x2);
                  nz += (x1 - x2) * (y1 + y2);
                }
                const inv = 1 / (Math.sqrt(nx * nx + ny * ny + nz * nz) || 1);
                faceNormals[normalOff] = nx * inv;
                faceNormals[normalOff + 1] = ny * inv;
                faceNormals[normalOff + 2] = nz * inv;
              }
            }
            totalOuterCorners += len;
          }
          profileStarts[profileCount] = totalOuterCorners;
        }
      }
    }

    if (!usedDirectPath) {
      const tempProfile = isBig ? this._bigShellProfile : this._shellProfile;
      let allIndices = this._allIndices;
      for (let id = 0; id < profileCount; id++) {
        profileStarts[id] = totalOuterCorners;
        if (isBig) shell.bigProfiles(id, tempProfile as BigShellProfile);
        else shell.profiles(id, tempProfile as ShellProfile);
        const indices = tempProfile.indicesArray() ?? EMPTY_UINT16;
        const len = indices.length;
        if (totalOuterCorners + len > allIndices.length) {
          allIndices = this.growAllIndices(totalOuterCorners + len);
        }
        for (let k = 0; k < len; k++) {
          const pt = indices[k];
          allIndices[totalOuterCorners + k] = pt;
          if (pt > maxPointId) maxPointId = pt;
        }

        const normalOff = id * 3;
        if (tooFewPoints || len <= 2) {
          faceNormals[normalOff] = 1;
          faceNormals[normalOff + 1] = 0;
          faceNormals[normalOff + 2] = 0;
        } else if (len === 3) {
          const p0 = indices[0] * 3;
          const p1 = indices[1] * 3;
          const p2 = indices[2] * 3;
          const x0 = points[p0];
          const y0 = points[p0 + 1];
          const z0 = points[p0 + 2];
          const ax = points[p1] - x0;
          const ay = points[p1 + 1] - y0;
          const az = points[p1 + 2] - z0;
          const bx = points[p2] - x0;
          const by = points[p2 + 1] - y0;
          const bz = points[p2 + 2] - z0;
          const nx = ay * bz - az * by;
          const ny = az * bx - ax * bz;
          const nz = ax * by - ay * bx;
          const inv = 1 / (Math.sqrt(nx * nx + ny * ny + nz * nz) || 1);
          faceNormals[normalOff] = nx * inv;
          faceNormals[normalOff + 1] = ny * inv;
          faceNormals[normalOff + 2] = nz * inv;
        } else {
          let nx = 0;
          let ny = 0;
          let nz = 0;
          for (let i = 0; i < len; i++) {
            const pt1 = indices[i];
            const pt2 = indices[i + 1 < len ? i + 1 : 0];
            const p1 = pt1 * 3;
            const p2 = pt2 * 3;
            const x1 = points[p1];
            const y1 = points[p1 + 1];
            const z1 = points[p1 + 2];
            const x2 = points[p2];
            const y2 = points[p2 + 1];
            const z2 = points[p2 + 2];
            nx += (y1 - y2) * (z1 + z2);
            ny += (z1 - z2) * (x1 + x2);
            nz += (x1 - x2) * (y1 + y2);
          }
          const inv = 1 / (Math.sqrt(nx * nx + ny * ny + nz * nz) || 1);
          faceNormals[normalOff] = nx * inv;
          faceNormals[normalOff + 1] = ny * inv;
          faceNormals[normalOff + 2] = nz * inv;
        }
        totalOuterCorners += len;
      }
      profileStarts[profileCount] = totalOuterCorners;
    }

    let totalCorners = totalOuterCorners;
    if (this._hasHoles) {
      this._holesByProfile.clear();
    }
    this._hasHoles = holesCount > 0;
    if (holesCount > 0) {
      const tempHole = isBig ? this._bigShellHole : this._shellHole;
      for (let holeId = 0; holeId < holesCount; holeId++) {
        if (isBig) shell.bigHoles(holeId, tempHole as BigShellHole);
        else shell.holes(holeId, tempHole as ShellHole);
        const profileId = tempHole.profileId();
        const indices = tempHole.indicesArray() ?? EMPTY_UINT16;
        totalCorners += indices.length;
        for (let i = 0; i < indices.length; i++) {
          const pt = indices[i];
          if (pt > maxPointId) maxPointId = pt;
        }
        let holes = this._holesByProfile.get(profileId);
        if (!holes) {
          holes = [];
          this._holesByProfile.set(profileId, holes);
        }
        holes.push(indices);
      }
    }

    const domain = maxPointId + 1;
    this._pointDomain = domain;
    if (domain > 0) {
      this.ensurePointCapacity(domain);
      const neededNormals = totalCorners * 3;
      if (this._adjNormals.length < neededNormals) {
        let len = this._adjNormals.length;
        while (len < neededNormals) len *= 2;
        this._adjNormals = new Float32Array(len);
      }
      const counts = this._pointCounts;
      counts.fill(0, 0, domain);
      this._pointNormalState.fill(0, 0, domain);

      const allIndices = this._allIndices;
      for (let i = 0; i < totalOuterCorners; i++) {
        counts[allIndices[i]]++;
      }
      if (holesCount > 0) {
        for (const holes of this._holesByProfile.values()) {
          for (let h = 0; h < holes.length; h++) {
            const indices = holes[h];
            for (let i = 0; i < indices.length; i++) {
              counts[indices[i]]++;
            }
          }
        }
      }

      const offsets = this._pointOffsets;
      const cursor = this._pointCursor;
      let sum = 0;
      for (let pt = 0; pt < domain; pt++) {
        offsets[pt] = sum;
        cursor[pt] = sum;
        sum += counts[pt];
      }
      offsets[domain] = sum;

      const adjNormals = this._adjNormals;
      for (let id = 0; id < profileCount; id++) {
        const s = profileStarts[id];
        const e = profileStarts[id + 1];
        const fOff = id * 3;
        const fnx = faceNormals[fOff];
        const fny = faceNormals[fOff + 1];
        const fnz = faceNormals[fOff + 2];
        for (let i = s; i < e; i++) {
          const pt = allIndices[i];
          const dst = cursor[pt]++ * 3;
          adjNormals[dst] = fnx;
          adjNormals[dst + 1] = fny;
          adjNormals[dst + 2] = fnz;
        }
      }
      if (holesCount > 0) {
        for (const [profileId, holes] of this._holesByProfile) {
          const fOff = profileId * 3;
          const fnx = faceNormals[fOff];
          const fny = faceNormals[fOff + 1];
          const fnz = faceNormals[fOff + 2];
          for (let h = 0; h < holes.length; h++) {
            const indices = holes[h];
            for (let i = 0; i < indices.length; i++) {
              const pt = indices[i];
              const dst = cursor[pt]++ * 3;
              adjNormals[dst] = fnx;
              adjNormals[dst + 1] = fny;
              adjNormals[dst + 2] = fnz;
            }
          }
        }
      }
    }
  }

  /**
   * Direct fast-path for hole-free triangle profiles: computes smooth normals,
   * deduplicates the 3 vertices, and writes their indices straight into `out`.
   */
  indexTriangleInto(
    profileId: number,
    vertices: ShellVertexIndexer,
    out: DataBuffer,
    outOffset: number,
  ): void {
    const start = this._profileStarts[profileId];
    const faceGroup = this._hasFaceGroups
      ? this._faceGroups![profileId]
      : profileId;
    this.indexOuterRangeInto(
      start,
      3,
      profileId,
      faceGroup,
      vertices,
      out,
      outOffset,
    );
  }

  get(
    profileId: number,
    vertices: ShellVertexIndexer,
    collectVertexIds: boolean,
  ): ShellTopologyProfile {
    const start = this._profileStarts[profileId];
    const end = this._profileStarts[profileId + 1];
    const len = end - start;
    const faceGroup = this._hasFaceGroups
      ? this._faceGroups![profileId]
      : profileId;

    const outerVertexIds = this.indexOuterRange(
      start,
      len,
      profileId,
      faceGroup,
      vertices,
      collectVertexIds,
    );

    if (len === 3) {
      const all = this._allIndices;
      this._triPointIds[0] = all[start];
      this._triPointIds[1] = all[start + 1];
      this._triPointIds[2] = all[start + 2];
      this._outerContour.pointIds = this._triPointIds;
    } else if (len === 4) {
      const all = this._allIndices;
      this._quadPointIds[0] = all[start];
      this._quadPointIds[1] = all[start + 1];
      this._quadPointIds[2] = all[start + 2];
      this._quadPointIds[3] = all[start + 3];
      this._outerContour.pointIds = this._quadPointIds;
    } else if (len === 0) {
      this._outerContour.pointIds = EMPTY_UINT16;
    } else {
      this._outerContour.pointIds = this._allIndices.subarray(start, end);
    }
    this._outerContour.vertexIds = outerVertexIds;

    if (!this._hasHoles) {
      this._profileResult.holes = EMPTY_CONTOURS;
      return this._profileResult;
    }

    const holeArrays = this._holesByProfile.get(profileId);
    if (!holeArrays || holeArrays.length === 0) {
      this._profileResult.holes = EMPTY_CONTOURS;
      return this._profileResult;
    }

    const holes: ShellContour[] = new Array(holeArrays.length);
    for (let h = 0; h < holeArrays.length; h++) {
      const holeIndices = holeArrays[h];
      holes[h] = {
        pointIds: holeIndices,
        vertexIds: this.indexContour(
          holeIndices,
          profileId,
          faceGroup,
          vertices,
          collectVertexIds,
        ),
      };
    }
    this._profileResult.holes = holes;
    return this._profileResult;
  }

  private indexOuterRange(
    rangeStart: number,
    len: number,
    profileId: number,
    faceGroup: number,
    vertices: ShellVertexIndexer,
    collectVertexIds: boolean,
  ): Uint16Array | undefined {
    let vertexIds: Uint16Array | undefined;
    if (collectVertexIds) {
      if (this._outerVertexIds.length < len) {
        let nextLen = this._outerVertexIds.length;
        while (nextLen < len) nextLen *= 2;
        this._outerVertexIds = new Uint16Array(nextLen);
      }
      vertexIds = this._outerVertexIds;
    }
    this.indexOuterRangeInto(
      rangeStart,
      len,
      profileId,
      faceGroup,
      vertices,
      vertexIds,
      0,
    );
    return vertexIds;
  }

  private indexOuterRangeInto(
    rangeStart: number,
    len: number,
    profileId: number,
    faceGroup: number,
    vertices: ShellVertexIndexer,
    vertexIds: DataBuffer | undefined,
    outOffset: number,
  ): void {
    const allIndices = this._allIndices;
    const faceNormals = this._faceNormals;
    const profileNormalOff = profileId * 3;
    const pnx = faceNormals[profileNormalOff];
    const pny = faceNormals[profileNormalOff + 1];
    const pnz = faceNormals[profileNormalOff + 2];

    const pointOffsets = this._pointOffsets;
    const adjNormals = this._adjNormals;
    const pointDomain = this._pointDomain;
    const pointState = this._pointNormalState;
    const smoothNormals = this._pointSmoothNormals;

    for (let index = 0; index < len; index++) {
      const pt = allIndices[rangeStart + index];
      let qx: number;
      let qy: number;
      let qz: number;
      let useHash = false;

      if (pt < pointDomain) {
        const state = pointState[pt];
        if (state === 1) {
          const sOff = pt * 3;
          qx = smoothNormals[sOff];
          qy = smoothNormals[sOff + 1];
          qz = smoothNormals[sOff + 2];
          if (pointOffsets[pt + 1] - pointOffsets[pt] > 16) useHash = true;
        } else if (state === -2) {
          // Sharp degree-2 crease: faceNormals are already unit-length.
          qx = (pnx * normalizationValue) | 0;
          qy = (pny * normalizationValue) | 0;
          qz = (pnz * normalizationValue) | 0;
        } else {
          const start = pointOffsets[pt];
          const end = pointOffsets[pt + 1];
          const deg = end - start;
          if (deg <= 1) {
            if (deg === 0) {
              qx = normalizationValue;
              qy = 0;
              qz = 0;
            } else {
              const a3 = start * 3;
              qx = (adjNormals[a3] * normalizationValue) | 0;
              qy = (adjNormals[a3 + 1] * normalizationValue) | 0;
              qz = (adjNormals[a3 + 2] * normalizationValue) | 0;
            }
          } else if (deg > 16) {
            useHash = true;
            const packed = this.getHighDegreeNormals(pt, start, end);
            let nx = 0;
            let ny = 0;
            let nz = 0;
            let exactFallback = false;
            for (let k = 0; k < packed.length; k += 7) {
              const dot =
                pnx * packed[k] + pny * packed[k + 1] + pnz * packed[k + 2];
              const margin = packed[k + 6];
              if (margin === 0) {
                if (dot <= FACE_THRESHOLD) continue;
              } else if (dot <= FACE_THRESHOLD - margin) {
                continue;
              } else if (dot <= FACE_THRESHOLD + margin) {
                exactFallback = true;
                break;
              }
              nx += packed[k + 3];
              ny += packed[k + 4];
              nz += packed[k + 5];
            }
            if (exactFallback) {
              nx = 0;
              ny = 0;
              nz = 0;
              const end3 = end * 3;
              for (let k3 = start * 3; k3 < end3; k3 += 3) {
                const fnx = adjNormals[k3];
                const fny = adjNormals[k3 + 1];
                const fnz = adjNormals[k3 + 2];
                if (pnx * fnx + pny * fny + pnz * fnz > FACE_THRESHOLD) {
                  nx += fnx;
                  ny += fny;
                  nz += fnz;
                }
              }
            }
            const inv = 1 / (Math.sqrt(nx * nx + ny * ny + nz * nz) || 1);
            qx = (nx * inv * normalizationValue) | 0;
            qy = (ny * inv * normalizationValue) | 0;
            qz = (nz * inv * normalizationValue) | 0;
          } else if (state === -1) {
            let nx = 0;
            let ny = 0;
            let nz = 0;
            const end3 = end * 3;
            for (let k3 = start * 3; k3 < end3; k3 += 3) {
              const fnx = adjNormals[k3];
              const fny = adjNormals[k3 + 1];
              const fnz = adjNormals[k3 + 2];
              if (pnx * fnx + pny * fny + pnz * fnz > FACE_THRESHOLD) {
                nx += fnx;
                ny += fny;
                nz += fnz;
              }
            }
            const inv = 1 / (Math.sqrt(nx * nx + ny * ny + nz * nz) || 1);
            qx = (nx * inv * normalizationValue) | 0;
            qy = (ny * inv * normalizationValue) | 0;
            qz = (nz * inv * normalizationValue) | 0;
          } else if (deg === 2) {
            const a0 = start * 3;
            const n0x = adjNormals[a0];
            const n0y = adjNormals[a0 + 1];
            const n0z = adjNormals[a0 + 2];
            const n1x = adjNormals[a0 + 3];
            const n1y = adjNormals[a0 + 4];
            const n1z = adjNormals[a0 + 5];
            if (n0x * n1x + n0y * n1y + n0z * n1z > FACE_THRESHOLD) {
              const nx = n0x + n1x;
              const ny = n0y + n1y;
              const nz = n0z + n1z;
              const inv = 1 / (Math.sqrt(nx * nx + ny * ny + nz * nz) || 1);
              qx = (nx * inv * normalizationValue) | 0;
              qy = (ny * inv * normalizationValue) | 0;
              qz = (nz * inv * normalizationValue) | 0;
              const sOff = pt * 3;
              smoothNormals[sOff] = qx;
              smoothNormals[sOff + 1] = qy;
              smoothNormals[sOff + 2] = qz;
              pointState[pt] = 1;
            } else {
              pointState[pt] = -2;
              qx = (pnx * normalizationValue) | 0;
              qy = (pny * normalizationValue) | 0;
              qz = (pnz * normalizationValue) | 0;
            }
          } else {
            // Single pass over contiguous adjNormals: test all-smooth and
            // accumulate current-profile normal simultaneously (no 2nd scan).
            const start3 = start * 3;
            const end3 = end * 3;
            const n0x = adjNormals[start3];
            const n0y = adjNormals[start3 + 1];
            const n0z = adjNormals[start3 + 2];
            let sx = n0x;
            let sy = n0y;
            let sz = n0z;
            let allSmooth = true;
            let nx = 0;
            let ny = 0;
            let nz = 0;
            if (pnx * n0x + pny * n0y + pnz * n0z > FACE_THRESHOLD) {
              nx = n0x;
              ny = n0y;
              nz = n0z;
            }
            for (let k3 = start3 + 3; k3 < end3; k3 += 3) {
              const fnx = adjNormals[k3];
              const fny = adjNormals[k3 + 1];
              const fnz = adjNormals[k3 + 2];
              if (allSmooth) {
                if (n0x * fnx + n0y * fny + n0z * fnz <= HALF_FACE_THRESHOLD) {
                  allSmooth = false;
                } else {
                  sx += fnx;
                  sy += fny;
                  sz += fnz;
                }
              }
              if (pnx * fnx + pny * fny + pnz * fnz > FACE_THRESHOLD) {
                nx += fnx;
                ny += fny;
                nz += fnz;
              }
            }
            if (allSmooth) {
              const inv = 1 / (Math.sqrt(sx * sx + sy * sy + sz * sz) || 1);
              qx = (sx * inv * normalizationValue) | 0;
              qy = (sy * inv * normalizationValue) | 0;
              qz = (sz * inv * normalizationValue) | 0;
              const sOff = pt * 3;
              smoothNormals[sOff] = qx;
              smoothNormals[sOff + 1] = qy;
              smoothNormals[sOff + 2] = qz;
              pointState[pt] = 1;
            } else {
              pointState[pt] = -1;
              const inv = 1 / (Math.sqrt(nx * nx + ny * ny + nz * nz) || 1);
              qx = (nx * inv * normalizationValue) | 0;
              qy = (ny * inv * normalizationValue) | 0;
              qz = (nz * inv * normalizationValue) | 0;
            }
          }
        }
      } else {
        qx = normalizationValue;
        qy = 0;
        qz = 0;
      }

      const vertexId = useHash
        ? vertices.add(pt, qx, qy, qz, profileId, faceGroup)
        : vertices.addDirect(pt, qx, qy, qz, profileId, faceGroup);
      if (vertexIds) vertexIds[outOffset + index] = vertexId;
    }
  }

  private indexContour(
    pointIds: Uint16Array | Uint32Array,
    profileId: number,
    faceGroup: number,
    vertices: ShellVertexIndexer,
    collectVertexIds: boolean,
  ): Uint16Array | undefined {
    const len = pointIds.length;
    const vertexIds = collectVertexIds ? new Uint16Array(len) : undefined;

    const faceNormals = this._faceNormals;
    const profileNormalOff = profileId * 3;
    const pnx = faceNormals[profileNormalOff];
    const pny = faceNormals[profileNormalOff + 1];
    const pnz = faceNormals[profileNormalOff + 2];

    const pointOffsets = this._pointOffsets;
    const adjNormals = this._adjNormals;
    const pointDomain = this._pointDomain;

    for (let index = 0; index < len; index++) {
      const pt = pointIds[index];
      let nx = 0;
      let ny = 0;
      let nz = 0;

      const start = pt < pointDomain ? pointOffsets[pt] : 0;
      const end = pt < pointDomain ? pointOffsets[pt + 1] : 0;
      const deg = end - start;

      if (deg === 0) {
        nx = 1;
      } else if (deg === 1) {
        const a3 = start * 3;
        nx = adjNormals[a3];
        ny = adjNormals[a3 + 1];
        nz = adjNormals[a3 + 2];
      } else if (deg > 16) {
        const packed = this.getHighDegreeNormals(pt, start, end);
        let exactFallback = false;
        for (let k = 0; k < packed.length; k += 7) {
          const dot =
            pnx * packed[k] + pny * packed[k + 1] + pnz * packed[k + 2];
          const margin = packed[k + 6];
          if (margin === 0) {
            if (dot <= FACE_THRESHOLD) continue;
          } else if (dot <= FACE_THRESHOLD - margin) {
            continue;
          } else if (dot <= FACE_THRESHOLD + margin) {
            exactFallback = true;
            break;
          }
          nx += packed[k + 3];
          ny += packed[k + 4];
          nz += packed[k + 5];
        }
        if (exactFallback) {
          nx = 0;
          ny = 0;
          nz = 0;
          const end3 = end * 3;
          for (let k3 = start * 3; k3 < end3; k3 += 3) {
            const fnx = adjNormals[k3];
            const fny = adjNormals[k3 + 1];
            const fnz = adjNormals[k3 + 2];
            if (pnx * fnx + pny * fny + pnz * fnz > FACE_THRESHOLD) {
              nx += fnx;
              ny += fny;
              nz += fnz;
            }
          }
        }
      } else {
        const end3 = end * 3;
        for (let k3 = start * 3; k3 < end3; k3 += 3) {
          const fnx = adjNormals[k3];
          const fny = adjNormals[k3 + 1];
          const fnz = adjNormals[k3 + 2];
          if (pnx * fnx + pny * fny + pnz * fnz <= FACE_THRESHOLD) continue;
          nx += fnx;
          ny += fny;
          nz += fnz;
        }
      }

      const inv = 1 / (Math.sqrt(nx * nx + ny * ny + nz * nz) || 1);
      const qx = (nx * inv * normalizationValue) | 0;
      const qy = (ny * inv * normalizationValue) | 0;
      const qz = (nz * inv * normalizationValue) | 0;

      const vertexId =
        deg > 16
          ? vertices.add(pt, qx, qy, qz, profileId, faceGroup)
          : vertices.addDirect(pt, qx, qy, qz, profileId, faceGroup);
      if (vertexIds) vertexIds[index] = vertexId;
    }

    return vertexIds;
  }

  private getHighDegreeNormals(
    pt: number,
    start: number,
    end: number,
  ): Float64Array {
    let packed = this._highDegNormals.get(pt);
    if (packed) return packed;

    const adjNormals = this._adjNormals;
    // Bucket near-identical normals (1/1024 resolution, < 0.06 deg) in O(D)
    // while keeping the exact summed vector and certified max deviation margin
    // per bucket. Any query whose dot product falls inside FACE_THRESHOLD +/- margin
    // falls back to an exact per-face scan, preserving exact crease boundaries.
    const binMap = this._highDegBinMap;
    binMap.clear();
    const entries: number[] = [];
    const end3 = end * 3;
    for (let k3 = start * 3; k3 < end3; k3 += 3) {
      const fnx = adjNormals[k3];
      const fny = adjNormals[k3 + 1];
      const fnz = adjNormals[k3 + 2];
      const bx = Math.round(fnx * 1024) + 1024;
      const by = Math.round(fny * 1024) + 1024;
      const bz = Math.round(fnz * 1024) + 1024;
      // 12 bits per axis fits safely inside a 36-bit exact JS integer (<= 2^53).
      const key = bx * 16777216 + by * 4096 + bz;
      const existing = binMap.get(key);
      if (existing !== undefined) {
        const dx = fnx - entries[existing];
        const dy = fny - entries[existing + 1];
        const dz = fnz - entries[existing + 2];
        const distSq = dx * dx + dy * dy + dz * dz;
        if (distSq > entries[existing + 6]) {
          entries[existing + 6] = distSq;
        }
        entries[existing + 3] += fnx;
        entries[existing + 4] += fny;
        entries[existing + 5] += fnz;
      } else {
        binMap.set(key, entries.length);
        entries.push(fnx, fny, fnz, fnx, fny, fnz, 0);
      }
    }
    for (let k = 6; k < entries.length; k += 7) {
      const maxDistSq = entries[k];
      entries[k] = maxDistSq > 0 ? Math.sqrt(maxDistSq) * 1.0001 + 1e-6 : 0;
    }
    packed = Float64Array.from(entries);
    this._highDegNormals.set(pt, packed);
    if (packed.length === 7) {
      const sx = packed[3];
      const sy = packed[4];
      const sz = packed[5];
      const inv = 1 / (Math.sqrt(sx * sx + sy * sy + sz * sz) || 1);
      const sOff = pt * 3;
      this._pointSmoothNormals[sOff] = (sx * inv * normalizationValue) | 0;
      this._pointSmoothNormals[sOff + 1] = (sy * inv * normalizationValue) | 0;
      this._pointSmoothNormals[sOff + 2] = (sz * inv * normalizationValue) | 0;
      this._pointNormalState[pt] = 1;
    } else {
      this._pointNormalState[pt] = -1;
    }
    return packed;
  }

  private growAllIndices(minLength: number): Uint32Array {
    let nextLen = this._allIndices.length;
    while (nextLen < minLength) nextLen *= 2;
    const grown = new Uint32Array(nextLen);
    grown.set(this._allIndices);
    this._allIndices = grown;
    return grown;
  }

  private ensurePointCapacity(domain: number) {
    if (this._pointCounts.length < domain) {
      let nextLen = this._pointCounts.length;
      while (nextLen < domain) nextLen *= 2;
      this._pointCounts = new Int32Array(nextLen);
      this._pointCursor = new Int32Array(nextLen);
      this._pointNormalState = new Int8Array(nextLen);
      this._pointSmoothNormals = new Int16Array(nextLen * 3);
    }
    if (this._pointOffsets.length < domain + 1) {
      let nextLen = this._pointOffsets.length;
      while (nextLen < domain + 1) nextLen *= 2;
      this._pointOffsets = new Int32Array(nextLen);
    }
  }
}
