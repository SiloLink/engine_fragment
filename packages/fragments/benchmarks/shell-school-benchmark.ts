import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { ByteBuffer } from "flatbuffers";
import pako from "pako";
import * as THREE from "three";
import {
  BigShellHole,
  BigShellProfile,
  Meshes,
  Model,
  Shell,
  ShellHole,
  ShellProfile,
  ShellType,
} from "../src/Schema";
import { ObjectClass } from "../src/FragmentsModels/src/model/model-types";
import { FaceUtils } from "../src/FragmentsModels/src/utils/geometry/face-utils";
// @ts-ignore earcut is a local callback-based fork.
import { earcut } from "../src/FragmentsModels/src/utils/geometry/earcut";
import {
  AnyTileData,
  TileData,
  VirtualShellManager,
} from "../src/FragmentsModels/src/virtual-model/virtual-meshes";
import { ShellChunkBoundary } from "../src/FragmentsModels/src/virtual-model/virtual-meshes/shell/shell-topology";
import { ShellUtils } from "../src/FragmentsModels/src/virtual-model/virtual-meshes/shell/shell-utils";

const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(BENCH_DIR, "../../..");

export const SCHOOL_FIXTURES = [
  {
    name: "school_arq",
    filePath: path.join(REPO_ROOT, "resources", "frags", "school_arq.frag"),
  },
  {
    name: "school_str",
    filePath: path.join(REPO_ROOT, "resources", "frags", "school_str.frag"),
  },
] as const;

export function loadFixtureMeshes(filePath: string): Meshes {
  const raw = pako.inflate(new Uint8Array(fs.readFileSync(filePath)));
  const model = Model.getRootAsModel(new ByteBuffer(raw));
  const meshes = model.meshes();
  if (!meshes) {
    throw new Error(`Fixture has no meshes table: ${filePath}`);
  }
  return meshes;
}

export interface ShellBuildOutput {
  shells: AnyTileData[];
  templateMs: number;
  constructMs: number;
  totalMs: number;
}

/**
 * Measures the fork's VirtualShellManager template preparation and full shell
 * mesh construction across every shell in `meshes` (excluding decompression
 * and GPU upload).
 */
export function buildCurrentShells(meshes: Meshes): ShellBuildOutput {
  const manager = new VirtualShellManager("shell-bench", meshes, false);
  const count = meshes.shellsLength();
  const shells: AnyTileData[] = new Array(count);

  const t0 = performance.now();
  manager.setupTemplates();
  const t1 = performance.now();
  for (let i = 0; i < count; i++) {
    shells[i] = manager.fetchMeshes(i, true);
  }
  const t2 = performance.now();
  manager.dispose();

  return {
    shells,
    templateMs: t1 - t0,
    constructMs: t2 - t1,
    totalMs: t2 - t0,
  };
}

interface RefVertex {
  pointId: number;
  nx: number;
  ny: number;
  nz: number;
  faceGroup: number;
}

class RefVertexIndexer {
  readonly vertices: RefVertex[] = [];
  private readonly byPoint = new Map<number, number[]>();

  get size() {
    return this.vertices.length;
  }

  reset() {
    this.vertices.length = 0;
    this.byPoint.clear();
  }

  rollback(size: number) {
    for (let i = this.vertices.length - 1; i >= size; i--) {
      const v = this.vertices[i];
      const list = this.byPoint.get(v.pointId)!;
      list.pop();
      if (list.length === 0) this.byPoint.delete(v.pointId);
    }
    this.vertices.length = size;
  }

  add(
    pointId: number,
    nx: number,
    ny: number,
    nz: number,
    faceGroup: number,
  ): number {
    let list = this.byPoint.get(pointId);
    if (!list) {
      list = [];
      this.byPoint.set(pointId, list);
    }
    for (const existing of list) {
      const v = this.vertices[existing];
      if (
        v.nx === nx &&
        v.ny === ny &&
        v.nz === nz &&
        v.faceGroup === faceGroup
      ) {
        return existing;
      }
    }
    const index = this.vertices.length;
    this.vertices.push({ pointId, nx, ny, nz, faceGroup });
    list.push(index);
    return index;
  }
}

interface RefContour {
  pointIds: Uint16Array | Uint32Array;
  vertexIds: Uint16Array;
}

interface RefProfile {
  outer: RefContour;
  holes: RefContour[];
}

function getRefTriangleCount(profile: RefProfile): number {
  if (profile.holes.length === 0) {
    return Math.max(0, profile.outer.pointIds.length - 2);
  }
  let corners = profile.outer.pointIds.length;
  for (const hole of profile.holes) corners += hole.pointIds.length;
  return corners + (profile.holes.length - 1) * 2;
}

/**
 * Exact pre-optimization (069593a) brute-force shell builder using ShellUtils
 * (`getNormalsOfShellProfile` + `getPointsShell` + `computeNormalsAvg`) and
 * earcut, used as the geometric ground-truth oracle for equivalence checks and
 * baseline timing observations.
 */
export function buildReferenceShells(meshes: Meshes): ShellBuildOutput {
  const count = meshes.shellsLength();
  const shells: AnyTileData[] = new Array(count);
  const chunkBoundary = new ShellChunkBoundary();
  const vertices = new RefVertexIndexer();
  const shellProfile = new ShellProfile();
  const bigShellProfile = new BigShellProfile();
  const shellHole = new ShellHole();
  const bigShellHole = new BigShellHole();
  const quad = [
    new THREE.Vector3(),
    new THREE.Vector3(),
    new THREE.Vector3(),
    new THREE.Vector3(),
  ];
  const edgeA = new THREE.Vector3();
  const edgeB = new THREE.Vector3();
  const edgeC = new THREE.Vector3();
  const crossA = new THREE.Vector3();
  const crossB = new THREE.Vector3();
  const polyNormal = new THREE.Vector3();

  const buildShell = (shell: Shell): AnyTileData => {
    const profileCount = ShellUtils.getProfilesLength(shell);
    if (profileCount === 0) return { objectClass: ObjectClass.SHELL };

    const faceNormals: THREE.Vector3[] = [];
    ShellUtils.getNormalsOfShellProfile(shell, faceNormals);
    const pointsPerProfile = ShellUtils.getPointsShell(shell);
    const faceGroups = shell.profilesFaceIdsArray();
    const isBig = shell.type() === ShellType.BIG;

    const holesByProfile = new Map<number, (Uint16Array | Uint32Array)[]>();
    const holeCount = ShellUtils.getHolesLength(shell);
    for (let h = 0; h < holeCount; h++) {
      const hole = isBig ? bigShellHole : shellHole;
      ShellUtils.getHole(shell, h, hole);
      const pid = hole.profileId();
      let list = holesByProfile.get(pid);
      if (!list) {
        list = [];
        holesByProfile.set(pid, list);
      }
      list.push(hole.indicesArray() ?? new Uint16Array());
    }

    const indexContour = (
      pointIds: Uint16Array | Uint32Array,
      profileId: number,
    ): RefContour => {
      const normals = ShellUtils.computeNormalsAvg(
        pointIds,
        profileId,
        faceNormals,
        pointsPerProfile,
      );
      const faceGroup =
        faceGroups && faceGroups.length > 0 ? faceGroups[profileId] : profileId;
      const vertexIds = new Uint16Array(pointIds.length);
      for (let i = 0; i < pointIds.length; i++) {
        const off = i * 3;
        vertexIds[i] = vertices.add(
          pointIds[i],
          normals[off],
          normals[off + 1],
          normals[off + 2],
          faceGroup,
        );
      }
      return { pointIds, vertexIds };
    };

    const getProfile = (profileId: number): RefProfile => {
      const prof = isBig ? bigShellProfile : shellProfile;
      ShellUtils.getProfile(shell, profileId, prof);
      const outer = indexContour(
        prof.indicesArray() ?? new Uint16Array(),
        profileId,
      );
      const holes = (holesByProfile.get(profileId) ?? []).map((indices) =>
        indexContour(indices, profileId),
      );
      return { outer, holes };
    };

    // Pass 1: chunk sizing template (same semantics as ShellTemplateConstructor).
    vertices.reset();
    const chunkTemplates: TileData[] = [];
    let chunkTriCount = 0;
    const flushTemplate = () => {
      chunkTemplates.push({
        objectClass: ObjectClass.SHELL,
        indexCount: chunkTriCount * 3,
        positionCount: vertices.size * 3,
        normalCount: vertices.size * 3,
      });
      vertices.reset();
      chunkTriCount = 0;
    };
    for (let profileId = 0; profileId < profileCount; profileId++) {
      const startSize = vertices.size;
      let profile = getProfile(profileId);
      if (chunkBoundary.shouldStartNewChunk(startSize, vertices.size)) {
        vertices.rollback(startSize);
        flushTemplate();
        profile = getProfile(profileId);
        chunkBoundary.assertProfileFits(vertices.size);
      }
      chunkTriCount += getRefTriangleCount(profile);
    }
    flushTemplate();
    if (
      chunkTemplates.length === 1 &&
      chunkTemplates[0].indexCount === 0 &&
      chunkTemplates[0].positionCount === 0
    ) {
      return { objectClass: ObjectClass.SHELL };
    }

    // Pass 2: construct geometry chunks.
    const points =
      shell.pointsLength() > 0 ? ShellUtils.getBuffer(shell) : new Float32Array();
    let chunkIndex = 0;
    let indexOffset = 0;
    let tile = chunkTemplates[0];
    const startChunk = () => {
      tile = chunkTemplates[chunkIndex];
      tile.indexBuffer = new Uint16Array(tile.indexCount!);
      tile.positionBuffer = new Float32Array(tile.positionCount!);
      tile.normalBuffer = new Int16Array(tile.normalCount!);
      tile.faceIdBuffer = new Uint32Array(tile.positionCount! / 3);
      vertices.reset();
      indexOffset = 0;
    };
    const finishChunk = () => {
      const pos = tile.positionBuffer!;
      const norm = tile.normalBuffer!;
      const fids = tile.faceIdBuffer!;
      for (let i = 0; i < vertices.size; i++) {
        const v = vertices.vertices[i];
        const src = v.pointId * 3;
        const dst = i * 3;
        pos[dst] = points[src];
        pos[dst + 1] = points[src + 1];
        pos[dst + 2] = points[src + 2];
        norm[dst] = v.nx;
        norm[dst + 1] = v.ny;
        norm[dst + 2] = v.nz;
        fids[i] = v.faceGroup;
      }
    };
    const emitTri = (a: number, b: number, c: number) => {
      const idx = tile.indexBuffer!;
      idx[indexOffset++] = a;
      idx[indexOffset++] = b;
      idx[indexOffset++] = c;
    };
    const isConvexQuad = (pointIds: Uint16Array | Uint32Array) => {
      for (let i = 0; i < 4; i++) {
        const o = pointIds[i] * 3;
        quad[i].set(points[o], points[o + 1], points[o + 2]);
      }
      edgeA.copy(quad[1]).sub(quad[0]);
      edgeB.copy(quad[2]).sub(quad[0]);
      edgeC.copy(quad[3]).sub(quad[0]);
      crossA.crossVectors(edgeA, edgeB);
      crossB.crossVectors(edgeB, edgeC);
      return crossA.dot(crossB) > 0;
    };

    startChunk();
    for (let profileId = 0; profileId < profileCount; profileId++) {
      const startSize = vertices.size;
      let profile = getProfile(profileId);
      if (chunkBoundary.shouldStartNewChunk(startSize, vertices.size)) {
        vertices.rollback(startSize);
        finishChunk();
        chunkIndex++;
        startChunk();
        profile = getProfile(profileId);
        chunkBoundary.assertProfileFits(vertices.size);
      }
      const hasHoles = profile.holes.length > 0;
      const outerIds = profile.outer.vertexIds;
      if (profile.outer.pointIds.length === 3 && !hasHoles) {
        emitTri(outerIds[0], outerIds[1], outerIds[2]);
      } else if (
        profile.outer.pointIds.length === 4 &&
        !hasHoles &&
        isConvexQuad(profile.outer.pointIds)
      ) {
        emitTri(outerIds[0], outerIds[1], outerIds[3]);
        emitTri(outerIds[3], outerIds[1], outerIds[2]);
      } else {
        let pointCount = profile.outer.pointIds.length;
        for (const hole of profile.holes) pointCount += hole.pointIds.length;
        const positions = new Float32Array(pointCount * 3);
        const vertexIds = new Uint16Array(pointCount);
        let pointOffset = 0;
        const copyContour = (c: RefContour) => {
          for (let i = 0; i < c.pointIds.length; i++) {
            const src = c.pointIds[i] * 3;
            const dst = pointOffset * 3;
            positions[dst] = points[src];
            positions[dst + 1] = points[src + 1];
            positions[dst + 2] = points[src + 2];
            vertexIds[pointOffset++] = c.vertexIds[i];
          }
        };
        copyContour(profile.outer);
        const holeStarts: number[] = [];
        let holeOffset = profile.outer.pointIds.length;
        for (const hole of profile.holes) {
          copyContour(hole);
          holeStarts.push(holeOffset);
          holeOffset += hole.pointIds.length;
        }
        polyNormal.set(0, 0, 0);
        const outerCount = profile.outer.pointIds.length;
        for (let i = 0; i < outerCount; i++) {
          const next = (i + 1) % outerCount;
          const o1 = i * 3;
          const o2 = next * 3;
          polyNormal.x +=
            (positions[o1 + 1] - positions[o2 + 1]) *
            (positions[o1 + 2] + positions[o2 + 2]);
          polyNormal.y +=
            (positions[o1 + 2] - positions[o2 + 2]) *
            (positions[o1] + positions[o2]);
          polyNormal.z +=
            (positions[o1] - positions[o2]) *
            (positions[o1 + 1] + positions[o2 + 1]);
        }
        polyNormal.normalize();
        const dims = FaceUtils.getEarcutDimensions(polyNormal);
        earcut(
          positions,
          holeStarts.length > 0 ? holeStarts : undefined,
          3,
          dims[0],
          dims[1],
          (a: number, b: number, c: number) => {
            emitTri(vertexIds[a], vertexIds[b], vertexIds[c]);
          },
        );
      }
    }
    finishChunk();
    return chunkTemplates.length === 1 ? chunkTemplates[0] : chunkTemplates;
  };

  const t0 = performance.now();
  for (let i = 0; i < count; i++) {
    const shell = ShellUtils.getShell(meshes, i);
    shells[i] = buildShell(shell);
  }
  const t1 = performance.now();

  return {
    shells,
    templateMs: 0,
    constructMs: t1 - t0,
    totalMs: t1 - t0,
  };
}

export interface ShellEquivalenceReport {
  shellCount: number;
  totalTriangles: number;
  triangleCountMismatches: number;
  positionMismatches: number;
  maxNormalComponentDiff: number;
  faceGroupMismatches: number;
}

function asChunks(mesh: AnyTileData): TileData[] {
  const list = Array.isArray(mesh) ? mesh : [mesh];
  return list.filter(
    (tile) => tile.indexBuffer !== undefined && tile.indexBuffer.length > 0,
  );
}

/**
 * Compares expanded per-triangle geometry across every shell:
 * - exact triangle counts
 * - exact Float32 vertex positions
 * - max Int16 normal component difference
 * - exact per-shell face-group bijection (since face IDs are random per group)
 */
export function compareShellOutputs(
  actual: readonly AnyTileData[],
  reference: readonly AnyTileData[],
): ShellEquivalenceReport {
  const shellCount = Math.max(actual.length, reference.length);
  let totalTriangles = 0;
  let triangleCountMismatches = 0;
  let positionMismatches = 0;
  let maxNormalComponentDiff = 0;
  let faceGroupMismatches = 0;

  for (let s = 0; s < shellCount; s++) {
    const aChunks = s < actual.length ? asChunks(actual[s]) : [];
    const rChunks = s < reference.length ? asChunks(reference[s]) : [];

    let aIdxTotal = 0;
    for (const c of aChunks) aIdxTotal += c.indexBuffer!.length;
    let rIdxTotal = 0;
    for (const c of rChunks) rIdxTotal += c.indexBuffer!.length;

    if (aIdxTotal !== rIdxTotal) {
      triangleCountMismatches++;
      continue;
    }
    totalTriangles += aIdxTotal / 3;
    if (aIdxTotal === 0) continue;

    // Flatten chunk cursors in lockstep across all triangle corners.
    const aToR = new Map<number, number>();
    const rToA = new Map<number, number>();
    let aChunkIdx = 0;
    let aPosInChunk = 0;
    let rChunkIdx = 0;
    let rPosInChunk = 0;

    for (let corner = 0; corner < aIdxTotal; corner++) {
      while (aPosInChunk >= aChunks[aChunkIdx].indexBuffer!.length) {
        aChunkIdx++;
        aPosInChunk = 0;
      }
      while (rPosInChunk >= rChunks[rChunkIdx].indexBuffer!.length) {
        rChunkIdx++;
        rPosInChunk = 0;
      }

      const ac = aChunks[aChunkIdx];
      const rc = rChunks[rChunkIdx];
      const av = ac.indexBuffer![aPosInChunk++];
      const rv = rc.indexBuffer![rPosInChunk++];

      const ap = ac.positionBuffer!;
      const rp = rc.positionBuffer!;
      const ao = av * 3;
      const ro = rv * 3;
      if (
        ap[ao] !== rp[ro] ||
        ap[ao + 1] !== rp[ro + 1] ||
        ap[ao + 2] !== rp[ro + 2]
      ) {
        positionMismatches++;
      }

      const an = ac.normalBuffer!;
      const rn = rc.normalBuffer!;
      const dx = Math.abs(an[ao] - rn[ro]);
      const dy = Math.abs(an[ao + 1] - rn[ro + 1]);
      const dz = Math.abs(an[ao + 2] - rn[ro + 2]);
      if (dx > maxNormalComponentDiff) maxNormalComponentDiff = dx;
      if (dy > maxNormalComponentDiff) maxNormalComponentDiff = dy;
      if (dz > maxNormalComponentDiff) maxNormalComponentDiff = dz;

      const af = ac.faceIdBuffer![av];
      const rf = rc.faceIdBuffer![rv];
      const mappedR = aToR.get(af);
      const mappedA = rToA.get(rf);
      if (mappedR === undefined && mappedA === undefined) {
        aToR.set(af, rf);
        rToA.set(rf, af);
      } else if (mappedR !== rf || mappedA !== af) {
        faceGroupMismatches++;
      }
    }
  }

  return {
    shellCount,
    totalTriangles,
    triangleCountMismatches,
    positionMismatches,
    maxNormalComponentDiff,
    faceGroupMismatches,
  };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function benchmarkSchoolFixtures(rounds = 5) {
  let combinedTriangles = 0;
  let failed = false;

  for (const fixture of SCHOOL_FIXTURES) {
    const meshes = loadFixtureMeshes(fixture.filePath);

    // Warmup both paths once before timed rounds and verify exact equivalence.
    const warmCurrent = buildCurrentShells(meshes);
    const warmReference = buildReferenceShells(meshes);
    const eq = compareShellOutputs(warmCurrent.shells, warmReference.shells);
    combinedTriangles += eq.totalTriangles;

    const currentTotals: number[] = [];
    const currentTemplates: number[] = [];
    const currentConstructs: number[] = [];
    const referenceTotals: number[] = [];

    for (let r = 0; r < rounds; r++) {
      // Interleave execution order across rounds to reduce ordering bias.
      if (r % 2 === 0) {
        const cur = buildCurrentShells(meshes);
        const ref = buildReferenceShells(meshes);
        currentTotals.push(cur.totalMs);
        currentTemplates.push(cur.templateMs);
        currentConstructs.push(cur.constructMs);
        referenceTotals.push(ref.totalMs);
      } else {
        const ref = buildReferenceShells(meshes);
        const cur = buildCurrentShells(meshes);
        currentTotals.push(cur.totalMs);
        currentTemplates.push(cur.templateMs);
        currentConstructs.push(cur.constructMs);
        referenceTotals.push(ref.totalMs);
      }
    }

    const curMed = median(currentTotals);
    const refMed = median(referenceTotals);
    const speedup = refMed / (curMed || 0.001);

    const ok =
      eq.triangleCountMismatches === 0 &&
      eq.positionMismatches === 0 &&
      eq.maxNormalComponentDiff <= 1 &&
      eq.faceGroupMismatches === 0;
    if (!ok) failed = true;

    console.log(
      [
        `[${fixture.name}] shells=${eq.shellCount} tris=${eq.totalTriangles}`,
        `ref_median=${refMed.toFixed(2)}ms`,
        `cur_median=${curMed.toFixed(2)}ms (template=${median(currentTemplates).toFixed(2)}ms, construct=${median(currentConstructs).toFixed(2)}ms)`,
        `speedup=${speedup.toFixed(1)}x`,
        `pos_err=${eq.positionMismatches} max_norm_diff=${eq.maxNormalComponentDiff} face_err=${eq.faceGroupMismatches} tri_err=${eq.triangleCountMismatches}`,
      ].join(" | "),
    );
  }

  console.log(`Combined School triangles verified: ${combinedTriangles}`);
  if (failed) {
    throw new Error("Shell geometry equivalence check failed.");
  }
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  benchmarkSchoolFixtures(5);
}
