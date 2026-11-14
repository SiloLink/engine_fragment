import { describe, expect, test, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Pako from "pako";
import * as THREE from "three";
import { VirtualFragmentsModel } from "../virtual-fragments-model";
import { MaterialManager } from "../../model/material-manager";
import { RequestsManager } from "../../model/requests-manager";
import { MaterialDefinition } from "../../model/model-types";
import { MaterialUtils } from "../../utils/geometry/material-utils";

const FRAG = fileURLToPath(
  new URL(
    "../../../../../../../resources/frags/small_test.frag",
    import.meta.url,
  ),
);

// A worker-side model wired to a real main-thread MaterialManager, as in
// highlight-ids.test.ts, so both ends see the same highlight definitions.
const load = async () => {
  const mainMaterials = new MaterialManager();
  const requests = new RequestsManager();
  const meshes: any = { materials: mainMaterials };
  const connection: any = {
    fetch: async (request: any) => requests.handleRequest(meshes, request),
    fetchMeshCompute: () => {},
  };
  const inflated = Pako.inflate(readFileSync(FRAG));
  const data = inflated.buffer.slice(
    inflated.byteOffset,
    inflated.byteOffset + inflated.byteLength,
  );
  const model = new VirtualFragmentsModel("m", data, connection, {
    multithreading: { meshConnectionThreshold: 0, meshConnectionRate: 0 },
  });
  await model.setupData();
  const workerList = (model.materials as any)._list as MaterialDefinition[];
  return { mainMaterials, model, workerList };
};

const material = (opacity: number): MaterialDefinition => ({
  color: new THREE.Color(0xffffff),
  renderedFaces: 0 as any,
  opacity,
  transparent: opacity < 1,
});

const relative = (scale: number): MaterialDefinition =>
  ({
    opacityScale: scale,
    preserveOriginalMaterial: true,
    _explicitProps: ["opacityScale", "opacity", "transparent"],
  }) as MaterialDefinition;

describe("relative opacity", () => {
  test("scales each original material's opacity and shows it as it is at 1", () => {
    const frame = material(1);
    const glass = material(0.2);

    const fadedFrame = MaterialUtils.mergeHighlight(frame, relative(0.5));
    const fadedGlass = MaterialUtils.mergeHighlight(glass, relative(0.5));
    expect([fadedFrame.opacity, fadedFrame.transparent]).toEqual([0.5, true]);
    expect([fadedGlass.opacity, fadedGlass.transparent]).toEqual([0.1, true]);
    expect(fadedGlass).not.toHaveProperty("opacityScale");

    const fullFrame = MaterialUtils.mergeHighlight(frame, relative(1));
    const fullGlass = MaterialUtils.mergeHighlight(glass, relative(1));
    expect([fullFrame.opacity, fullFrame.transparent]).toEqual([1, false]);
    expect([fullGlass.opacity, fullGlass.transparent]).toEqual([0.2, true]);
  });

  test("the latest opacity of either kind wins and color highlights stay", async () => {
    const { model } = await load();
    const red = { r: 1, g: 0, b: 0 } as any;
    model.setColor(undefined as any, red);
    model.setOpacity(undefined as any, 0.3);
    model.setOpacity(undefined as any, 0.5, true);
    const [localId] = model.getHighlightItemIds();
    let [definition] = model.getHighlight([localId]);
    expect(definition.opacityScale).toBe(0.5);
    expect(definition.opacity).toBeUndefined();
    expect(definition.color).toBeDefined();
    // A repeated fade replaces the scale instead of compounding it.
    model.setOpacity(undefined as any, 0.5, true);
    [definition] = model.getHighlight([localId]);
    expect(definition.opacityScale).toBe(0.5);

    model.setOpacity(undefined as any, 0.3);
    [definition] = model.getHighlight([localId]);
    expect(definition.opacity).toBe(0.3);
    expect(definition.opacityScale).toBeUndefined();

    model.setOpacity(undefined as any, 0.5, true);
    model.resetOpacity(undefined as any);
    [definition] = model.getHighlight([localId]);
    expect(definition.opacityScale).toBeUndefined();
    expect(definition.opacity).toBeUndefined();
    expect(definition.color).toBeDefined();
  });

  test("the main thread and the tile split resolve the scaled opacity", async () => {
    const { mainMaterials, model, workerList } = await load();
    const base = workerList.length;
    model.setOpacity(undefined as any, 0.5, true);
    const highlightId = base;
    const original = workerList[0];

    // The props LOD lines take their highlight opacity from.
    const props = mainMaterials.getHighlightProps(highlightId, 0, "m")!;
    expect(props.opacity).toBeCloseTo((original.opacity ?? 1) * 0.5);
    expect(model.materials.isOpaque(0, highlightId)).toBe(false);

    // At full scale the original material is drawn as it is.
    model.setOpacity(undefined as any, 1, true);
    const fullId = workerList.length - 1;
    expect(model.materials.isOpaque(0, fullId)).toBe(
      model.materials.isOpaque(0),
    );
  });
});

describe("opacity group membership", () => {
  test("each member keeps its own previous highlight, merged once per highlight", async () => {
    const { mainMaterials, model, workerList } = await load();
    model.setColor(undefined as any, { r: 1, g: 1, b: 1 } as any);
    const localIds = model.getHighlightItemIds();
    model.resetHighlight(undefined as any);
    const third = Math.floor(localIds.length / 3);
    expect(third).toBeGreaterThan(0);
    const red = localIds.slice(0, third);
    const blue = localIds.slice(third, 2 * third);
    const plain = localIds.slice(2 * third);
    model.setColor(red, { r: 1, g: 0, b: 0 } as any);
    model.setColor(blue, { r: 0, g: 0, b: 1 } as any);

    const transfer = vi.spyOn(model.materials, "transfer");
    // A member listed twice is written like the others.
    model.createOpacityGroup(1, [...localIds, red[0]], 0.3, true);
    // One definition for each previous highlight: red, blue and none.
    expect(transfer).toHaveBeenCalledOnce();
    expect(transfer.mock.calls[0][0]).toHaveLength(3);

    const [onRed, onBlue, onPlain] = model.getHighlight([
      red[0],
      blue[0],
      plain[0],
    ]);
    expect(onRed).toMatchObject({ opacityGroup: 1, color: { r: 1, b: 0 } });
    expect(onBlue).toMatchObject({ opacityGroup: 1, color: { r: 0, b: 1 } });
    expect(onPlain.opacityGroup).toBe(1);
    expect(onPlain.color).toBeUndefined();
    // Both ends still name every highlight by the same id.
    expect((mainMaterials as any)._definitions.get("m")).toEqual(workerList);
  });
});
