// Binary container parser for PMP3 files (see tools/geometry.mjs).

export interface PartRecord {
  id: number;
  flags: number;
  material: number;
  color: [number, number, number, number];
  vertexStart: number;
  vertexCount: number;
  indexStart: number;
  indexCount: number;
  cx: number;
  cy: number;
  cz: number;
  scale: number;
}

export interface MeshContainer {
  pump: "A" | "B";
  radius: number;
  parts: PartRecord[];
  /** 12-byte stride vertex block, already offset into the container. */
  vertexBytes: Uint8Array;
  indices: Uint16Array;
  bytes: number;
}

export const PART_NAMES: Record<number, string> = {
  1: "泵体",
  2: "底座",
  3: "出水口",
  4: "护罩",
  5: "握把",
  6: "护罩螺栓",
  7: "铭牌",
  8: "泵腔",
  9: "腔体",
  10: "叶轮",
  11: "轮毂",
  12: "轴",
  13: "后螺母",
  14: "前垫圈",
  15: "后垫圈",
};

/** Detail-fragment part ids hidden behind a closed guard and not pickable. */
export const INTERNAL_PART_IDS = new Set([9, 10, 11, 12]);

/** Notes keys used by the runtime manifest's partNotes table. */
export const PART_NOTE_KEYS: Record<number, string> = {
  1: "body",
  2: "base",
  3: "outlet",
  4: "guard",
  5: "handle",
  6: "frontBolt",
  7: "plate",
  8: "bore",
  9: "cavity",
  10: "impeller",
  11: "hub",
  12: "shaft",
  13: "rearNut",
  14: "frontWasher",
  15: "rearWasher",
};

export const FLAG_ATTACH_GUARD = 1;
export const FLAG_METAL = 4;

export function parseMesh(buffer: ArrayBuffer): MeshContainer {
  if (buffer.byteLength < 40) throw new Error("mesh too small");
  const magic = new TextDecoder().decode(new Uint8Array(buffer, 0, 4));
  if (magic !== "PMP3") throw new Error("unexpected mesh magic " + magic);
  const header = new DataView(buffer, 0, 40);
  const version = header.getUint16(4, true);
  if (version !== 3) throw new Error("unexpected mesh version " + version);
  const partCount = header.getUint16(6, true);
  const totalVerts = header.getUint32(8, true);
  const totalIndices = header.getUint32(12, true);
  const pump = header.getUint32(16, true) === 1 ? "B" : "A";
  const radius = header.getFloat32(20, true);
  const recBase = 40;
  const parts: PartRecord[] = [];
  for (let i = 0; i < partCount; i++) {
    const dv = new DataView(buffer, recBase + i * 48, 48);
    parts.push({
      id: dv.getUint16(0, true),
      flags: dv.getUint16(2, true),
      material: dv.getUint16(4, true),
      color: [dv.getUint8(6), dv.getUint8(7), dv.getUint8(8), dv.getUint8(9)],
      vertexStart: dv.getUint32(12, true),
      vertexCount: dv.getUint32(16, true),
      indexStart: dv.getUint32(20, true),
      indexCount: dv.getUint32(24, true),
      cx: dv.getFloat32(28, true),
      cy: dv.getFloat32(32, true),
      cz: dv.getFloat32(36, true),
      scale: dv.getFloat32(40, true),
    });
  }
  const vBase = recBase + partCount * 48;
  const iBase = vBase + totalVerts * 12;
  if (iBase + totalIndices * 2 > buffer.byteLength) throw new Error("mesh truncated");
  return {
    pump,
    radius,
    parts,
    vertexBytes: new Uint8Array(buffer, vBase, totalVerts * 12),
    indices: new Uint16Array(buffer, iBase, totalIndices),
    bytes: buffer.byteLength,
  };
}
