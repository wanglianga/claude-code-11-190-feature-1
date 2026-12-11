// WebGL2 renderer: Y-axis turntable, per-part draw calls, guard hinge,
// selection tint, depth-correct picking, presented-frame counter.

import { INTERNAL_PART_IDS, type MeshContainer, type PartRecord } from "./mesh";

export type Step = 0 | 1 | 2;

export const FLAG_ATTACH_GUARD = 1;
export const FLAG_METAL = 4;

export interface RenderResources {
  home: MeshContainer;
  detail: MeshContainer;
}

export interface RenderState {
  model: "A" | "B";
  step: Step;
  angle: number;
  guardOpen: number; // 0..1
  presence: number; // 0..1 fade-in
  selectedPart?: number;
  /** material field of the chosen fastener instance; undefined = whole part */
  selectedInstance?: number;
  focus: number; // 0..1
}

export interface PickAnchor {
  part: PartRecord;
  x: number;
  y: number;
  /** NDC depth of the anchor center; smaller is closer to the eye. */
  z: number;
  /** NDC depth of the part's eye-facing surface (concentric parts differ here). */
  frontZ: number;
  /** Pickable screen radius in CSS pixels, derived from projected geometry. */
  radius: number;
  /** Highlight annulus screen radii (fastener instances only). */
  ringInnerPx?: number;
  ringOuterPx?: number;
  visible: boolean;
  /** true for impeller-fragment parts hidden behind a closed guard. */
  internal: boolean;
}

export interface FastenerLayout {
  ring: number;
  count: number;
  angleOffset: number;
  partIds: { frontBolt: number; rearNut: number; frontWasher: number; rearWasher: number };
  z: Record<string, [number, number]>;
  headRadius: number;
  washerRadius: number;
}

/** Fastener part ids whose geometry is merged per kind but picked per instance. */
export const FASTENER_PART_IDS = new Set([6, 13, 14, 15]);

const VERT = `#version 300 es
layout(location=0) in vec3 aPos;
layout(location=1) in vec3 aNormal;
layout(location=2) in vec2 aUv;
uniform mat4 uMVP;
uniform mat4 uModel;
uniform float uAngle;
uniform vec3 uOffset;
uniform float uScale;
out vec3 vNormal;
out vec3 vWorld;
out vec3 vEye;
void main() {
  vec3 local = aPos * uScale + uOffset;
  vec3 lp = (uModel * vec4(local, 1.0)).xyz;
  vec3 ln = mat3(uModel) * aNormal;
  float c = cos(uAngle), s = sin(uAngle);
  mat3 ry = mat3(vec3(c, 0.0, -s), vec3(0.0, 1.0, 0.0), vec3(s, 0.0, c));
  vec3 p = ry * lp;
  vWorld = p;
  vNormal = ry * ln;
  gl_Position = uMVP * vec4(p, 1.0);
}`;

const FRAG = `#version 300 es
precision mediump float;
uniform vec3 uColor;
uniform float uAlpha;
uniform float uPresence;
uniform float uSelected;
uniform float uMetal;
uniform vec3 uEye;
in vec3 vNormal;
in vec3 vWorld;
out vec4 outColor;
void main() {
  vec3 n = normalize(vNormal);
  if (!gl_FrontFacing) n = -n;
  vec3 lightDir = normalize(vec3(-0.45, 0.78, 0.75));
  float diffuse = max(dot(n, lightDir), 0.0);
  vec3 viewDir = normalize(uEye - vWorld);
  float spec = pow(max(dot(reflect(-lightDir, n), viewDir), 0.0), 28.0) * (0.16 + 0.35 * uMetal);
  float rim = pow(1.0 - max(abs(dot(n, viewDir)), 0.0), 3.0) * 0.28;
  vec3 lit = uColor * (0.30 + 0.74 * diffuse) + vec3(spec) + rim * uColor;
  if (uSelected > 0.5) lit = mix(lit, vec3(1.0, 0.40, 0.72), 0.62);
  outColor = vec4(lit, uAlpha * uPresence);
}`;

function compile(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type)!;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    throw new Error("shader compile: " + gl.getShaderInfoLog(sh));
  }
  return sh;
}

function perspective(fovY: number, aspect: number, near: number, far: number): Float32Array {
  const f = 1 / Math.tan(fovY / 2);
  const nf = 1 / (near - far);
  return new Float32Array([
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, (far + near) * nf, -1,
    0, 0, 2 * far * near * nf, 0,
  ]);
}

function lookAt(eye: number[], target: number[]): Float32Array {
  const zx = eye[0] - target[0], zy = eye[1] - target[1], zz = eye[2] - target[2];
  const zl = Math.hypot(zx, zy, zz) || 1;
  const z = [zx / zl, zy / zl, zz / zl];
  const up = [0, 1, 0];
  let x = [up[1] * z[2] - up[2] * z[1], up[2] * z[0] - up[0] * z[2], up[0] * z[1] - up[1] * z[0]];
  const xl = Math.hypot(x[0], x[1], x[2]) || 1;
  x = [x[0] / xl, x[1] / xl, x[2] / xl];
  const y = [z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]];
  return new Float32Array([
    x[0], y[0], z[0], 0,
    x[1], y[1], z[1], 0,
    x[2], y[2], z[2], 0,
    -(x[0] * eye[0] + x[1] * eye[1] + x[2] * eye[2]),
    -(y[0] * eye[0] + y[1] * eye[1] + y[2] * eye[2]),
    -(z[0] * eye[0] + z[1] * eye[1] + z[2] * eye[2]),
    1,
  ]);
}

function mul(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16);
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      out[i * 4 + j] =
        a[0 + j] * b[i * 4 + 0] + a[4 + j] * b[i * 4 + 1] +
        a[8 + j] * b[i * 4 + 2] + a[12 + j] * b[i * 4 + 3];
    }
  }
  return out;
}

function translation(x: number, y: number, z: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
}

const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);



function pivot(M: Float32Array, px: number, py: number, pz: number): Float32Array {
  return mul(translation(px, py, pz), mul(M, translation(-px, -py, -pz)));
}

function rotationZ(rad: number): Float32Array {
  const c = Math.cos(rad), s = Math.sin(rad);
  return new Float32Array([c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
}

function transformPoint(m: Float32Array, x: number, y: number, z: number): [number, number, number, number] {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
    m[3] * x + m[7] * y + m[11] * z + m[15],
  ];
}

function partHidden(state: RenderState, part: PartRecord, detail: MeshGpu | undefined) {
  const open = state.guardOpen;
  if (INTERNAL_PART_IDS.has(part.id)) {
    // Impeller-fragment internals exist only once the detail mesh is resident
    // and only while the guard is open (or mid-swing past 55%).
    return !(detail && (state.step > 0 || open > 0.55));
  }
  return false;
}

interface MeshGpu {
  vao: WebGLVertexArrayObject;
  indexBuffer: WebGLBuffer;
  parts: PartRecord[];
  /** World-space half extents [hx, hy, hz] per part, scanned once at upload. */
  half: Float32Array;
}

function makeGpu(gl: WebGL2RenderingContext, mesh: MeshContainer): MeshGpu {
  const vao = gl.createVertexArray()!;
  gl.bindVertexArray(vao);
  const vbo = gl.createBuffer()!;
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, mesh.vertexBytes, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.SHORT, false, 12, 0);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 3, gl.BYTE, true, 12, 6);
  gl.enableVertexAttribArray(2);
  gl.vertexAttribPointer(2, 2, gl.UNSIGNED_BYTE, true, 12, 9);
  const indexBuffer = gl.createBuffer()!;
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);
  gl.bindVertexArray(null);
  const parts = [...mesh.parts].sort((a, b) => a.vertexStart - b.vertexStart);
  // One-time scan of the quantized vertices to recover each part's world half
  // extents; picking uses these instead of hard-coded screen radii.
  const half = new Float32Array(parts.length * 3);
  const bytes = mesh.vertexBytes;
  parts.forEach((part, i) => {
    let hx = 0, hy = 0, hz = 0;
    const base = part.vertexStart * 12;
    for (let v = 0; v < part.vertexCount; v++) {
      const off = base + v * 12;
      const qx = Math.abs(new DataView(bytes.buffer, bytes.byteOffset + off).getInt16(0, true));
      const qy = Math.abs(new DataView(bytes.buffer, bytes.byteOffset + off + 2).getInt16(0, true));
      const qz = Math.abs(new DataView(bytes.buffer, bytes.byteOffset + off + 4).getInt16(0, true));
      if (qx > hx) hx = qx;
      if (qy > hy) hy = qy;
      if (qz > hz) hz = qz;
    }
    half[i * 3] = hx * part.scale;
    half[i * 3 + 1] = hy * part.scale;
    half[i * 3 + 2] = hz * part.scale;
  });
  return { vao, indexBuffer, parts, half };
}

export class Renderer {
  private gl: WebGL2RenderingContext;
  private program: WebGLProgram;
  private u: Record<string, WebGLUniformLocation | null> = {};
  private meshes = new Map<string, MeshGpu>();
  private frames = 0;
  private lost = false;
  private loseExt: WEBGL_lose_context | null = null;
  private resources: { home: MeshContainer; detail?: MeshContainer } | undefined;
  private lastState: RenderState | undefined;
  private fastenerLayout: FastenerLayout | undefined;
  private ringVao: WebGLVertexArrayObject | null = null;
  private ringIndexCount = 0;
  private cameraCache: { key: string; value: { view: Float32Array; mvp: Float32Array; eye: number[] } } | undefined;
  private guardCache: { key: string; value: Float32Array } | undefined;
  private static readonly RING_OUTER = 0.064;
  private static readonly RING_INNER = 0.047;

  /** Per-instance fastener layout (from the manifest) used to split the merged
   *  fastener geometry into individually pickable/nameable anchors. */
  setFastenerLayout(layout: FastenerLayout | undefined) { this.fastenerLayout = layout; }

  constructor(public canvas: HTMLCanvasElement) {
    const gl = canvas.getContext("webgl2", {
      antialias: true,
      alpha: false,
      depth: true,
      preserveDrawingBuffer: false,
      powerPreference: "low-power",
    });
    if (!gl) throw new Error("此设备不支持 WebGL2");
    this.gl = gl;
    this.program = this.buildProgram();
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.BACK);
    gl.clearColor(0.043, 0.072, 0.094, 1);
    // Warm the GL pipeline with the same program on a tiny scratch draw so the
    // first visible frame does not pay first-draw stalls (SwiftShader/lavapipe
    // emulation in CI pays ~1s otherwise; real kiosk GPUs are unaffected).
    try {
      gl.useProgram(this.program);
      gl.viewport(0, 0, 1, 1);
      gl.drawArrays(gl.POINTS, 0, 0);
      gl.finish();
      gl.viewport(0, 0, canvas.width || 1, canvas.height || 1);
    } catch { /* ignore */ }
    this.loseExt = gl.getExtension("WEBGL_lose_context");
    this.ringVao = this.buildRing(gl);
    canvas.addEventListener("webglcontextlost", (event) => {
      event.preventDefault();
      this.lost = true;
    });
    canvas.addEventListener("webglcontextrestored", () => {
      this.lost = false;
      this.program = this.buildProgram();
      // All GPU objects (VAOs, buffers, textures) were destroyed with the
      // context; drop the cached handles so upload() recreates them from the
      // CPU-resident mesh data.
      this.meshes.clear();
      if (this.resources) this.upload(this.resources);
    });
  }

  private buildProgram(): WebGLProgram {
    const gl = this.gl;
    const vs = compile(gl, gl.VERTEX_SHADER, VERT);
    const fs = compile(gl, gl.FRAGMENT_SHADER, FRAG);
    const program = gl.createProgram()!;
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error("program link: " + gl.getProgramInfoLog(program));
    }
    for (const name of ["uMVP", "uModel", "uAngle", "uOffset", "uColor", "uAlpha", "uPresence", "uSelected", "uMetal", "uEye", "uScale"]) {
      this.u[name] = gl.getUniformLocation(program, name);
    }
    return program;
  }

  get contextLost(): boolean {
    return this.lost;
  }

  /** Flat annulus (XY plane, +z normal) used to ring a single fastener. */
  private buildRing(gl: WebGL2RenderingContext): WebGLVertexArrayObject | null {
    const segs = 28;
    const positions: number[] = [];
    const normals: number[] = [];
    const uvs: number[] = [];
    const indices: number[] = [];
    for (let j = 0; j <= segs; j++) {
      const a = (j / segs) * Math.PI * 2;
      const ca = Math.cos(a), sa = Math.sin(a);
      for (const r of [Renderer.RING_INNER, Renderer.RING_OUTER]) {
        positions.push(r * ca, r * sa, 0);
        normals.push(0, 0, 1);
        uvs.push(0.5 + 0.5 * ca, 0.5 + 0.5 * sa);
      }
    }
    for (let j = 0; j < segs; j++) {
      const i0 = j * 2, i1 = j * 2 + 1, i2 = j * 2 + 2, i3 = j * 2 + 3;
      indices.push(i0, i2, i1, i1, i2, i3);
    }
    const vao = gl.createVertexArray();
    if (!vao) return null;
    gl.bindVertexArray(vao);
    const vbo = gl.createBuffer()!;
    const data = new Float32Array(positions.length * 2 + normals.length + uvs.length);
    // pack tightly as plain floats (this scratch mesh bypasses the PMP3 path)
    const packed: number[] = [];
    for (let j = 0; j < positions.length / 3; j++) {
      packed.push(positions[j * 3], positions[j * 3 + 1], positions[j * 3 + 2]);
      packed.push(normals[j * 3], normals[j * 3 + 1], normals[j * 3 + 2]);
      packed.push(uvs[j * 2], uvs[j * 2 + 1]);
    }
    data.set(packed);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 32, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 32, 12);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 32, 24);
    const ibo = gl.createBuffer()!;
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(indices), gl.STATIC_DRAW);
    this.ringIndexCount = indices.length;
    gl.bindVertexArray(null);
    return vao;
  }

  /** Local-space position of one fastener instance (deterministic from the
   *  layout, no full-scene projection — cheap enough to call every presented
   *  frame). The vertex shader applies the same uAngle/guard chain as for
   *  ordinary parts, so this must stay in LOCAL coordinates (no pre-rotation). */
  private fastenerWorld(state: RenderState, partId: number, instance: number) {
    const layout = this.fastenerLayout;
    if (!layout) return undefined;
    const entry = Object.entries(layout.partIds).find(([, id]) => id === partId);
    if (!entry) return undefined;
    const [kind] = entry;
    const isFront = kind === "frontBolt" || kind === "frontWasher";
    const range = layout.z[
      kind === "frontBolt" ? "frontBolt"
        : kind === "frontWasher" ? "frontWasher"
        : kind === "rearNut" ? "rearNut" : "rearWasher"
    ];
    const a = (instance / layout.count) * Math.PI * 2 + layout.angleOffset;
    const lx = layout.ring * Math.cos(a), ly = layout.ring * Math.sin(a);
    const sign = Math.cos(state.angle) >= 0 ? 1 : -1;
    // Just outside the eye-facing surface so the depth test keeps the ring on.
    const surfaceZ = (isFront ? range[1] : range[0]) + sign * 0.014;
    return { x: lx, y: ly, z: surfaceZ, attached: isFront };
  }

  /** Draw the highlight annulus on one selected fastener instance, positioned
   *  through the same rotate/guard chain as the real geometry. */
  private drawInstanceRing(state: RenderState, guardM: Float32Array, guardMoved: boolean) {
    if (state.selectedPart === undefined || state.selectedInstance === undefined) return;
    if (!FASTENER_PART_IDS.has(state.selectedPart) || !this.ringVao) return;
    const world = this.fastenerWorld(state, state.selectedPart, state.selectedInstance);
    if (!world) return;
    const gl = this.gl;
    const model = world.attached && guardMoved ? guardM : IDENTITY;
    gl.bindVertexArray(this.ringVao);
    gl.uniformMatrix4fv(this.u.uModel, false, model);
    gl.uniform1f(this.u.uAngle, state.angle);
    gl.uniform3f(this.u.uOffset, world.x, world.y, world.z);
    gl.uniform1f(this.u.uScale, 1);
    gl.uniform3f(this.u.uColor, 1.0, 0.40, 0.72);
    gl.uniform1f(this.u.uAlpha, 0.95);
    gl.uniform1f(this.u.uPresence, state.presence);
    gl.uniform1f(this.u.uSelected, 0);
    gl.uniform1f(this.u.uMetal, 0);
    gl.drawElements(gl.TRIANGLES, this.ringIndexCount, gl.UNSIGNED_SHORT, 0);
    gl.bindVertexArray(null);
  }
  loseContext() { this.loseExt?.loseContext(); }
  restoreContext() { this.loseExt?.restoreContext(); }

  upload(resources: { home: MeshContainer; detail?: MeshContainer }) {
    const gl = this.gl;
    if (this.lost) { this.resources = resources; return; }
    this.resources = resources;
    const pump = resources.home.pump;
    if (!this.meshes.has(pump + ":home")) this.meshes.set(pump + ":home", makeGpu(gl, resources.home));
    if (resources.detail && !this.meshes.has(pump + ":detail")) {
      this.meshes.set(pump + ":detail", makeGpu(gl, resources.detail));
    }
    for (const key of [...this.meshes.keys()]) {
      if (!key.startsWith(pump + ":")) this.meshes.delete(key);
    }
  }

  ready(model: "A" | "B") {
    return this.meshes.has(model + ":home");
  }

  frameCount() {
    return this.frames;
  }

  private camera(focus: number) {
    const eye = [0, 0.30 - 0.06 * focus, 3.30 - 0.85 * focus];
    const target = [0, 0.02, 0.10];
    const aspect = Math.max(0.5, this.canvas.clientWidth / Math.max(1, this.canvas.clientHeight));
    const key = focus.toFixed(4) + ":" + aspect.toFixed(4);
    if (this.cameraCache?.key === key) return this.cameraCache.value;
    const view = lookAt(eye, target);
    const proj = perspective(0.70, aspect, 0.3, 12);
    const value = { view, mvp: mul(proj, view), eye };
    this.cameraCache = { key, value };
    return value;
  }

  private guardMatrixCached(open: number): Float32Array {
    const key = open.toFixed(4);
    if (this.guardCache?.key === key) return this.guardCache.value;
    const value = this.guardMatrix(open);
    this.guardCache = { key, value };
    return value;
  }

  /** Project every visible part anchor to CSS pixel space with its NDC depth
   *  and a screen-space pick radius measured from real geometry extents. */
  projectParts(state: RenderState): PickAnchor[] {
    const home = this.meshes.get(state.model + ":home");
    const detail = this.meshes.get(state.model + ":detail");
    if (!home) return [];
    const { mvp } = this.camera(state.focus);
    const bounds = this.canvas.getBoundingClientRect();
    const c = Math.cos(state.angle), s = Math.sin(state.angle);
    const gm = this.guardMatrix(state.guardOpen);
    const guardMoved = state.guardOpen > 0.02;
    const out: PickAnchor[] = [];

    const rotateY = (x: number, y: number, z: number) => [c * x + s * z, y, -s * x + c * z] as const;
    const applyGuard = (x: number, y: number, z: number, attached: boolean) => {
      if (!attached || !guardMoved) return [x, y, z] as const;
      const [tx, ty, tz, tw] = transformPoint(gm, x, y, z);
      return [tx / tw, ty / tw, tz / tw] as const;
    };
    const project = (x: number, y: number, z: number) => {
      const clip = transformPoint(mvp, x, y, z);
      if (clip[3] <= 0) return undefined;
      return {
        sx: bounds.left + (clip[0] / clip[3] * 0.5 + 0.5) * bounds.width,
        sy: bounds.top + (0.5 - clip[1] / clip[3] * 0.5) * bounds.height,
        ndcZ: clip[2] / clip[3],
      };
    };

    const pushMesh = (mesh: MeshGpu, internal: boolean) => {
      mesh.parts.forEach((part, i) => {
        if (partHidden(state, part, detail)) return;
        const attached = (part.flags & FLAG_ATTACH_GUARD) !== 0;
        const [rx, ry, rz] = rotateY(part.cx, part.cy, part.cz);
        const [wx, wy, wz] = applyGuard(rx, ry, rz, attached);
        const center = project(wx, wy, wz);
        if (!center) return;
        // Eye-facing surface: after a Y rotation the local +z half extent has
        // world-z component cos(angle)*hz, so on the back half the surface
        // nearest the eye is the -z extent. Depth sorting must follow the view.
        const hz = mesh.half[i * 3 + 2] * (c >= 0 ? 1 : -1);
        const [fx, fy, fz] = applyGuard(...rotateY(part.cx, part.cy, part.cz + hz), attached);
        const front = project(fx, fy, fz);
        // Screen radius: largest projected half extent on the view plane.
        const hx = mesh.half[i * 3], hy = mesh.half[i * 3 + 1];
        const [exX, exY, exZ] = applyGuard(...rotateY(part.cx + hx, part.cy, part.cz), attached);
        const [eyX, eyY, eyZ] = applyGuard(...rotateY(part.cx, part.cy + hy, part.cz), attached);
        const px = project(exX, exY, exZ);
        const py = project(eyX, eyY, eyZ);
        const radius = Math.max(
          px ? Math.hypot(px.sx - center.sx, px.sy - center.sy) : 0,
          py ? Math.hypot(py.sx - center.sx, py.sy - center.sy) : 0,
          14, // floor so thin parts (shaft, washers) stay comfortably tappable
        );
        out.push({
          part,
          x: center.sx,
          y: center.sy,
          z: center.ndcZ,
          frontZ: front ? front.ndcZ : center.ndcZ,
          radius,
          visible: Math.abs(center.ndcZ) <= 1.05,
          internal,
        });
      });
    };

    pushMesh(home, false);
    if (detail) pushMesh(detail, true);
    this.expandFasteners(out, rotateY, applyGuard, project, c);
    return out;
  }

  /** Replace the four merged fastener anchors with one anchor per ring
   *  instance, using the manifest's exact layout. Geometry stays merged (one
   *  draw call per kind); only picking/highlight identity is per instance. */
  private expandFasteners(
    out: PickAnchor[],
    rotateY: (x: number, y: number, z: number) => readonly [number, number, number],
    applyGuard: (x: number, y: number, z: number, attached: boolean) => readonly [number, number, number],
    project: (x: number, y: number, z: number) => { sx: number; sy: number; ndcZ: number } | undefined,
    cosAngle: number,
  ) {
    const layout = this.fastenerLayout;
    if (!layout) return;
    for (let i = out.length - 1; i >= 0; i--) {
      if (FASTENER_PART_IDS.has(out[i].part.id)) out.splice(i, 1);
    }
    const kinds: { id: number; front: boolean; zRange: [number, number]; r: number; flags: number; color: [number, number, number, number] }[] = [
      { id: layout.partIds.frontBolt, front: true, zRange: layout.z.frontBolt, r: layout.headRadius, flags: FLAG_ATTACH_GUARD, color: [214, 190, 120, 255] },
      { id: layout.partIds.frontWasher, front: true, zRange: layout.z.frontWasher, r: layout.washerRadius, flags: FLAG_ATTACH_GUARD, color: [188, 168, 112, 255] },
      { id: layout.partIds.rearNut, front: false, zRange: layout.z.rearNut, r: layout.headRadius, flags: 0, color: [202, 178, 116, 255] },
      { id: layout.partIds.rearWasher, front: false, zRange: layout.z.rearWasher, r: layout.washerRadius, flags: 0, color: [176, 158, 108, 255] },
    ];
    for (const kind of kinds) {
      const [z0, z1] = kind.zRange;
      const zMid = (z0 + z1) / 2;
      for (let i = 0; i < layout.count; i++) {
        const a = (i / layout.count) * Math.PI * 2 + layout.angleOffset;
        const lx = layout.ring * Math.cos(a), ly = layout.ring * Math.sin(a);
        const [wx, wy, wz] = applyGuard(...rotateY(lx, ly, zMid), kind.front);
        const center = project(wx, wy, wz);
        if (!center) continue;
        const hz = (z1 - z0) / 2 * (cosAngle >= 0 ? 1 : -1);
        const [fx, fy, fz] = applyGuard(...rotateY(lx, ly, zMid + hz), kind.front);
        const front = project(fx, fy, fz);
        const [ex, ey, ez2] = applyGuard(...rotateY(lx + kind.r, ly, zMid), kind.front);
        const edge = project(ex, ey, ez2);
        const radius = Math.max(edge ? Math.hypot(edge.sx - center.sx, edge.sy - center.sy) : 0, 14);
        // Highlight annulus screen radii, for pixel-level acceptance checks.
        const [riX, riY, riZ] = applyGuard(...rotateY(lx + Renderer.RING_INNER, ly, zMid), kind.front);
        const [roX, roY, roZ] = applyGuard(...rotateY(lx + Renderer.RING_OUTER, ly, zMid), kind.front);
        const pIn = project(riX, riY, riZ), pOut = project(roX, roY, roZ);
        const ringInnerPx = pIn ? Math.hypot(pIn.sx - center.sx, pIn.sy - center.sy) : undefined;
        const ringOuterPx = pOut ? Math.hypot(pOut.sx - center.sx, pOut.sy - center.sy) : undefined;
        const part = {
          id: kind.id, flags: kind.flags, material: i, color: kind.color,
          cx: lx, cy: ly, cz: zMid, scale: 1, vertexStart: 0, vertexCount: 0,
          indexStart: 0, indexCount: 0,
        } as PartRecord;
        out.push({
          part, x: center.sx, y: center.sy, z: center.ndcZ,
          frontZ: front ? front.ndcZ : center.ndcZ,
          radius, ringInnerPx, ringOuterPx,
          visible: Math.abs(center.ndcZ) <= 1.05, internal: false,
        });
      }
    }
  }

  private guardMatrix(open: number): Float32Array {
    // "向右移开": the hatch slides right and swings about its right-hand hinge
    // in the plane of the guard, ending outside the impeller silhouette.
    // hinged at the rim; opens ~115° and only lifts a touch, so the door's
    // hinge edge stays attached to the casing at every turntable angle.
    const angle = 2.00 * open;
    return mul(translation(0.0, 0.12 * open, 0.02 * open),
      pivot(rotationZ(-angle), 0.635, 0.0, 0.0));
  }

  /** Depth-correct hit test.
   *
   * Rules (from the exhibit brief):
   *  - parts hidden behind a closed guard are never candidates (partHidden);
   *  - a moved-away guard keeps its own pickability at its new place but can
   *    never occlude parts behind where it used to cover;
   *  - rear-plate fasteners only face the visitor on the back half of the
   *    turn, front fasteners on the front half, so an overlapping identical
   *    pair swaps the foreground pick exactly like the real model;
   *  - the front-most surviving candidate wins; an empty click returns
   *    undefined so the controller can clear the highlight.
   */
  pick(state: RenderState, clientX: number, clientY: number): PartRecord | undefined {
    const anchors = this.projectParts(state);
    if (!anchors.length) return undefined;
    const facing = Math.cos(state.angle);
    const guardMoved = state.guardOpen > 0.5;
    const REAR_SIDE = new Set([13, 15]);
    const GUARD_GROUP = new Set([4, 5, 7, 6, 14]);
    const candidates = anchors.filter((a) => {
      if (!a.visible) return false;
      const d = Math.hypot(clientX - a.x, clientY - a.y);
      if (d > a.radius) return false;
      // Rear-plate fasteners face away within the frontal ±70° cone; depth
      // alone hides them elsewhere, this only disambiguates the exact overlap
      // pair seen straight on.
      if (REAR_SIDE.has(a.part.id) && facing > 0.35) return false;
      return true;
    });
    if (!candidates.length) return undefined;
    // Opaque occluders under the pointer. The guard group only occludes while
    // it actually covers the casing (not swung away); detail internals never
    // occlude external parts.
    const occluders = anchors.filter((a) => {
      if (!a.visible || a.internal) return false;
      if (GUARD_GROUP.has(a.part.id) && guardMoved) return false;
      return Math.hypot(clientX - a.x, clientY - a.y) <= a.radius;
    });
    const EPS = 1e-4;
    const visible = candidates.filter((a) =>
      !occluders.some((o) => o.part.id !== a.part.id && o.frontZ < a.frontZ - EPS));
    const pool = visible.length ? visible : candidates;
    pool.sort((a, b) =>
      (a.frontZ - b.frontZ)
      || (a.z - b.z)
      || (Math.hypot(clientX - a.x, clientY - a.y) - Math.hypot(clientX - b.x, clientY - b.y)));
    return pool[0].part;
  }

  /** Screen position + pick radius of one part (optionally one fastener
   *  instance), for precise automated checks and on-screen labels. */
  locatePart(state: RenderState, partId: number, instance?: number): {
    partId: number; instance: number; x: number; y: number; z: number;
    radius: number; ringInnerPx?: number; ringOuterPx?: number;
    color: [number, number, number, number];
  } | undefined {
    const hit = this.projectParts(state).find((a) =>
      a.part.id === partId && (instance === undefined || a.part.material === instance));
    if (!hit) return undefined;
    return {
      partId: hit.part.id, instance: hit.part.material,
      x: hit.x, y: hit.y, z: hit.z, radius: hit.radius,
      ringInnerPx: hit.ringInnerPx, ringOuterPx: hit.ringOuterPx, color: hit.part.color,
    };
  }

  /** Read back the actual RGBA pixel the visitor clicked, so the acceptance
   *  harness can cross-check the picked part against rendered pixels. The
   *  context uses preserveDrawingBuffer:false, so repaint the current state
   *  synchronously first; this readback draw is not a presented frame and does
   *  not move the frame counter. */
  readPixel(clientX: number, clientY: number): [number, number, number, number] {
    const gl = this.gl;
    const framesBefore = this.frames;
    if (this.lastState) this.draw(this.lastState);
    this.frames = framesBefore;
    (window as unknown as { __pumpFrames?: number }).__pumpFrames = this.frames;
    const bounds = this.canvas.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const px = Math.max(0, Math.min(this.canvas.width - 1, Math.round((clientX - bounds.left) * dpr)));
    const py = Math.max(0, Math.min(this.canvas.height - 1, Math.round((bounds.height - (clientY - bounds.top)) * dpr)));
    const out = new Uint8Array(4);
    gl.readPixels(px, py, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, out);
    return [out[0], out[1], out[2], out[3]];
  }

  /** One full-frame RGBA readback (single repaint + single readPixels), used
   *  by the harness to locate highlight pixels without per-point repaints. The
   *  destination buffer is reused so repeated checks never allocate ~1 MB. */
  private readbackBuf: Uint8Array | undefined;
  readAll(): { width: number; height: number; rgba: Uint8Array } {
    const gl = this.gl;
    if (this.lastState) {
      const before = this.frames;
      this.draw(this.lastState);
      this.frames = before;
    }
    const size = this.canvas.width * this.canvas.height * 4;
    if (!this.readbackBuf || this.readbackBuf.length !== size) this.readbackBuf = new Uint8Array(size);
    gl.readPixels(0, 0, this.canvas.width, this.canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, this.readbackBuf);
    return { width: this.canvas.width, height: this.canvas.height, rgba: this.readbackBuf };
  }

  /** CSS-pixel bounding rect of the canvas, for frame-pixel coordinate math. */
  canvasRect() { return this.canvas.getBoundingClientRect(); }

  draw(state: RenderState): boolean {
    const gl = this.gl;
    if (this.lost || gl.isContextLost()) return false;
    const home = this.meshes.get(state.model + ":home");
    const detail = this.meshes.get(state.model + ":detail");
    if (!home) return false;
    this.lastState = state;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const width = Math.max(1, Math.round(this.canvas.clientWidth * dpr));
    const height = Math.max(1, Math.round(this.canvas.clientHeight * dpr));
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    gl.viewport(0, 0, width, height);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    const focus = Math.max(0, Math.min(1, state.focus));
    const { mvp, eye } = this.camera(focus);

    gl.useProgram(this.program);
    gl.uniformMatrix4fv(this.u.uMVP, false, mvp);
    gl.uniform3f(this.u.uEye, eye[0], eye[1], eye[2]);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

    const open = Math.max(0, Math.min(1, state.guardOpen));
    const guardM = this.guardMatrixCached(open);
    const guardMoved = open > 0.02;
    const showInternals = detail !== undefined && (state.step > 0 || open > 0.55);
    const presence = state.presence;

    const drawMesh = (mesh: MeshGpu, isDetail: boolean) => {
      gl.bindVertexArray(mesh.vao);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, mesh.indexBuffer);
      for (const part of mesh.parts) {
        if (isDetail && !showInternals) continue;
        if (isDetail && state.step === 0 && open < 0.55) continue;
        const attached = (part.flags & FLAG_ATTACH_GUARD) !== 0;
        // Reuse the shared identity matrix for stationary parts instead of
        // allocating a fresh Float32Array per part per frame (GC pressure).
        let model: Float32Array;
        if (attached && !isDetail && guardMoved) {
          model = guardM;
        } else {
          model = IDENTITY;
        }
        // the nameplate plaque lives on the guard
        if (part.id === 7 && guardMoved) model = guardM;
        // o-ring/bolts on the guard ring move with the guard
        if ((part.flags & FLAG_ATTACH_GUARD) !== 0 && guardMoved) model = guardM;

        gl.uniformMatrix4fv(this.u.uModel, false, model);
        gl.uniform1f(this.u.uAngle, state.angle);
        gl.uniform3f(this.u.uOffset, part.cx, part.cy, part.cz);
        gl.uniform1f(this.u.uScale, part.scale);
        gl.uniform3f(this.u.uColor, part.color[0] / 255, part.color[1] / 255, part.color[2] / 255);
        gl.uniform1f(this.u.uAlpha, part.color[3] / 255);
        gl.uniform1f(this.u.uPresence, presence);
        const isFastener = FASTENER_PART_IDS.has(part.id);
        // Merged fastener parts are never whole-tinted; a single instance gets
        // the separate highlight ring (see drawInstanceRing).
        const isSelected = !isFastener
          && state.selectedPart === part.id
          && (state.selectedInstance === undefined || state.selectedInstance === part.material);
        gl.uniform1f(this.u.uSelected, isSelected ? 1 : 0);
        gl.uniform1f(this.u.uMetal, (part.flags & FLAG_METAL) !== 0 ? 1 : 0);
        gl.drawElements(gl.TRIANGLES, part.indexCount, gl.UNSIGNED_SHORT, part.indexStart * 2);
      }
      gl.bindVertexArray(null);
    };

    drawMesh(home, false);
    if (detail) drawMesh(detail, true);
    // Single-instance fastener highlight (annulus), drawn last so it reads on
    // top of the merged fastener geometry but still obeys the depth test.
    gl.disable(gl.CULL_FACE);
    this.drawInstanceRing(state, guardM, guardMoved);
    gl.enable(gl.CULL_FACE);

    this.frames += 1;
    (window as unknown as { __pumpFrames?: number }).__pumpFrames = this.frames;
    return true;
  }
}
