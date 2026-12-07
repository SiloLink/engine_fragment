/* eslint-disable no-bitwise */
/* eslint-disable no-prototype-builtins */

import { MaterialDefinition } from "../../model/model-types";
import { CRCData } from "./crc-data";
import { IntHelper } from "./int-helper";
import { MaterialUtils } from "../geometry/material-utils";

// src: https://stackoverflow.com/questions/27939882/fast-crc-algorithm

type SupportedType = "number" | "boolean" | "string" | "object";

const CRC_POLY = 0x82f63b78;
// Bit-exact 512-entry table for the signed-shift CRC step (bits 31 and 0..7).
const CRC_TABLE = new Int32Array(512);
for (let neg = 0; neg < 2; neg++) {
  for (let b = 0; b < 256; b++) {
    let r = (neg ? -0x80000000 : 0) | b;
    for (let j = 0; j < 8; j++) {
      r = r & 1 ? (r >> 1) ^ CRC_POLY : r >> 1;
    }
    CRC_TABLE[(neg << 8) | b] = r;
  }
}

export class CRC {
  private readonly _core = new CRCData();
  private readonly _handlers: {
    [key: string]: (input: any) => void;
  };

  private _result = ~0;

  get value() {
    return ~this._result;
  }

  constructor() {
    this._handlers = this.newHandlers();
  }

  fromMaterialData(
    data: {
      modelId: string;
      objectClass: number;
      currentLod: number;
      templateId?: any;
    } & MaterialDefinition,
  ) {
    const {
      modelId,
      objectClass,
      currentLod,
      templateId,
      ...materialDefinition
    } = data;
    this.reset();
    this.compute(modelId);
    this.compute(objectClass);
    this.compute(MaterialUtils.getKey(materialDefinition));
    this.compute(currentLod);
    this.compute(templateId !== undefined);
  }

  generate(input: (number | boolean | string | object)[]) {
    this.reset();
    for (let i = 0; i < input.length; i++) {
      this.compute(input[i]);
    }
    return this.value;
  }

  compute(input: number | boolean | string | object) {
    if (typeof input === "number") {
      this.computeNumber(input);
      return this;
    }
    const handler = this.getHandler(input);
    handler(input);
    return this;
  }

  computeInt(input: number) {
    const intVal = input | 0;
    let r = this._result;
    r = ((r >>> 8) & 0x007fffff) ^ CRC_TABLE[(r < 0 ? 256 : 0) | ((r ^ (intVal & 0xff)) & 0xff)];
    r = ((r >>> 8) & 0x007fffff) ^ CRC_TABLE[(r < 0 ? 256 : 0) | ((r ^ ((intVal >>> 8) & 0xff)) & 0xff)];
    r = ((r >>> 8) & 0x007fffff) ^ CRC_TABLE[(r < 0 ? 256 : 0) | ((r ^ ((intVal >>> 16) & 0xff)) & 0xff)];
    r = ((r >>> 8) & 0x007fffff) ^ CRC_TABLE[(r < 0 ? 256 : 0) | ((r ^ ((intVal >>> 24) & 0xff)) & 0xff)];
    this._result = r;
    return this;
  }

  computeNumber(input: number) {
    if (IntHelper.check(input)) {
      return this.computeInt(input);
    }
    this._core.float[0] = input;
    this.update();
    return this;
  }

  reset() {
    this._result = ~0;
    return this;
  }

  private getHandler(input: string | number | boolean | object) {
    const inputType = typeof input as SupportedType;
    const handler = this._handlers[inputType];
    if (!handler) {
      throw new Error("Fragments: Unsupported input type");
    }
    return handler;
  }

  private newHandlers() {
    return {
      number: this.handleNumber,
      boolean: this.handleBoolean,
      string: this.handleString,
      object: this.handleObject,
    };
  }

  private handleObject = (input: any) => {
    const keys = Object.keys(input);
    for (const key of keys) {
      if (!input.hasOwnProperty(key)) {
        continue;
      }
      this.compute(input[key]);
    }
  };

  private handleString = (input: string) => {
    const size = input.length;
    for (let i = 0; i < size; ++i) {
      const result = input.codePointAt(i)!;
      this.computeInt(result);
    }
  };

  private handleBoolean = (input: boolean) => {
    this.computeInt(input ? 1 : 0);
  };

  private handleNumber = (input: number) => {
    this.computeNumber(input);
  };

  private update() {
    const buf = this._core.buffer;
    let r = this._result;
    r = ((r >>> 8) & 0x007fffff) ^ CRC_TABLE[(r < 0 ? 256 : 0) | ((r ^ buf[0]) & 0xff)];
    r = ((r >>> 8) & 0x007fffff) ^ CRC_TABLE[(r < 0 ? 256 : 0) | ((r ^ buf[1]) & 0xff)];
    r = ((r >>> 8) & 0x007fffff) ^ CRC_TABLE[(r < 0 ? 256 : 0) | ((r ^ buf[2]) & 0xff)];
    r = ((r >>> 8) & 0x007fffff) ^ CRC_TABLE[(r < 0 ? 256 : 0) | ((r ^ buf[3]) & 0xff)];
    this._result = r;
  }
}
