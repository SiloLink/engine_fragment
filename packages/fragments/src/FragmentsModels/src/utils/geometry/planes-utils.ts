import * as THREE from "three";

export class PlanesUtils {
  static containedInParallelPlanes(ps: THREE.Plane[], point: THREE.Vector3) {
    for (let i = 0; i < ps.length; i++) {
      if (ps[i].distanceToPoint(point) < 0) {
        return false;
      }
    }
    return true;
  }

  static collides(box: THREE.Box3, ps: THREE.Plane[], included: boolean) {
    const min = box.min;
    const max = box.max;
    const minX = min.x;
    const minY = min.y;
    const minZ = min.z;
    const maxX = max.x;
    const maxY = max.y;
    const maxZ = max.z;
    for (let i = 0; i < ps.length; i++) {
      const plane = ps[i];
      const n = plane.normal;
      const nx = n.x;
      const ny = n.y;
      const nz = n.z;
      const px = (nx >= 0.0) !== included ? maxX : minX;
      const py = (ny >= 0.0) !== included ? maxY : minY;
      const pz = (nz >= 0.0) !== included ? maxZ : minZ;
      if (nx * px + ny * py + nz * pz + plane.constant < 0) {
        return false;
      }
    }
    return true;
  }
}
