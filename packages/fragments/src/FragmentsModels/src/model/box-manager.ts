import * as THREE from "three";
import { MultiThreadingRequestClass } from "./model-types";
import { FragmentsModel } from "./fragments-model";

function isIdentityMatrix(m: THREE.Matrix4): boolean {
  const e = m.elements;
  return (
    e[0] === 1 && e[1] === 0 && e[2] === 0 && e[3] === 0 &&
    e[4] === 0 && e[5] === 1 && e[6] === 0 && e[7] === 0 &&
    e[8] === 0 && e[9] === 0 && e[10] === 1 && e[11] === 0 &&
    e[12] === 0 && e[13] === 0 && e[14] === 0 && e[15] === 1
  );
}

function transformFlatBoxesInPlace(
  flatBoxes: Float64Array,
  matrix: THREE.Matrix4,
): void {
  if (flatBoxes.length === 0 || isIdentityMatrix(matrix)) return;
  const e = matrix.elements;
  const isAffine = e[3] === 0 && e[7] === 0 && e[11] === 0 && e[15] === 1;
  if (isAffine) {
    const m00 = e[0], m01 = e[4], m02 = e[8], m03 = e[12];
    const m10 = e[1], m11 = e[5], m12 = e[9], m13 = e[13];
    const m20 = e[2], m21 = e[6], m22 = e[10], m23 = e[14];
    for (let i = 0; i < flatBoxes.length; i += 6) {
      const minX = flatBoxes[i];
      const minY = flatBoxes[i + 1];
      const minZ = flatBoxes[i + 2];
      const maxX = flatBoxes[i + 3];
      const maxY = flatBoxes[i + 4];
      const maxZ = flatBoxes[i + 5];
      if (minX > maxX || minY > maxY || minZ > maxZ) continue;
      const x0a = m00 * minX, x0b = m00 * maxX;
      const x1a = m01 * minY, x1b = m01 * maxY;
      const x2a = m02 * minZ, x2b = m02 * maxZ;
      flatBoxes[i] = m03 + (x0a < x0b ? x0a : x0b) + (x1a < x1b ? x1a : x1b) + (x2a < x2b ? x2a : x2b);
      flatBoxes[i + 3] = m03 + (x0a > x0b ? x0a : x0b) + (x1a > x1b ? x1a : x1b) + (x2a > x2b ? x2a : x2b);

      const y0a = m10 * minX, y0b = m10 * maxX;
      const y1a = m11 * minY, y1b = m11 * maxY;
      const y2a = m12 * minZ, y2b = m12 * maxZ;
      flatBoxes[i + 1] = m13 + (y0a < y0b ? y0a : y0b) + (y1a < y1b ? y1a : y1b) + (y2a < y2b ? y2a : y2b);
      flatBoxes[i + 4] = m13 + (y0a > y0b ? y0a : y0b) + (y1a > y1b ? y1a : y1b) + (y2a > y2b ? y2a : y2b);

      const z0a = m20 * minX, z0b = m20 * maxX;
      const z1a = m21 * minY, z1b = m21 * maxY;
      const z2a = m22 * minZ, z2b = m22 * maxZ;
      flatBoxes[i + 2] = m23 + (z0a < z0b ? z0a : z0b) + (z1a < z1b ? z1a : z1b) + (z2a < z2b ? z2a : z2b);
      flatBoxes[i + 5] = m23 + (z0a > z0b ? z0a : z0b) + (z1a > z1b ? z1a : z1b) + (z2a > z2b ? z2a : z2b);
    }
    return;
  }
  const box = new THREE.Box3();
  for (let i = 0; i < flatBoxes.length; i += 6) {
    box.min.set(flatBoxes[i], flatBoxes[i + 1], flatBoxes[i + 2]);
    box.max.set(flatBoxes[i + 3], flatBoxes[i + 4], flatBoxes[i + 5]);
    if (box.isEmpty()) continue;
    box.applyMatrix4(matrix);
    flatBoxes[i] = box.min.x;
    flatBoxes[i + 1] = box.min.y;
    flatBoxes[i + 2] = box.min.z;
    flatBoxes[i + 3] = box.max.x;
    flatBoxes[i + 4] = box.max.y;
    flatBoxes[i + 5] = box.max.z;
  }
}

export class BoxManager {
  async getBoxesFlat(
    model: FragmentsModel,
    localIds?: number[] | Uint32Array,
    omitEmpty = true,
  ): Promise<Float64Array> {
    let flatLocalIds: Uint32Array | undefined;
    let transfer: Transferable[] | undefined;
    if (localIds !== undefined) {
      if (localIds instanceof Uint32Array) {
        flatLocalIds = new Uint32Array(localIds);
      } else {
        flatLocalIds = Uint32Array.from(localIds);
      }
      transfer = [flatLocalIds.buffer];
    }
    const request = {
      class: MultiThreadingRequestClass.FETCH_BOXES,
      modelId: model.modelId,
      flat: true,
      omitEmpty,
      flatLocalIds,
    };
    const response = await model.threads.fetch(request, transfer);
    const flatBoxes = response.flatBoxes as Float64Array;
    transformFlatBoxesInPlace(flatBoxes, model.object.matrixWorld);
    return flatBoxes;
  }

  async getBoxes(model: FragmentsModel, localIds?: number[]) {
    const flatBoxes = await this.getBoxesFlat(model, localIds, false);
    const count = flatBoxes.length / 6;
    const result: THREE.Box3[] = new Array(count);
    for (let i = 0; i < count; i++) {
      const off = i * 6;
      const box = new THREE.Box3();
      box.min.set(flatBoxes[off], flatBoxes[off + 1], flatBoxes[off + 2]);
      box.max.set(flatBoxes[off + 3], flatBoxes[off + 4], flatBoxes[off + 5]);
      result[i] = box;
    }
    return result;
  }

  async getMergedBox(model: FragmentsModel, localIds: number[]) {
    const request = this.getBoxRequest(model, [localIds]);
    const { boxes } = await model.threads.fetch(request);
    const [box] = boxes;
    return this.getAbsoluteBox(box, model);
  }

  private getAbsoluteBox(box: any, model: FragmentsModel) {
    const merged = new THREE.Box3();
    merged.copy(box);
    merged.applyMatrix4(model.object.matrixWorld);
    return merged;
  }

  private getBoxRequest(
    model: FragmentsModel,
    localIds: number[][] | undefined,
  ) {
    return {
      class: MultiThreadingRequestClass.FETCH_BOXES,
      modelId: model.modelId,
      localIds,
    };
  }
}
