import { describe, expect, it } from "vitest";
import {
  SCHOOL_FIXTURES,
  buildCurrentShells,
  buildReferenceShells,
  compareShellOutputs,
  loadFixtureMeshes,
} from "../../../../../../benchmarks/shell-school-benchmark";

describe("Shell geometry equivalence on checked-in School fixtures", () => {
  it("matches brute-force reference positions, triangles, face groups, and normals within +-1 Int16 across school_arq and school_str", () => {
    let combinedTriangles = 0;

    for (const fixture of SCHOOL_FIXTURES) {
      const meshes = loadFixtureMeshes(fixture.filePath);
      const current = buildCurrentShells(meshes);
      const reference = buildReferenceShells(meshes);
      const report = compareShellOutputs(current.shells, reference.shells);

      expect(report.shellCount).toBeGreaterThan(0);
      expect(report.totalTriangles).toBeGreaterThan(0);
      expect(report.triangleCountMismatches).toBe(0);
      expect(report.positionMismatches).toBe(0);
      expect(report.maxNormalComponentDiff).toBeLessThanOrEqual(1);
      expect(report.faceGroupMismatches).toBe(0);
      combinedTriangles += report.totalTriangles;
    }

    expect(combinedTriangles).toBe(279_043);
  });
});
