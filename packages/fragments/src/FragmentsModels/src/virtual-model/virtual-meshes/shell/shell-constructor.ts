import * as THREE from "three";
import { Shell } from "../../../../../Schema";
import { FaceUtils } from "../../../utils";
// @ts-ignore earcut is a local callback-based fork.
import { earcut } from "../../../utils/geometry/earcut";
import { AnyTileData, TileData } from "../types";
import {
  ShellChunkBoundary,
  ShellContour,
  ShellTopology,
  ShellTopologyProfile,
  ShellVertexIndexer,
} from "./shell-topology";
import { ShellUtils } from "./shell-utils";

const EMPTY_FLOAT32 = new Float32Array(0);

export class ShellConstructor {
  private readonly _topology = new ShellTopology();
  private readonly _vertices = new ShellVertexIndexer();
  private readonly _chunkBoundary = new ShellChunkBoundary();
  private readonly _polygonNormal = new THREE.Vector3();
  private readonly _rawFaceColors = new Map<number, number>();
  private _faceIdPerProfile = new Uint32Array(256);
  private _polyPositions = new Float32Array(256 * 3);
  private _polyVertexIds = new Uint16Array(256);
  private readonly _holeStarts: number[] = [];
  private _tileData!: TileData;
  private _tileIndex = 0;
  private _indexOffset = 0;

  construct(shell: Shell, meshData: TileData | TileData[]) {
    this._topology.setup(shell);
    this._vertices.ensurePointCapacity(this._topology.pointDomain);
    this.getFaceIds(shell);
    this._tileIndex = 0;
    this.startBuffer(meshData);

    const points =
      shell.pointsLength() > 0 ? ShellUtils.getBuffer(shell) : EMPTY_FLOAT32;
    const count = ShellUtils.getProfilesLength(shell);
    const hasHoles = this._topology.hasHoles;
    for (let profileId = 0; profileId < count; profileId++) {
      const profileStartVertexCount = this._vertices.size;
      if (!hasHoles && this._topology.getProfileLength(profileId) === 3) {
        const indices = this._tileData.indexBuffer!;
        const off = this._indexOffset;
        this._topology.indexTriangleInto(
          profileId,
          this._vertices,
          indices,
          off,
        );
        if (
          this._chunkBoundary.shouldStartNewChunk(
            profileStartVertexCount,
            this._vertices.size,
          )
        ) {
          this._vertices.rollback(profileStartVertexCount);
          this.finishBuffer(points);
          this._tileIndex++;
          this.startBuffer(meshData);
          this._topology.indexTriangleInto(
            profileId,
            this._vertices,
            this._tileData.indexBuffer!,
            this._indexOffset,
          );
          this._chunkBoundary.assertProfileFits(this._vertices.size);
          this._indexOffset += 3;
        } else {
          this._indexOffset = off + 3;
        }
        continue;
      }

      let profile = this._topology.get(profileId, this._vertices, true);
      if (
        this._chunkBoundary.shouldStartNewChunk(
          profileStartVertexCount,
          this._vertices.size,
        )
      ) {
        this._vertices.rollback(profileStartVertexCount);
        this.finishBuffer(points);
        this._tileIndex++;
        this.startBuffer(meshData);
        profile = this._topology.get(profileId, this._vertices, true);
        this._chunkBoundary.assertProfileFits(this._vertices.size);
      }
      this.constructProfile(profile, points);
    }

    this.finishBuffer(points);
    this._tileData = undefined as any;
  }

  private constructProfile(
    profile: ShellTopologyProfile,
    points: Float32Array,
  ) {
    const hasHoles = profile.holes.length > 0;
    const outerPointIds = profile.outer.pointIds;
    const outerVertexIds = profile.outer.vertexIds!;
    if (outerPointIds.length === 3 && !hasHoles) {
      const indices = this._tileData.indexBuffer!;
      const off = this._indexOffset;
      indices[off] = outerVertexIds[0];
      indices[off + 1] = outerVertexIds[1];
      indices[off + 2] = outerVertexIds[2];
      this._indexOffset = off + 3;
      return;
    }

    if (
      outerPointIds.length === 4 &&
      !hasHoles &&
      this.isConvexQuad(outerPointIds, points)
    ) {
      const indices = this._tileData.indexBuffer!;
      const off = this._indexOffset;
      const v0 = outerVertexIds[0];
      const v1 = outerVertexIds[1];
      const v2 = outerVertexIds[2];
      const v3 = outerVertexIds[3];
      indices[off] = v0;
      indices[off + 1] = v1;
      indices[off + 2] = v3;
      indices[off + 3] = v3;
      indices[off + 4] = v1;
      indices[off + 5] = v2;
      this._indexOffset = off + 6;
      return;
    }

    this.constructPolygon(profile, points);
  }

  private constructPolygon(
    profile: ShellTopologyProfile,
    points: Float32Array,
  ) {
    let pointCount = profile.outer.pointIds.length;
    for (let h = 0; h < profile.holes.length; h++) {
      pointCount += profile.holes[h].pointIds.length;
    }

    if (this._polyPositions.length < pointCount * 3) {
      let nextLen = this._polyPositions.length;
      while (nextLen < pointCount * 3) nextLen *= 2;
      this._polyPositions = new Float32Array(nextLen);
    }
    if (this._polyVertexIds.length < pointCount) {
      let nextLen = this._polyVertexIds.length;
      while (nextLen < pointCount) nextLen *= 2;
      this._polyVertexIds = new Uint16Array(nextLen);
    }

    const positions = this._polyPositions.subarray(0, pointCount * 3);
    const vertexIds = this._polyVertexIds;
    let pointOffset = 0;
    const copyContour = (contour: ShellContour) => {
      const contourPointIds = contour.pointIds;
      const contourVertexIds = contour.vertexIds!;
      for (let index = 0; index < contourPointIds.length; index++) {
        const sourceOffset = contourPointIds[index] * 3;
        const targetOffset = pointOffset * 3;
        positions[targetOffset] = points[sourceOffset];
        positions[targetOffset + 1] = points[sourceOffset + 1];
        positions[targetOffset + 2] = points[sourceOffset + 2];
        vertexIds[pointOffset] = contourVertexIds[index];
        pointOffset++;
      }
    };

    copyContour(profile.outer);
    const holeStarts = this._holeStarts;
    holeStarts.length = 0;
    let holeOffset = profile.outer.pointIds.length;
    for (let h = 0; h < profile.holes.length; h++) {
      const hole = profile.holes[h];
      copyContour(hole);
      holeStarts.push(holeOffset);
      holeOffset += hole.pointIds.length;
    }

    this.computePolygonNormal(positions, profile.outer.pointIds.length);
    const dimensions = FaceUtils.getEarcutDimensions(this._polygonNormal);
    const indices = this._tileData.indexBuffer!;
    earcut(
      positions,
      holeStarts.length > 0 ? holeStarts : undefined,
      3,
      dimensions[0],
      dimensions[1],
      (first: number, second: number, third: number) => {
        const off = this._indexOffset;
        indices[off] = vertexIds[first];
        indices[off + 1] = vertexIds[second];
        indices[off + 2] = vertexIds[third];
        this._indexOffset = off + 3;
      },
    );
  }

  private computePolygonNormal(positions: Float32Array, count: number) {
    let nx = 0;
    let ny = 0;
    let nz = 0;
    for (let index = 0; index < count; index++) {
      const next = index + 1 < count ? index + 1 : 0;
      const currentOffset = index * 3;
      const nextOffset = next * 3;
      const x1 = positions[currentOffset];
      const x2 = positions[nextOffset];
      const y1 = positions[currentOffset + 1];
      const y2 = positions[nextOffset + 1];
      const z1 = positions[currentOffset + 2];
      const z2 = positions[nextOffset + 2];
      nx += (y1 - y2) * (z1 + z2);
      ny += (z1 - z2) * (x1 + x2);
      nz += (x1 - x2) * (y1 + y2);
    }
    this._polygonNormal.set(nx, ny, nz).normalize();
  }

  private isConvexQuad(
    pointIds: Uint16Array | Uint32Array,
    points: Float32Array,
  ) {
    const o0 = pointIds[0] * 3;
    const o1 = pointIds[1] * 3;
    const o2 = pointIds[2] * 3;
    const o3 = pointIds[3] * 3;
    const x0 = points[o0];
    const y0 = points[o0 + 1];
    const z0 = points[o0 + 2];

    const ax = points[o1] - x0;
    const ay = points[o1 + 1] - y0;
    const az = points[o1 + 2] - z0;

    const bx = points[o2] - x0;
    const by = points[o2 + 1] - y0;
    const bz = points[o2 + 2] - z0;

    const cx = points[o3] - x0;
    const cy = points[o3 + 1] - y0;
    const cz = points[o3 + 2] - z0;

    const cax = ay * bz - az * by;
    const cay = az * bx - ax * bz;
    const caz = ax * by - ay * bx;

    const cbx = by * cz - bz * cy;
    const cby = bz * cx - bx * cz;
    const cbz = bx * cy - by * cx;

    return cax * cbx + cay * cby + caz * cbz > 0;
  }

  private startBuffer(bufferGeometries: AnyTileData) {
    if (Array.isArray(bufferGeometries)) {
      this._tileData = bufferGeometries[this._tileIndex];
    } else {
      this._tileData = bufferGeometries;
    }
    this._tileData.indexBuffer = new Uint16Array(this._tileData.indexCount!);
    this._vertices.reset();
    this._indexOffset = 0;
  }

  private finishBuffer(points: Float32Array) {
    const vertexCount = this._vertices.size;
    const attrCount = vertexCount * 3;
    this._tileData.positionCount = attrCount;
    this._tileData.normalCount = attrCount;
    this._tileData.exactCount = true;

    const positions = new Float32Array(attrCount);
    const normals = new Int16Array(attrCount);
    const faceIds = new Uint32Array(vertexCount);
    this._tileData.positionBuffer = positions;
    this._tileData.normalBuffer = normals;
    this._tileData.faceIdBuffer = faceIds;

    const vPointIds = this._vertices.pointIds;
    const vNormalX = this._vertices.normalX;
    const vNormalY = this._vertices.normalY;
    const vNormalZ = this._vertices.normalZ;
    const vProfileIds = this._vertices.profileIds;
    const faceIdPerProfile = this._faceIdPerProfile;

    for (let index = 0; index < vertexCount; index++) {
      const sourceOffset = vPointIds[index] * 3;
      const targetOffset = index * 3;
      positions[targetOffset] = points[sourceOffset];
      positions[targetOffset + 1] = points[sourceOffset + 1];
      positions[targetOffset + 2] = points[sourceOffset + 2];
      normals[targetOffset] = vNormalX[index];
      normals[targetOffset + 1] = vNormalY[index];
      normals[targetOffset + 2] = vNormalZ[index];
      faceIds[index] = faceIdPerProfile[vProfileIds[index]];
    }
  }

  private getNextFaceId() {
    const maxUint32 = 4294967295;
    return (Math.random() * maxUint32) >>> 0;
  }

  private getFaceIds(shell: Shell) {
    const faceIds = shell.profilesFaceIdsArray();
    const count =
      faceIds && faceIds.length > 0
        ? faceIds.length
        : ShellUtils.getProfilesLength(shell);
    if (this._faceIdPerProfile.length < count) {
      let nextLen = this._faceIdPerProfile.length;
      while (nextLen < count) nextLen *= 2;
      this._faceIdPerProfile = new Uint32Array(nextLen);
    }
    const faceIdPerProfile = this._faceIdPerProfile;

    if (faceIds && faceIds.length > 0) {
      const colors = this._rawFaceColors;
      colors.clear();
      for (let profileId = 0; profileId < faceIds.length; profileId++) {
        const rawFaceId = faceIds[profileId];
        let color = colors.get(rawFaceId);
        if (color === undefined) {
          color = this.getNextFaceId();
          colors.set(rawFaceId, color);
        }
        faceIdPerProfile[profileId] = color;
      }
      return;
    }

    for (let profileId = 0; profileId < count; profileId++) {
      faceIdPerProfile[profileId] = this.getNextFaceId();
    }
  }
}
