import { MultiThreadingRequestClass } from "../../model/model-types";
import { ThreadController } from "./thread-controller";

export class ThreadBoxFetcher extends ThreadController {
  protected getId() {
    return MultiThreadingRequestClass.FETCH_BOXES;
  }

  protected async execute(input: any) {
    if (input.flat) {
      this.getFlatBoxes(input);
      return;
    }

    input.boxes = [];

    if (input.localIds) {
      this.getBoxesFromLocalIds(input);
      return;
    }

    this.getAllBoxes(input);
  }

  private getFlatBoxes(input: any) {
    const model = this.thread.getModel(input.modelId);
    const boxes = model.boxes.boxesArray;
    const omitEmpty = input.omitEmpty !== false;
    const localIds: Uint32Array | number[] | undefined = input.flatLocalIds;

    if (localIds) {
      const len = localIds.length;
      const out = new Float64Array(len * 6);
      let count = 0;
      for (let i = 0; i < len; i++) {
        const itemIds = model.properties.getGeometryIdsForLocalId(localIds[i]);
        let minX = Infinity;
        let minY = Infinity;
        let minZ = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        let maxZ = -Infinity;
        if (itemIds) {
          for (let j = 0; j < itemIds.length; j++) {
            const sampleIds = model.boxes.sampleOf(itemIds[j]);
            if (!sampleIds) continue;
            for (let k = 0; k < sampleIds.length; k++) {
              const off = sampleIds[k] * 6;
              const x0 = boxes[off];
              const y0 = boxes[off + 1];
              const z0 = boxes[off + 2];
              const x1 = boxes[off + 3];
              const y1 = boxes[off + 4];
              const z1 = boxes[off + 5];
              if (x0 < minX) minX = x0;
              if (y0 < minY) minY = y0;
              if (z0 < minZ) minZ = z0;
              if (x1 > maxX) maxX = x1;
              if (y1 > maxY) maxY = y1;
              if (z1 > maxZ) maxZ = z1;
            }
          }
        }
        const empty = minX > maxX || minY > maxY || minZ > maxZ;
        if (omitEmpty && empty) continue;
        const dst = count * 6;
        out[dst] = minX;
        out[dst + 1] = minY;
        out[dst + 2] = minZ;
        out[dst + 3] = maxX;
        out[dst + 4] = maxY;
        out[dst + 5] = maxZ;
        count++;
      }
      input.flatBoxes =
        count === len ? out : out.slice(0, count * 6);
      input.flatLocalIds = undefined;
      return;
    }

    const size = model.getGeometriesLength();
    const out = new Float64Array(size * 6);
    let count = 0;
    for (let itemId = 0; itemId < size; itemId++) {
      const sampleIds = model.boxes.sampleOf(itemId);
      let minX = Infinity;
      let minY = Infinity;
      let minZ = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      let maxZ = -Infinity;
      if (sampleIds) {
        for (let k = 0; k < sampleIds.length; k++) {
          const off = sampleIds[k] * 6;
          const x0 = boxes[off];
          const y0 = boxes[off + 1];
          const z0 = boxes[off + 2];
          const x1 = boxes[off + 3];
          const y1 = boxes[off + 4];
          const z1 = boxes[off + 5];
          if (x0 < minX) minX = x0;
          if (y0 < minY) minY = y0;
          if (z0 < minZ) minZ = z0;
          if (x1 > maxX) maxX = x1;
          if (y1 > maxY) maxY = y1;
          if (z1 > maxZ) maxZ = z1;
        }
      }
      const empty = minX > maxX || minY > maxY || minZ > maxZ;
      if (omitEmpty && empty) continue;
      const dst = count * 6;
      out[dst] = minX;
      out[dst + 1] = minY;
      out[dst + 2] = minZ;
      out[dst + 3] = maxX;
      out[dst + 4] = maxY;
      out[dst + 5] = maxZ;
      count++;
    }
    input.flatBoxes = count === size ? out : out.slice(0, count * 6);
    input.flatLocalIds = undefined;
  }

  private getBoxesFromLocalIds(input: any) {
    const model = this.thread.getModel(input.modelId);
    for (const localIds of input.localIds) {
      const itemIds = model.getItemIdsByLocalIds(localIds);
      const box = model.getBBoxes(itemIds);
      input.boxes.push(box);
    }
    input.localIds = undefined;
  }

  private getAllBoxes(input: any) {
    // This assumes that items geometries are always the first items
    // and that properties are created afterwards
    const model = this.thread.getModel(input.modelId);
    const size = model.getGeometriesLength();
    for (let i = 0; i < size; i++) {
      const box = model.getBBoxes([i]);
      input.boxes.push(box);
    }
    input.localIds = undefined;
  }
}
