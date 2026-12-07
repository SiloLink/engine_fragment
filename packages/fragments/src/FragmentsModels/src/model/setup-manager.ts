import * as THREE from "three";
import {
  MultiThreadingRequestClass,
  RemoteFragmentSource,
  VirtualModelConfig,
} from "./model-types";
import { FragmentsModel } from "./fragments-model";

export class SetupManager {
  async setup(
    model: FragmentsModel,
    bbox: THREE.Box3,
    modelData: ArrayBuffer | Uint8Array,
    raw?: boolean,
    config?: VirtualModelConfig,
  ) {
    const message = this.getCreateModelMessage(model, modelData, raw, config);
    const data = this.formatModelData(modelData);
    const result = await model.threads.fetch(message, data);
    // SetupManager is the sole initializer for the model's private identity map.
    // @ts-expect-error Intentionally calling a private lifecycle hook.
    model._setItemLocalIds(result.itemLocalIds);
    this.updateBox(bbox, result);
  }

  async setupFromUrl(
    model: FragmentsModel,
    bbox: THREE.Box3,
    source: RemoteFragmentSource,
    raw?: boolean,
    config?: VirtualModelConfig,
  ) {
    const message = {
      class: MultiThreadingRequestClass.CREATE_MODEL,
      modelId: model.modelId,
      source,
      raw,
      config,
    } as any;
    const result = await model.threads.fetch(message);
    // SetupManager is the sole initializer for the model's private identity map.
    // @ts-expect-error Intentionally calling a private lifecycle hook.
    model._setItemLocalIds(result.itemLocalIds);
    this.updateBox(bbox, result);
  }

  private formatModelData(modelData: ArrayBuffer | Uint8Array) {
    if (modelData instanceof ArrayBuffer) {
      return [modelData];
    }
    // A Uint8Array's backing buffer must be transferred too, otherwise the
    // model bytes get structured-cloned into the worker instead of moved.
    // `ifcLoader.load(new Uint8Array(buffer), ...)` is the common path, so
    // this avoids duplicating large IFC/model data on load.
    if (modelData instanceof Uint8Array) {
      return [modelData.buffer];
    }
    return undefined;
  }

  private updateBox(bbox: THREE.Box3, result: any) {
    bbox.min.copy(result.boundingBox.min);
    bbox.max.copy(result.boundingBox.max);
  }

  private getCreateModelMessage(
    model: FragmentsModel,
    modelData: ArrayBuffer | Uint8Array,
    raw: boolean | undefined,
    config: VirtualModelConfig | undefined,
  ) {
    return {
      class: MultiThreadingRequestClass.CREATE_MODEL,
      modelId: model.modelId,
      modelData,
      raw,
      config,
    } as any;
  }
}
