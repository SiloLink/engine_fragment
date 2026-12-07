import * as THREE from "three";
import { VirtualMeshManager } from "./virtual-mesh-manager";
import { LodClass, AnyTileData, AnyTileBasicData, TileBasicData, TileData } from "./types";
import { CurrentLod, ObjectClass, limitOf2Bytes } from "../../model/model-types";

import {
  BigShellHole,
  BigShellProfile,
  Meshes,
  Shell,
  ShellHole,
  ShellProfile,
  ShellType,
  RepresentationClass,
} from "../../../../Schema";
import { ShellTemplateConstructor } from "./shell/shell-template-constructor";
import {
  ShellConstructor,
  ShellFaceRaycaster,
  ShellLineRaycaster,
} from "./shell";
import { ShellUtils } from "./shell/shell-utils";
import { ShellPointRaycaster } from "./shell/shell-point-raycaster";
import { ShellRenderLayoutOptimizer } from "./shell/shell-render-layout";

const IS_LITTLE_ENDIAN =
  new Uint16Array(new Uint8Array([1, 0]).buffer)[0] === 1;

function cloneShellTemplate(template: AnyTileBasicData): AnyTileData {
  if (!Array.isArray(template)) {
    return { ...template } as TileData;
  }
  const result: TileData[] = new Array(template.length);
  for (let i = 0; i < template.length; i++) {
    result[i] = { ...template[i] } as TileData;
  }
  return result;
}

export class VirtualShellManager extends VirtualMeshManager {
  private readonly _lodClass = LodClass.AABB;
  private readonly _objectClass = ObjectClass.SHELL;
  private readonly _representationClass = RepresentationClass.SHELL;

  private _templates = new ShellTemplateConstructor();
  private _constructor = new ShellConstructor();
  private _shellTemplates: AnyTileBasicData[] = [];

  private _shellProfile = new ShellProfile();
  private _bigShellProfile = new BigShellProfile();
  private _shellHole = new ShellHole();
  private _bigShellHole = new BigShellHole();
  private _holeCounts = new Int32Array(64);
  private _holeCorners = new Int32Array(64);
  private _bbBytes: Uint8Array | null = null;
  private _bbI32: Int32Array | null = null;
  private _bbU16: Uint16Array | null = null;

  private _faceRaycaster = new ShellFaceRaycaster(this.meshes);
  private _lineRaycaster = new ShellLineRaycaster(this.meshes);
  private _pointRaycaster = new ShellPointRaycaster(this.meshes);
  private _renderLayoutOptimizer?: ShellRenderLayoutOptimizer;

  constructor(modelId: string, meshes: Meshes, optimizeRenderLayout: boolean) {
    super(modelId, meshes);
    if (optimizeRenderLayout) {
      this._renderLayoutOptimizer = new ShellRenderLayoutOptimizer();
    }
  }

  async prepareRenderLayouts() {
    await this._renderLayoutOptimizer?.prepare();
  }

  fetchMeshes(meshId: number, evenVoid: boolean) {
    if (!evenVoid) {
      let template = this._shellTemplates[meshId];
      if (template === undefined) {
        const poly = ShellUtils.getShell(this.meshes, meshId);
        template = this.fastMeshTemplate(poly);
        this._shellTemplates[meshId] = template;
      }
      return template as AnyTileData;
    }

    const cached = this.getCachedMesh(meshId, CurrentLod.GEOMETRY);
    if (cached !== undefined) {
      return cached;
    }

    let template = this._shellTemplates[meshId];
    if (template === undefined) {
      const poly = ShellUtils.getShell(this.meshes, meshId);
      template = this.fastMeshTemplate(poly);
      this._shellTemplates[meshId] = template;
    }
    const mesh = cloneShellTemplate(template);
    this.constructMesh(mesh, true, meshId);
    return mesh;
  }

  newMeshTemplate(shell: Shell) {
    return this._templates.newMeshTemplate(shell);
  }

  lineRaycast(id: number, ray: THREE.Ray, frustum: THREE.Frustum) {
    return this._lineRaycaster.lineRaycast(id, ray, frustum);
  }

  faceRaycast(id: number, ray: THREE.Ray) {
    return this._faceRaycaster.faceRaycast(id, ray);
  }

  raycast(id: number, ray: THREE.Ray) {
    return this._faceRaycaster.faceRaycast(id, ray);
  }

  pointRaycast(id: number, _ray: THREE.Ray, frustum: THREE.Frustum) {
    return this._pointRaycaster.pointRaycast(id, frustum);
  }

  setupTemplates() {
    const length = this.meshes.shellsLength();
    this._shellTemplates = new Array(length);
    for (let i = 0; i < length; i++) {
      const poly = ShellUtils.getShell(this.meshes, i);
      this._shellTemplates[i] = this.fastMeshTemplate(poly);
    }
  }

  getRepresentation() {
    return this._representationClass;
  }

  getObjectClass() {
    return this._objectClass;
  }

  getLodClass() {
    return this._lodClass;
  }

  private fastMeshTemplate(shell: Shell): AnyTileBasicData {
    const isBig = shell.type() === ShellType.BIG;
    const profileCount = isBig
      ? shell.bigProfilesLength()
      : shell.profilesLength();
    if (profileCount === 0) {
      return { objectClass: ObjectClass.SHELL };
    }

    const holesCount = isBig ? shell.bigHolesLength() : shell.holesLength();
    let totalCorners = 0;
    let totalTriangles = 0;

    if (holesCount === 0) {
      const bb = shell.bb;
      if (bb) {
        const fieldOffset = bb.__offset(shell.bb_pos, isBig ? 10 : 4);
        if (fieldOffset) {
          const vecStart = bb.__vector(shell.bb_pos + fieldOffset);
          const bytes = bb.bytes();
          if (
            IS_LITTLE_ENDIAN &&
            (bytes.byteOffset & 3) === 0 &&
            (vecStart & 3) === 0
          ) {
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
            }
            const i32 = this._bbI32!;
            const u16 = this._bbU16!;
            const baseIdx = vecStart >> 2;
            for (let i = 0; i < profileCount; i++) {
              const elemPos = vecStart + (i << 2);
              const tablePos = elemPos + i32[baseIdx + i];
              const vtable = tablePos - i32[tablePos >> 2];
              const vtableIdx = vtable >> 1;
              if (u16[vtableIdx] > 4) {
                const fOff = u16[vtableIdx + 2];
                if (fOff !== 0) {
                  const vecField = tablePos + fOff;
                  const len = i32[(vecField + i32[vecField >> 2]) >> 2];
                  totalCorners += len;
                  if (len > 2) totalTriangles += len - 2;
                }
              }
            }
          } else {
            for (let i = 0; i < profileCount; i++) {
              const elemPos = vecStart + (i << 2);
              const tablePos = elemPos + bb.readInt32(elemPos);
              const vtable = tablePos - bb.readInt32(tablePos);
              const fOff =
                4 < bb.readInt16(vtable) ? bb.readInt16(vtable + 4) : 0;
              if (fOff !== 0) {
                const vecField = tablePos + fOff;
                const len = bb.readInt32(vecField + bb.readInt32(vecField));
                totalCorners += len;
                if (len > 2) totalTriangles += len - 2;
              }
            }
          }
        }
      } else {
        const tempProfile = isBig ? this._bigShellProfile : this._shellProfile;
        for (let i = 0; i < profileCount; i++) {
          if (isBig) shell.bigProfiles(i, tempProfile as BigShellProfile);
          else shell.profiles(i, tempProfile as ShellProfile);
          const len = tempProfile.indicesLength();
          totalCorners += len;
          if (len > 2) totalTriangles += len - 2;
        }
      }
    } else {
      if (this._holeCounts.length < profileCount) {
        let nextLen = this._holeCounts.length;
        while (nextLen < profileCount) nextLen *= 2;
        this._holeCounts = new Int32Array(nextLen);
        this._holeCorners = new Int32Array(nextLen);
      }
      const holeCounts = this._holeCounts;
      const holeCorners = this._holeCorners;
      holeCounts.fill(0, 0, profileCount);
      holeCorners.fill(0, 0, profileCount);

      const tempHole = isBig ? this._bigShellHole : this._shellHole;
      for (let h = 0; h < holesCount; h++) {
        if (isBig) shell.bigHoles(h, tempHole as BigShellHole);
        else shell.holes(h, tempHole as ShellHole);
        const pId = tempHole.profileId();
        const len = tempHole.indicesLength();
        if (pId >= 0 && pId < profileCount) {
          holeCounts[pId]++;
          holeCorners[pId] += len;
        }
      }

      const tempProfile = isBig ? this._bigShellProfile : this._shellProfile;
      for (let i = 0; i < profileCount; i++) {
        if (isBig) shell.bigProfiles(i, tempProfile as BigShellProfile);
        else shell.profiles(i, tempProfile as ShellProfile);
        const outerLen = tempProfile.indicesLength();
        const hc = holeCounts[i];
        if (hc === 0) {
          totalCorners += outerLen;
          if (outerLen > 2) totalTriangles += outerLen - 2;
        } else {
          const corners = outerLen + holeCorners[i];
          totalCorners += corners;
          totalTriangles += corners + (hc - 1) * 2;
        }
      }
    }

    if (totalTriangles === 0 && totalCorners === 0) {
      return { objectClass: ObjectClass.SHELL };
    }

    if (totalCorners > limitOf2Bytes) {
      // Rare oversized shell: run exact deduplication and Uint16 chunk splitting.
      return this._templates.newMeshTemplate(shell);
    }

    const template: TileBasicData = {
      objectClass: ObjectClass.SHELL,
      indexCount: totalTriangles * 3,
      positionCount: totalCorners * 3,
      normalCount: totalCorners * 3,
      exactCount: false,
    };
    return template;
  }

  private isVoidMesh(mesh: AnyTileData) {
    if (!Array.isArray(mesh)) {
      return mesh.positionBuffer === undefined;
    }
    return mesh[0].positionBuffer === undefined;
  }

  private constructMesh(mesh: AnyTileData, evenVoid: boolean, meshId: number) {
    const isVoid = this.isVoidMesh(mesh);
    if (!isVoid || !evenVoid) return;
    const shell = ShellUtils.getShell(this.meshes, meshId);
    this._constructor.construct(shell, mesh);
    if (!Array.isArray(mesh)) {
      const stored = this._shellTemplates[meshId];
      if (stored && !Array.isArray(stored) && stored.exactCount === false) {
        stored.positionCount = mesh.positionCount;
        stored.normalCount = mesh.normalCount;
        stored.exactCount = true;
      }
    }
    this.setupRenderLayouts(mesh);
    this.saveMesh(meshId, mesh, CurrentLod.GEOMETRY);
  }

  private setupRenderLayouts(mesh: AnyTileData) {
    const optimizer = this._renderLayoutOptimizer;
    if (!optimizer) return;
    const meshes = Array.isArray(mesh) ? mesh : [mesh];
    for (const geometry of meshes) {
      const indices = geometry.indexBuffer;
      const vertexCount = geometry.positionCount! / 3;
      if (!indices || indices.length === 0) continue;
      geometry.renderLayout = optimizer.create(
        indices as Uint16Array,
        vertexCount,
      );
    }
  }
}
