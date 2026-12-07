import * as THREE from "three";
import { VirtualBoxController } from "./virtual-box-controller";

export class VirtualBoxStructure {
  private readonly _boxes: VirtualBoxController;
  private _nodeBoxes!: Float64Array;
  private _nodeData!: Int32Array;
  private _nodeCount = 0;
  private readonly _tempBox = new THREE.Box3();
  private _planeData = new Float64Array(48);

  constructor(boxes: VirtualBoxController) {
    this._boxes = boxes;
    this.initData();
  }

  collideFrustum(
    bounds: THREE.Plane[],
    frustum: THREE.Frustum,
    fullyIncluded = false,
  ): number[] {
    const planeCount = this.packPlanes(frustum.planes, bounds);
    const result: number[] = [];
    this.traversePlanes(planeCount, (data, includes) => {
      if (!fullyIncluded || includes) {
        result.push(data);
      }
    });
    return result;
  }

  /**
   * Fills `mask` with 1 for every sample whose box is fully outside the
   * frustum (plus optional clipping planes) and 0 for every candidate.
   * Allocation-free variant of {@link collideFrustum} for the per-view
   * culling pass.
   */
  fillOutsideFrustumMask(
    bounds: THREE.Plane[],
    frustum: THREE.Frustum,
    mask: Uint8Array,
  ) {
    mask.fill(1);
    const planeCount = this.packPlanes(frustum.planes, bounds);
    const nodeCount = this._nodeCount;
    const nodeBoxes = this._nodeBoxes;
    const nodeData = this._nodeData;
    const planes = this._planeData;
    const planeEnd = planeCount * 4;

    let pos = 0;
    while (pos < nodeCount) {
      const off = pos * 6;
      const minX = nodeBoxes[off];
      const minY = nodeBoxes[off + 1];
      const minZ = nodeBoxes[off + 2];
      const maxX = nodeBoxes[off + 3];
      const maxY = nodeBoxes[off + 4];
      const maxZ = nodeBoxes[off + 5];

      let includes = true;
      let collides = true;
      for (let p = 0; p < planeEnd; p += 4) {
        const nx = planes[p];
        const ny = planes[p + 1];
        const nz = planes[p + 2];
        const c = planes[p + 3];

        // Nearest corner (included test): if < 0, not fully included.
        if (includes) {
          const ix = nx >= 0 ? minX : maxX;
          const iy = ny >= 0 ? minY : maxY;
          const iz = nz >= 0 ? minZ : maxZ;
          if (nx * ix + ny * iy + nz * iz + c < 0) {
            includes = false;
          }
        }
        // Farthest corner (collides test): if < 0, fully outside.
        const cx = nx >= 0 ? maxX : minX;
        const cy = ny >= 0 ? maxY : minY;
        const cz = nz >= 0 ? maxZ : minZ;
        if (nx * cx + ny * cy + nz * cz + c < 0) {
          collides = false;
          break;
        }
      }

      const data = nodeData[pos];
      if (data >= 0) {
        if (collides) mask[data] = 0;
        pos++;
      } else if (!collides) {
        pos += -data;
      } else if (includes) {
        const end = pos + -data;
        for (pos++; pos < end; pos++) {
          const leaf = nodeData[pos];
          if (leaf >= 0) mask[leaf] = 0;
        }
      } else {
        pos++;
      }
    }
  }

  collideRay(bounds: THREE.Plane[], beam: THREE.Ray): number[] {
    const result: number[] = [];
    const nodeCount = this._nodeCount;
    const nodeBoxes = this._nodeBoxes;
    const nodeData = this._nodeData;
    const hasBounds = bounds && bounds.length > 0;
    const boundPlanesEnd = hasBounds ? this.packPlanes([], bounds) * 4 : 0;
    const planes = this._planeData;
    const tempBox = this._tempBox;

    let pos = 0;
    while (pos < nodeCount) {
      const off = pos * 6;
      tempBox.min.x = nodeBoxes[off];
      tempBox.min.y = nodeBoxes[off + 1];
      tempBox.min.z = nodeBoxes[off + 2];
      tempBox.max.x = nodeBoxes[off + 3];
      tempBox.max.y = nodeBoxes[off + 4];
      tempBox.max.z = nodeBoxes[off + 5];

      const collides = beam.intersectsBox(tempBox);
      const data = nodeData[pos];
      if (data >= 0) {
        if (collides) {
          let seen = true;
          if (hasBounds) {
            for (let p = 0; p < boundPlanesEnd; p += 4) {
              const nx = planes[p];
              const ny = planes[p + 1];
              const nz = planes[p + 2];
              const cx = nx >= 0 ? tempBox.max.x : tempBox.min.x;
              const cy = ny >= 0 ? tempBox.max.y : tempBox.min.y;
              const cz = nz >= 0 ? tempBox.max.z : tempBox.min.z;
              if (nx * cx + ny * cy + nz * cz + planes[p + 3] < 0) {
                seen = false;
                break;
              }
            }
          }
          if (seen) result.push(data);
        }
        pos++;
      } else if (collides) {
        pos++;
      } else {
        pos += -data;
      }
    }
    return result;
  }

  private packPlanes(
    frustumPlanes: THREE.Plane[],
    clippingPlanes: THREE.Plane[],
  ): number {
    const count = frustumPlanes.length + (clippingPlanes?.length ?? 0);
    if (this._planeData.length < count * 4) {
      this._planeData = new Float64Array(count * 4);
    }
    const out = this._planeData;
    let o = 0;
    for (let i = 0; i < frustumPlanes.length; i++) {
      const pl = frustumPlanes[i];
      out[o++] = pl.normal.x;
      out[o++] = pl.normal.y;
      out[o++] = pl.normal.z;
      out[o++] = pl.constant;
    }
    if (clippingPlanes) {
      for (let i = 0; i < clippingPlanes.length; i++) {
        const pl = clippingPlanes[i];
        out[o++] = pl.normal.x;
        out[o++] = pl.normal.y;
        out[o++] = pl.normal.z;
        out[o++] = pl.constant;
      }
    }
    return count;
  }

  private traversePlanes(
    planeCount: number,
    onLeaf: (data: number, includes: boolean) => void,
  ) {
    const nodeCount = this._nodeCount;
    const nodeBoxes = this._nodeBoxes;
    const nodeData = this._nodeData;
    const planes = this._planeData;
    const planeEnd = planeCount * 4;

    let pos = 0;
    while (pos < nodeCount) {
      const off = pos * 6;
      const minX = nodeBoxes[off];
      const minY = nodeBoxes[off + 1];
      const minZ = nodeBoxes[off + 2];
      const maxX = nodeBoxes[off + 3];
      const maxY = nodeBoxes[off + 4];
      const maxZ = nodeBoxes[off + 5];

      let includes = true;
      let collides = true;
      for (let p = 0; p < planeEnd; p += 4) {
        const nx = planes[p];
        const ny = planes[p + 1];
        const nz = planes[p + 2];
        const c = planes[p + 3];

        if (includes) {
          const ix = nx >= 0 ? minX : maxX;
          const iy = ny >= 0 ? minY : maxY;
          const iz = nz >= 0 ? minZ : maxZ;
          if (nx * ix + ny * iy + nz * iz + c < 0) {
            includes = false;
          }
        }
        const cx = nx >= 0 ? maxX : minX;
        const cy = ny >= 0 ? maxY : minY;
        const cz = nz >= 0 ? maxZ : minZ;
        if (nx * cx + ny * cy + nz * cz + c < 0) {
          collides = false;
          break;
        }
      }

      const data = nodeData[pos];
      if (data >= 0) {
        if (collides) onLeaf(data, includes);
        pos++;
      } else if (!collides) {
        pos += -data;
      } else if (includes) {
        const end = pos + -data;
        for (pos++; pos < end; pos++) {
          const leaf = nodeData[pos];
          if (leaf >= 0) onLeaf(leaf, true);
        }
      } else {
        pos++;
      }
    }
  }

  private initData() {
    const count = this._boxes.getCount();
    const pointsAmount = count * 2 - 1;
    this._nodeCount = pointsAmount;
    const nodeBoxes = new Float64Array(pointsAmount * 6);
    const nodeData = new Int32Array(pointsAmount);
    this._nodeBoxes = nodeBoxes;
    this._nodeData = nodeData;

    const sampleBoxes = this._boxes.boxesArray;
    const pointBuffer = new Uint32Array(count);
    const centers = new Float64Array(count * 3);
    for (let i = 0; i < count; i++) {
      pointBuffer[i] = i;
      const bOff = i * 6;
      const cOff = i * 3;
      centers[cOff] = (sampleBoxes[bOff] + sampleBoxes[bOff + 3]) * 0.5;
      centers[cOff + 1] = (sampleBoxes[bOff + 1] + sampleBoxes[bOff + 4]) * 0.5;
      centers[cOff + 2] = (sampleBoxes[bOff + 2] + sampleBoxes[bOff + 5]) * 0.5;
    }

    const build = (b: number, a: number, pos: number): number => {
      const distance = a - b;
      if (distance === 1) {
        const sampleId = pointBuffer[b];
        const sOff = sampleId * 6;
        const nOff = pos * 6;
        nodeBoxes[nOff] = sampleBoxes[sOff];
        nodeBoxes[nOff + 1] = sampleBoxes[sOff + 1];
        nodeBoxes[nOff + 2] = sampleBoxes[sOff + 2];
        nodeBoxes[nOff + 3] = sampleBoxes[sOff + 3];
        nodeBoxes[nOff + 4] = sampleBoxes[sOff + 4];
        nodeBoxes[nOff + 5] = sampleBoxes[sOff + 5];
        nodeData[pos] = sampleId;
        return 1;
      }
      if (distance === 2) {
        const s1 = pointBuffer[b];
        const s2 = pointBuffer[b + 1];
        const s1Off = s1 * 6;
        const s2Off = s2 * 6;
        const n1Off = (pos + 1) * 6;
        const n2Off = (pos + 2) * 6;
        const nOff = pos * 6;

        const minX1 = sampleBoxes[s1Off];
        const minY1 = sampleBoxes[s1Off + 1];
        const minZ1 = sampleBoxes[s1Off + 2];
        const maxX1 = sampleBoxes[s1Off + 3];
        const maxY1 = sampleBoxes[s1Off + 4];
        const maxZ1 = sampleBoxes[s1Off + 5];

        const minX2 = sampleBoxes[s2Off];
        const minY2 = sampleBoxes[s2Off + 1];
        const minZ2 = sampleBoxes[s2Off + 2];
        const maxX2 = sampleBoxes[s2Off + 3];
        const maxY2 = sampleBoxes[s2Off + 4];
        const maxZ2 = sampleBoxes[s2Off + 5];

        nodeBoxes[n1Off] = minX1;
        nodeBoxes[n1Off + 1] = minY1;
        nodeBoxes[n1Off + 2] = minZ1;
        nodeBoxes[n1Off + 3] = maxX1;
        nodeBoxes[n1Off + 4] = maxY1;
        nodeBoxes[n1Off + 5] = maxZ1;
        nodeData[pos + 1] = s1;

        nodeBoxes[n2Off] = minX2;
        nodeBoxes[n2Off + 1] = minY2;
        nodeBoxes[n2Off + 2] = minZ2;
        nodeBoxes[n2Off + 3] = maxX2;
        nodeBoxes[n2Off + 4] = maxY2;
        nodeBoxes[n2Off + 5] = maxZ2;
        nodeData[pos + 2] = s2;

        nodeBoxes[nOff] = minX1 < minX2 ? minX1 : minX2;
        nodeBoxes[nOff + 1] = minY1 < minY2 ? minY1 : minY2;
        nodeBoxes[nOff + 2] = minZ1 < minZ2 ? minZ1 : minZ2;
        nodeBoxes[nOff + 3] = maxX1 > maxX2 ? maxX1 : maxX2;
        nodeBoxes[nOff + 4] = maxY1 > maxY2 ? maxY1 : maxY2;
        nodeBoxes[nOff + 5] = maxZ1 > maxZ2 ? maxZ1 : maxZ2;
        nodeData[pos] = -3;
        return 3;
      }

      // Compute mean and variance of centers over [b, a).
      let sumX = 0;
      let sumY = 0;
      let sumZ = 0;
      for (let i = b; i < a; i++) {
        const cOff = pointBuffer[i] * 3;
        sumX += centers[cOff];
        sumY += centers[cOff + 1];
        sumZ += centers[cOff + 2];
      }
      const invN = 1 / distance;
      const avgX = sumX * invN;
      const avgY = sumY * invN;
      const avgZ = sumZ * invN;

      let varX = 0;
      let varY = 0;
      let varZ = 0;
      for (let i = b; i < a; i++) {
        const cOff = pointBuffer[i] * 3;
        const dx = centers[cOff] - avgX;
        const dy = centers[cOff + 1] - avgY;
        const dz = centers[cOff + 2] - avgZ;
        varX += dx * dx;
        varY += dy * dy;
        varZ += dz * dz;
      }

      let axis: number;
      let threshold: number;
      if (varX > varY) {
        if (varX > varZ) {
          axis = 0;
          threshold = avgX;
        } else {
          axis = 2;
          threshold = avgZ;
        }
      } else if (varY > varZ) {
        axis = 1;
        threshold = avgY;
      } else {
        axis = 2;
        threshold = avgZ;
      }

      let frontier = b;
      for (let i = b; i < a; i++) {
        const id = pointBuffer[i];
        if (centers[id * 3 + axis] > threshold) {
          pointBuffer[i] = pointBuffer[frontier];
          pointBuffer[frontier] = id;
          frontier++;
        }
      }

      const factor = distance / 3;
      if (frontier <= b + factor || frontier >= a - 1 - factor) {
        frontier = Math.round((b + a) * 0.5);
      }

      const leftPos = pos + 1;
      const size1 = build(b, frontier, leftPos);
      const rightPos = leftPos + size1;
      const size2 = build(frontier, a, rightPos);

      const nOff = pos * 6;
      const lOff = leftPos * 6;
      const rOff = rightPos * 6;
      nodeBoxes[nOff] =
        nodeBoxes[lOff] < nodeBoxes[rOff] ? nodeBoxes[lOff] : nodeBoxes[rOff];
      nodeBoxes[nOff + 1] =
        nodeBoxes[lOff + 1] < nodeBoxes[rOff + 1]
          ? nodeBoxes[lOff + 1]
          : nodeBoxes[rOff + 1];
      nodeBoxes[nOff + 2] =
        nodeBoxes[lOff + 2] < nodeBoxes[rOff + 2]
          ? nodeBoxes[lOff + 2]
          : nodeBoxes[rOff + 2];
      nodeBoxes[nOff + 3] =
        nodeBoxes[lOff + 3] > nodeBoxes[rOff + 3]
          ? nodeBoxes[lOff + 3]
          : nodeBoxes[rOff + 3];
      nodeBoxes[nOff + 4] =
        nodeBoxes[lOff + 4] > nodeBoxes[rOff + 4]
          ? nodeBoxes[lOff + 4]
          : nodeBoxes[rOff + 4];
      nodeBoxes[nOff + 5] =
        nodeBoxes[lOff + 5] > nodeBoxes[rOff + 5]
          ? nodeBoxes[lOff + 5]
          : nodeBoxes[rOff + 5];

      const totalSize = size1 + size2 + 1;
      nodeData[pos] = -totalSize;
      return totalSize;
    };

    build(0, count, 0);
  }
}
