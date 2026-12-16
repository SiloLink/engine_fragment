import { describe, expect, test } from "vitest";
import * as THREE from "three";
import {
  WebGLRenderList,
  type RenderItem,
} from "three/src/renderers/webgl/WebGLRenderLists.js";
import { MeshManager } from "./mesh-manager";
import { TileIndexUpdate } from "../multithreading/protocol";
import { CurrentLod, MaterialDefinition, ObjectClass } from "./model-types";
import { getOpacityGroupFade } from "./opacity-group";

type Runs = { position: number[]; size: number[] };
type Highlight = Runs & { ids: number[] };
type Draw = { material: THREE.Material; slots: number[] };
type TransparentSort = (a: RenderItem, b: RenderItem) => number;

const white = 0xffffffff;
const twoRuns = { position: [3, 12], size: [3, 3] };
const threeRuns = { position: [0, 6, 12], size: [3, 3, white] };
const otherRuns = { position: [3, 9, 15], size: [3, 3, 3] };
// Highlight ids 1 and 3 merge to the same green material, 2 to red.
const green = (position: number[], size: number[]): Highlight => ({
  position,
  size,
  ids: position.map(() => 1),
});
const definition = (
  color: number,
  options: Partial<MaterialDefinition> = {},
): MaterialDefinition => ({
  color: new THREE.Color(color),
  opacity: 1,
  transparent: false,
  renderedFaces: 0,
  ...options,
});
const translucent = (
  color: number,
  options: Partial<MaterialDefinition> = {},
) => definition(color, { opacity: 0.5, transparent: true, ...options });
const gray = definition(0x808080);
const red = 0xff0000;
const blue = 0x0000ff;
const colors = [
  gray,
  definition(0x00ff00),
  definition(red),
  definition(0x00ff00),
];

const fades = { none: 0, some: 1, all: 2 };
// A host order that draws faded surfaces after the other translucent ones.
const byFade: TransparentSort = (a, b) =>
  a.groupOrder - b.groupOrder ||
  a.renderOrder - b.renderOrder ||
  fades[getOpacityGroupFade(a.material)] -
    fades[getOpacityGroupFade(b.material)] ||
  b.z - a.z ||
  a.id - b.id;

/**
 * What three.js renders for draws of a mesh, in order: the draws as
 * WebGLRenderer lists and sorts them, a double-sided transparent one as its
 * back faces and then its front faces. Entries read `slot:material:faces`.
 */
function render(
  mesh: THREE.Mesh,
  draws: Draw[],
  transparentSort?: TransparentSort,
) {
  const list = new WebGLRenderList(undefined as never);
  list.init();
  for (const draw of draws) {
    // WebGLRenderer skips the groups of invisible materials.
    if (!draw.material.visible) continue;
    list.push(mesh, mesh.geometry, draw.material, 0, 0, draw as never);
  }
  list.sort(undefined as never, transparentSort as never);
  const rendered: string[] = [];
  for (const { material, group } of [...list.opaque, ...list.transparent]) {
    const twoPasses =
      material.transparent &&
      material.side === THREE.DoubleSide &&
      !material.forceSinglePass;
    for (const faces of twoPasses ? ["back", "front"] : ["all"]) {
      for (const slot of (group as unknown as Draw).slots) {
        rendered.push(`${slot}:${material.uuid}:${faces}`);
      }
    }
  }
  return rendered;
}

function tile(
  ArrayType: Uint16ArrayConstructor | Uint32ArrayConstructor,
  { length = 18, definitions = colors } = {},
) {
  const manager = new MeshManager(() => {});
  const request = {
    modelId: "model",
    objectClass: ObjectClass.SHELL,
    currentLod: CurrentLod.GEOMETRY,
    material: 0,
  };
  // Definitions with opacityGroup 17 follow this group from the start.
  manager.materials.createOpacityGroup("model", 17, {
    opacity: 1,
    relative: true,
  });
  manager.materials.addDefinitions("model", definitions);
  // Exercise 32-bit values too, so narrowing an index would change geometry.
  const offset = ArrayType === Uint32Array ? 0x10000 : 100;
  const full = new ArrayType(Array.from({ length }, (_, i) => offset + i));
  const original = full.slice();
  const geometry = new THREE.BufferGeometry();
  manager["setIndex"](geometry, full);
  const index = geometry.index!;
  const base = manager.materials.getFromRequest(request);
  const mesh = new THREE.Mesh<THREE.BufferGeometry, THREE.Material[]>(
    geometry,
    [base],
  );
  let reference: Draw[] = [];

  // The reference order: a draw per visible run in the tile's own material,
  // then one per highlighted run in its highlight's material; a tile without
  // highlights draws three or more visible runs at once.
  function referenceDraws(visibility?: Runs, highlight?: Highlight) {
    const slots = (start: number, size: number) => {
      const end = size === white ? length : Math.min(length, start + size);
      return Array.from(
        { length: Math.max(0, end - start) },
        (_, i) => start + i,
      );
    };
    const visible =
      visibility?.position.map((start, i) =>
        slots(start, visibility.size[i]),
      ) ?? [];
    if (!highlight && visible.length >= 3) {
      return [{ material: base, slots: visible.flat() }];
    }
    const draws: Draw[] = visible.map((run) => ({
      material: base,
      slots: run,
    }));
    highlight?.position.forEach((start, i) => {
      const material = manager.materials.getHighlightMaterial(
        highlight.ids[i],
        request,
      );
      if (material)
        draws.push({ material, slots: slots(start, highlight.size[i]) });
    });
    return draws;
  }

  function update(
    visibilityData?: Runs,
    highlight?: Highlight,
    indexUpdates?: TileIndexUpdate[],
  ) {
    for (const patch of indexUpdates ?? [])
      original.set(patch.indices, patch.start);
    manager["updateStatus"](mesh, {
      ...request,
      indexUpdates,
      tileData: {
        visibilityData,
        highlightData: highlight && {
          position: highlight.position,
          size: highlight.size,
        },
        highlightIds: highlight?.ids,
      },
    });
    reference = referenceDraws(visibilityData, highlight);
    // Sharing or replacing the CPU array must not recreate/resize the GPU
    // attribute, narrow 32-bit indices, or mutate the canonical source.
    expect(geometry.index).toBe(index);
    expect(index.array).toBeInstanceOf(ArrayType);
    expect(index.array.length).toBe(full.length);
    expect(index.count).toBe(full.length);
    expect(geometry.userData.fullIndex).toBe(full);
    expect(full).toEqual(original);
    expect(mesh.material[0]).toBe(base);
  }

  // The full-index slots of each group, clipped to the draw range.
  function groups(): Draw[] {
    const { start, count } = geometry.drawRange;
    const end = Math.min(index.count, start + count);
    return geometry.groups.map((group) => ({
      material: mesh.material[group.materialIndex!],
      slots: Array.from(
        index.array.slice(
          Math.max(start, group.start),
          Math.min(end, group.start + group.count),
        ),
        (value) => value - offset,
      ),
    }));
  }

  function compactedOffsets() {
    return Array.from(
      index.array.slice(0, geometry.drawRange.count),
      (value) => value - offset,
    );
  }

  function color(materialIndex: number) {
    const material = mesh.material[materialIndex];
    return material === base
      ? "base"
      : `#${(material as THREE.MeshLambertMaterial).color.getHexString()}`;
  }

  // What the tile draws, in order: the full-index slots of each draw,
  // consecutive draws of one material joined.
  function drawn() {
    const draws: { material: string; slots: number[] }[] = [];
    for (const [i, group] of groups().entries()) {
      const material = color(geometry.groups[i].materialIndex!);
      const previous = draws.at(-1);
      if (previous?.material === material) previous.slots.push(...group.slots);
      else draws.push({ material, slots: group.slots });
    }
    return draws;
  }

  return {
    full,
    geometry,
    index,
    manager,
    mesh,
    update,
    compactedOffsets,
    color,
    drawn,
    rendered: (sort?: TransparentSort) => render(mesh, groups(), sort),
    expected: (sort?: TransparentSort) => render(mesh, reference, sort),
  };
}

describe.each([Uint16Array, Uint32Array])(
  "%s tile index layout",
  (ArrayType) => {
    test("shares the full index until packing saves two draws", () => {
      const { full, geometry, index, update, color } = tile(ArrayType);
      expect(index.array).toBe(full);
      const steps: [Runs | undefined, Highlight | undefined][] = [
        [undefined, undefined],
        [{ position: [], size: [] }, undefined],
        [twoRuns, undefined],
        // Three runs in two materials would save one draw.
        [twoRuns, green([9], [3])],
      ];
      for (const [visibility, highlight] of steps) {
        update(visibility, highlight);
        expect(index.array).toBe(full);
        expect(index.version).toBe(0);
        expect(geometry.drawRange).toEqual({ start: 0, count: Infinity });
      }
      // A group per stretch of adjacent runs of each draw, draw by draw.
      expect(geometry.groups).toEqual([
        { start: 3, count: 3, materialIndex: 0 },
        { start: 12, count: 3, materialIndex: 0 },
        { start: 9, count: 3, materialIndex: 1 },
      ]);
      expect(color(1)).toBe("#00ff00");
    });

    test("copies visible runs from the full index and reuses the working array", () => {
      const { full, geometry, index, update, compactedOffsets } =
        tile(ArrayType);
      update(threeRuns);
      const working = index.array;
      expect(working).not.toBe(full);
      expect(working.buffer).not.toBe(full.buffer);
      expect(compactedOffsets()).toEqual([
        0, 1, 2, 6, 7, 8, 12, 13, 14, 15, 16, 17,
      ]);
      expect(geometry.groups).toEqual([
        { start: 0, count: 12, materialIndex: 0 },
      ]);
      expect(index.version).toBe(1);

      update(otherRuns);
      expect(index.array).toBe(working);
      expect(compactedOffsets()).toEqual([3, 4, 5, 9, 10, 11, 15, 16, 17]);
      expect(geometry.groups).toEqual([
        { start: 0, count: 9, materialIndex: 0 },
      ]);
      expect(index.version).toBe(2);
    });

    test("packs the runs of each opaque material into one draw", () => {
      const { full, geometry, index, mesh, update, compactedOffsets, color } =
        tile(ArrayType);
      // [0,3) [6,9) [12,18) in the tile's material, [9,12) in green.
      update(threeRuns, green([9], [3]));
      expect(index.array).not.toBe(full);
      expect(compactedOffsets()).toEqual([
        0, 1, 2, 6, 7, 8, 12, 13, 14, 15, 16, 17, 9, 10, 11,
      ]);
      expect(geometry.groups).toEqual([
        { start: 0, count: 12, materialIndex: 0 },
        { start: 12, count: 3, materialIndex: 1 },
      ]);
      expect(mesh.material.map((_, i) => color(i))).toEqual([
        "base",
        "#00ff00",
      ]);
      // Listed in full-index order; offsets follow the draws.
      const packing = geometry.userData.compactRuns;
      expect(packing).toEqual({
        start: new Uint32Array([0, 6, 9, 12]),
        count: new Uint32Array([3, 3, 3, 6]),
        offset: new Uint32Array([0, 3, 12, 6]),
      });
      for (let i = 0; i < packing.start.length; i++) {
        const start = packing.start[i];
        const count = packing.count[i];
        const at = packing.offset[i];
        expect(index.array.slice(at, at + count)).toEqual(
          full.slice(start, start + count),
        );
      }

      // Highlights that merge to one opaque material share its draw.
      update(
        { position: [0, 12], size: [3, 3] },
        { position: [3, 6, 9, 15], size: [3, 3, 3, 3], ids: [1, 2, 3, 1] },
      );
      expect(compactedOffsets()).toEqual([
        0, 1, 2, 12, 13, 14, 3, 4, 5, 9, 10, 11, 15, 16, 17, 6, 7, 8,
      ]);
      expect(geometry.groups).toEqual([
        { start: 0, count: 6, materialIndex: 0 },
        { start: 6, count: 9, materialIndex: 1 },
        { start: 15, count: 3, materialIndex: 2 },
      ]);
      expect(mesh.material.map((_, i) => color(i))).toEqual([
        "base",
        "#00ff00",
        "#ff0000",
      ]);

      // A tile with no highlights left draws its own material only.
      update(threeRuns);
      expect(mesh.material).toHaveLength(1);
      expect(geometry.groups).toEqual([
        { start: 0, count: 12, materialIndex: 0 },
      ]);
    });

    test("packs only when that saves two draws", () => {
      const { full, geometry, index, update } = tile(ArrayType);
      const cases: [Runs, Highlight | undefined, object[]][] = [
        // Adjacent runs in one material draw as one.
        [
          { position: [0, 3, 6], size: [3, 3, 3] },
          undefined,
          [{ start: 0, count: 9, materialIndex: 0 }],
        ],
        [
          { position: [0], size: [3] },
          green([3], [3]),
          [
            { start: 0, count: 3, materialIndex: 0 },
            { start: 3, count: 3, materialIndex: 1 },
          ],
        ],
        // Everything in one highlight: the tile's own material draws nothing.
        [
          { position: [], size: [] },
          green([0], [white]),
          [{ start: 0, count: 18, materialIndex: 1 }],
        ],
      ];
      for (const [visibility, highlight, groups] of cases) {
        update(visibility, highlight);
        expect(index.array).toBe(full);
        expect(geometry.groups).toEqual(groups);
      }

      update({ position: [0, 6], size: [3, 3] }, green([3, 9], [3, 3]));
      expect(geometry.userData.compactIndex).toBe(true);
      expect(geometry.groups).toEqual([
        { start: 0, count: 6, materialIndex: 0 },
        { start: 6, count: 6, materialIndex: 1 },
      ]);
    });

    test("publishes each packing and drops it with the full index", () => {
      const { full, geometry, index, update } = tile(ArrayType);
      update(twoRuns);
      expect(geometry.userData.compactRuns).toBeUndefined();

      update(threeRuns);
      const packing = geometry.userData.compactRuns;
      // The white run reaches the end of the full index.
      expect(packing).toEqual({
        start: new Uint32Array([0, 6, 12]),
        count: new Uint32Array([3, 3, 6]),
        offset: new Uint32Array([0, 3, 6]),
      });
      // Each packed run holds its full-index slots from its offset on.
      for (let i = 0; i < packing.start.length; i++) {
        const start = packing.start[i];
        const count = packing.count[i];
        const offset = packing.offset[i];
        expect(index.array.slice(offset, offset + count)).toEqual(
          full.slice(start, start + count),
        );
      }
      expect(packing.offset.at(-1) + packing.count.at(-1)).toBe(
        geometry.drawRange.count,
      );

      update(otherRuns);
      expect(geometry.userData.compactRuns).not.toBe(packing);
      expect(geometry.userData.compactRuns).toEqual({
        start: new Uint32Array([3, 9, 15]),
        count: new Uint32Array([3, 3, 3]),
        offset: new Uint32Array([0, 3, 6]),
      });

      // A run past the end of the index draws nothing and is left out.
      update({ position: [0, 6, 12, 18], size: [3, 3, 3, 3] });
      expect(geometry.userData.compactRuns).toEqual({
        start: new Uint32Array([0, 6, 12]),
        count: new Uint32Array([3, 3, 3]),
        offset: new Uint32Array([0, 3, 6]),
      });

      update(twoRuns, green([9], [3]));
      expect(geometry.userData.compactIndex).toBe(false);
      expect("compactRuns" in geometry.userData).toBe(false);
    });

    test("reuses one working copy across repeated compaction threshold transitions", () => {
      const { full, geometry, index, update, compactedOffsets } =
        tile(ArrayType);
      update(twoRuns);
      expect(index.array).toBe(full);
      update(threeRuns);
      const working = index.array;

      for (let i = 0; i < 20; i++) {
        update(twoRuns);
        expect(index.array).toBe(working);
        expect(index.array).toEqual(full);
        expect(index.version).toBe(2 + i * 2);
        expect(geometry.userData.compactIndex).toBe(false);
        expect(geometry.drawRange).toEqual({ start: 0, count: Infinity });
        expect(geometry.groups).toEqual([
          { start: 3, count: 3, materialIndex: 0 },
          { start: 12, count: 3, materialIndex: 0 },
        ]);
        update(twoRuns);
        expect(index.version).toBe(2 + i * 2);

        update(otherRuns);
        expect(index.array).not.toBe(full);
        expect(index.array).toBe(working);
        expect(compactedOffsets()).toEqual([3, 4, 5, 9, 10, 11, 15, 16, 17]);
      }
    });

    test("reuses one working copy across highlighted and plain packings", () => {
      const { full, geometry, index, update, compactedOffsets } =
        tile(ArrayType);
      update(threeRuns);
      const working = index.array;
      for (let i = 0; i < 20; i++) {
        update(threeRuns, green([9], [3]));
        expect(index.array).toBe(working);
        expect(compactedOffsets()).toEqual([
          0, 1, 2, 6, 7, 8, 12, 13, 14, 15, 16, 17, 9, 10, 11,
        ]);

        update(twoRuns, green([9], [3]));
        expect(index.array).toBe(working);
        expect(index.array).toEqual(full);
        expect(geometry.userData.compactIndex).toBe(false);
        expect(geometry.drawRange).toEqual({ start: 0, count: Infinity });
        const restoredVersion = index.version;
        update(twoRuns, green([9], [3]));
        expect(index.version).toBe(restoredVersion);

        update(otherRuns);
        expect(index.array).toBe(working);
        expect(compactedOffsets()).toEqual([3, 4, 5, 9, 10, 11, 15, 16, 17]);
      }
      update(undefined);
      expect(index.array).toBe(working);
      expect(index.array).toEqual(full);
    });

    test("updates full-index chunks in place across packed and unpacked highlights", () => {
      const { full, geometry, index, update, compactedOffsets } =
        tile(ArrayType);
      const offset = full[0];
      const highlight = green([9], [3]);
      const patches = [
        { start: 6, indices: new Uint16Array([7, 8, 9]) },
        { start: 9, indices: new Uint16Array([2, 1, 0]) },
      ];
      update(threeRuns, highlight);
      const working = index.array;
      update(threeRuns, highlight, patches);
      expect(index.array).toBe(working);
      expect(full.subarray(6, 9)).toEqual(new ArrayType(patches[0].indices));
      expect(full.subarray(9, 12)).toEqual(new ArrayType(patches[1].indices));
      // [6,9) packs after [0,3); the green [9,12) after all of the base.
      expect(compactedOffsets().slice(3, 6)).toEqual(
        Array.from(patches[0].indices, (value) => value - offset),
      );
      expect(compactedOffsets().slice(12, 15)).toEqual(
        Array.from(patches[1].indices, (value) => value - offset),
      );

      // Unpacked, groups address the full tile index.
      update(twoRuns, highlight);
      expect(index.array).toBe(working);
      expect(index.array).toEqual(full);
      expect(geometry.userData.compactIndex).toBe(false);
      expect(geometry.groups.at(-1)).toEqual({
        start: 9,
        count: 3,
        materialIndex: 1,
      });

      const restore = [{ start: 3, indices: new Uint16Array([10, 11, 12]) }];
      update(twoRuns, highlight, restore);
      expect(index.array).toBe(working);
      expect(index.array).toEqual(full);
      expect(Array.from(index.array.slice(3, 6))).toEqual([10, 11, 12]);
    });

    test("leaves out empty and clipped run parts and restores indices for empty visibility", () => {
      const { full, geometry, index, update, compactedOffsets } =
        tile(ArrayType);
      update({ position: [0, 3, 9, 15], size: [0, 3, 3, 100] });
      const working = index.array;
      expect(compactedOffsets()).toEqual([3, 4, 5, 9, 10, 11, 15, 16, 17]);
      expect(geometry.groups).toEqual([
        { start: 0, count: 9, materialIndex: 0 },
      ]);

      update({ position: [], size: [] });
      expect(index.array).toBe(working);
      expect(index.array).toEqual(full);
      expect(geometry.drawRange).toEqual({ start: 0, count: Infinity });
      expect(geometry.groups).toEqual([]);
    });
  },
);

describe("SHELL tile draw order", () => {
  test("keeps the reference order of translucent highlights", () => {
    // Faces in front of one another: red, blue, red. The blue one must stay
    // between the two reds.
    const { geometry, update, drawn, rendered, expected } = tile(Uint16Array, {
      length: 30,
      definitions: [gray, translucent(red), translucent(blue)],
    });
    update(undefined, { position: [0, 3, 6], size: [3, 3, 3], ids: [1, 2, 1] });
    expect(geometry.userData.compactIndex).toBe(false);
    expect(drawn()).toEqual([
      { material: "#ff0000", slots: [0, 1, 2] },
      { material: "#0000ff", slots: [3, 4, 5] },
      { material: "#ff0000", slots: [6, 7, 8] },
    ]);
    expect(rendered()).toEqual(expected());

    // Packed for the opaque runs, they keep that order.
    update(
      { position: [15, 21, 27], size: [3, 3, 3] },
      { position: [0, 3, 6, 9], size: [3, 3, 3, 3], ids: [1, 2, 1, 2] },
    );
    expect(geometry.userData.compactIndex).toBe(true);
    expect(drawn()).toEqual([
      { material: "base", slots: [15, 16, 17, 21, 22, 23, 27, 28, 29] },
      { material: "#ff0000", slots: [0, 1, 2] },
      { material: "#0000ff", slots: [3, 4, 5] },
      { material: "#ff0000", slots: [6, 7, 8] },
      { material: "#0000ff", slots: [9, 10, 11] },
    ]);
    expect(rendered()).toEqual(expected());

    // Consecutive runs of one single-sided material blend as one draw.
    update(undefined, {
      position: [0, 6, 12, 18, 24],
      size: [3, 3, 3, 3, 3],
      ids: [1, 1, 1, 1, 2],
    });
    expect(geometry.groups).toEqual([
      { start: 0, count: 12, materialIndex: 1 },
      { start: 12, count: 3, materialIndex: 2 },
    ]);
    expect(rendered()).toEqual(expected());
  });

  test("keeps that order for materials an opacity group can make translucent", () => {
    const { geometry, manager, mesh, update, drawn, rendered, expected } = tile(
      Uint16Array,
      {
        length: 30,
        definitions: [
          gray,
          definition(red, { opacityGroup: 17 }),
          definition(blue, { opacityGroup: 17 }),
        ],
      },
    );
    update(
      { position: [15, 21, 27], size: [3, 3, 3] },
      { position: [0, 3, 6, 9], size: [3, 3, 3, 3], ids: [1, 2, 1, 2] },
    );
    // Opaque now, they do not share a draw per material.
    expect(mesh.material[1].transparent).toBe(false);
    expect(geometry.userData.compactIndex).toBe(true);
    expect(drawn().map(({ material }) => material)).toEqual([
      "base",
      "#ff0000",
      "#0000ff",
      "#ff0000",
      "#0000ff",
    ]);
    // Fading the group needs no tile update.
    for (const opacity of [0.5, 1, 0.25, 0]) {
      manager.materials.setOpacityGroupValue("model", 17, opacity);
      expect(mesh.material[1].transparent).toBe(opacity < 1);
      expect(rendered()).toEqual(expected());
      expect(rendered(byFade)).toEqual(expected(byFade));
    }
  });

  test("draws each run of a double-sided translucent material on its own", () => {
    // Such a draw renders its back faces before its front faces, so runs
    // that merge to one material stay apart, even adjacent ones.
    const doubleRed = translucent(red, { renderedFaces: 1 });
    const { geometry, mesh, update, rendered, expected } = tile(Uint16Array, {
      length: 30,
      definitions: [gray, doubleRed, translucent(blue), doubleRed],
    });
    update(undefined, {
      position: [0, 3, 6, 9],
      size: [3, 3, 3, 3],
      ids: [1, 3, 1, 3],
    });
    expect(mesh.material[1].side).toBe(THREE.DoubleSide);
    expect(geometry.userData.compactIndex).toBe(false);
    expect(geometry.groups).toEqual([
      { start: 0, count: 3, materialIndex: 1 },
      { start: 3, count: 3, materialIndex: 1 },
      { start: 6, count: 3, materialIndex: 1 },
      { start: 9, count: 3, materialIndex: 1 },
    ]);
    expect(rendered()).toEqual(expected());

    // Packed for the opaque runs, they keep a draw each.
    update(
      { position: [15, 21, 27], size: [3, 3, 3] },
      { position: [0, 6], size: [3, 3], ids: [1, 3] },
    );
    expect(geometry.userData.compactIndex).toBe(true);
    expect(geometry.groups).toEqual([
      { start: 0, count: 9, materialIndex: 0 },
      { start: 9, count: 3, materialIndex: 1 },
      { start: 12, count: 3, materialIndex: 1 },
    ]);
    expect(rendered()).toEqual(expected());
  });

  test("packs a tile without highlights when only that keeps its double-sided translucent draw whole", () => {
    const { geometry, update, rendered, expected } = tile(Uint16Array, {
      definitions: [translucent(0x808080, { renderedFaces: 1 })],
    });
    // Three visible runs are one draw, though packing saves just one group.
    update({ position: [0, 3, 9], size: [3, 3, 3] });
    expect(geometry.userData.compactIndex).toBe(true);
    expect(geometry.groups).toEqual([{ start: 0, count: 9, materialIndex: 0 }]);
    expect(rendered()).toEqual(expected());

    // Two are a draw each.
    update({ position: [0, 9], size: [3, 3] });
    expect(geometry.userData.compactIndex).toBe(false);
    expect(geometry.groups).toEqual([
      { start: 0, count: 3, materialIndex: 0 },
      { start: 9, count: 3, materialIndex: 0 },
    ]);
    expect(rendered()).toEqual(expected());
  });

  test("renders what the reference order renders, whatever the materials", () => {
    let seed = 48271;
    const random = (n: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % n;
    };
    const length = 30;
    const layouts = new Set<boolean>();
    for (let round = 0; round < 300; round++) {
      // Opaque or translucent, single- or double-sided, in the opacity group
      // or not; highlights 3 and 4 sometimes merge to one material.
      const definitions = [0x808080, red, 0x00ff00, blue, 0xffff00].map(
        (color) =>
          definition(color, {
            ...(random(2) ? {} : { opacity: 0.5, transparent: true }),
            renderedFaces: random(2),
            ...(random(3) ? {} : { opacityGroup: 17 }),
          }),
      );
      if (!random(3)) definitions[4] = definitions[3];
      const { geometry, manager, update, rendered, expected } = tile(
        Uint16Array,
        { length, definitions },
      );

      // Each slot is hidden (-1), visible (0) or highlighted (1..4).
      const states: number[] = [];
      while (states.length < length) {
        const state = random(6) - 1;
        const count = 1 + random(4);
        for (let i = 0; i < count; i++) states.push(state);
      }
      states.length = length;
      // Split runs of one state at random, as the worker may.
      const visibility: Runs = { position: [], size: [] };
      const highlight: Highlight = { position: [], size: [], ids: [] };
      for (let start = 0; start < length; ) {
        let end = start + 1;
        while (end < length && states[end] === states[start] && random(3))
          end++;
        if (states[start] >= 0) {
          const runs = states[start] > 0 ? highlight : visibility;
          runs.position.push(start);
          runs.size.push(end === length && random(2) ? white : end - start);
          if (runs === highlight) highlight.ids.push(states[start]);
        }
        start = end;
      }
      update(
        visibility,
        highlight.ids.length || random(2) ? highlight : undefined,
      );
      layouts.add(geometry.userData.compactIndex);

      // The group fades its materials, and hides them at 0, in place.
      for (const opacity of [1, 0.5, 0]) {
        manager.materials.setOpacityGroupValue("model", 17, opacity);
        expect(rendered()).toEqual(expected());
        expect(rendered(byFade)).toEqual(expected(byFade));
      }
    }
    expect(layouts).toEqual(new Set([true, false]));
  });
});
