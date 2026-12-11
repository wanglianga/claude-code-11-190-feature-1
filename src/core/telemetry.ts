// Telemetry: exact response bodies, stage waits, and the displayed-scene
// identity. The React panel and the automated harness read this same store.

export interface RequestRecord {
  id: number;
  key: string;
  url: string;
  bytes: number;
  startedAt: number;
  finishedAt?: number;
  status: "loading" | "ok" | "error" | "aborted";
  purpose: "manifest" | "first-view" | "impeller" | "sibling" | "other";
  fromCache?: boolean;
}

export interface EventRecord {
  id: number;
  at: number;
  kind: "lap" | "open" | "close" | "revisit" | "switch" | "rapid" | "pick" | "clear";
  detail: string;
  bytes: number;
  waitMs: number;
}

export interface PickRecord {
  id: number;
  token: number;
  at: number;
  partId?: number;
  instance?: number;
  cleared: boolean;
  appliedAt: number;
  highlightedAt?: number;
  panelAt?: number;
  /** click → frame whose pixels carry the new highlight */
  waitMs?: number;
  /** frame updates between the click and the highlighted frame */
  extraFrames?: number;
  frameAtClick: number;
  angle: number;
  /** a newer selection landed before this one was displayed */
  superseded: boolean;
}

export interface FrameSample {
  at: number;
  dt: number;
  drawMs: number;
  mode: "drag" | "inertia" | "idle";
  picking: boolean;
}

const RING = 2400;
const MODE_CODE = { drag: 0, inertia: 1, idle: 2 } as const;

export interface StageRecord {
  id: number;
  name: string;
  startedAt: number;
  endedAt?: number;
  model: string;
  step: number;
  bladeCount: number;
  partNames: string[];
  waitedBytes: number;
  fromCache: boolean;
}

export interface Marks {
  bootAt: number;
  navStart?: number;
  firstFrameFromNav?: number;
  firstFrameAt?: number;
  panelAt?: number;
  firstRotateAt?: number;
  firstFullTurnAt?: number;
}

const listeners = new Set<() => void>();
let emitScheduled = false;

function emit() {
  if (emitScheduled) return;
  emitScheduled = true;
  queueMicrotask(() => {
    emitScheduled = false;
    for (const fn of listeners) fn();
  });
}

class Telemetry {
  bootAt = performance.now();
  requests: RequestRecord[] = [];
  stages: StageRecord[] = [];
  events: EventRecord[] = [];
  picks: PickRecord[] = [];
  // Preallocated fixed-capacity ring for frame samples: recordFrame must stay
  // allocation-free (a per-frame object + array shift() caused GC stalls under
  // the 4x-CPU acceptance run).
  private fAt = new Float64Array(RING);
  private fDt = new Float32Array(RING);
  private fDraw = new Float32Array(RING);
  private fMode = new Uint8Array(RING);
  private fPick = new Uint8Array(RING);
  private fHead = 0;
  private fCount = 0;
  marks: Marks = { bootAt: performance.now() };
  private nextPick = 1;
  private nextEvent = 1;
  private nextRequest = 1;
  private nextStage = 1;

  subscribe(fn: () => void): () => void {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  reset() {
    this.requests = [];
    this.stages = [];
    this.events = [];
    this.picks = [];
    this.fHead = 0;
    this.fCount = 0;
    this.marks = { bootAt: this.bootAt };
    emit();
  }

  // ---- picking ------------------------------------------------------------

  startPick(token: number, frameAtClick: number, angle: number): PickRecord {
    const rec: PickRecord = {
      id: this.nextPick++,
      token,
      at: performance.now(),
      cleared: false,
      appliedAt: performance.now(),
      frameAtClick,
      angle,
      superseded: false,
    };
    this.picks.push(rec);
    if (this.picks.length > 200) this.picks.shift();
    emit();
    return rec;
  }

  finishPick(token: number, patch: Partial<PickRecord>) {
    const rec = [...this.picks].reverse().find((p) => p.token === token);
    if (!rec) return;
    Object.assign(rec, patch);
    emit();
  }

  markSuperseded(token: number) {
    const rec = this.picks.find((p) => p.token === token);
    // A selection replaced by a newer one is "superseded" whether or not its
    // own highlight frame had already been presented.
    if (rec) rec.superseded = true;
  }

  pickByToken(token: number): PickRecord | undefined {
    return this.picks.find((p) => p.token === token);
  }

  // ---- frame pacing -------------------------------------------------------

  recordFrame(at: number, dt: number, drawMs: number, mode: FrameSample["mode"], picking: boolean) {
    const i = this.fHead;
    this.fAt[i] = at;
    this.fDt[i] = dt;
    this.fDraw[i] = drawMs;
    this.fMode[i] = MODE_CODE[mode];
    this.fPick[i] = picking ? 1 : 0;
    this.fHead = (i + 1) % RING;
    if (this.fCount < RING) this.fCount++;
  }

  /** Iterate current ring contents in chronological order (no per-frame cost). */
  private eachFrame(fn: (s: FrameSample) => void, mode?: FrameSample["mode"], since = 0) {
    const start = this.fCount < RING ? 0 : this.fHead;
    const modeCode = mode ? MODE_CODE[mode] : -1;
    for (let k = 0; k < this.fCount; k++) {
      const i = (start + k) % RING;
      if (this.fAt[i] < since) continue;
      if (modeCode >= 0 && this.fMode[i] !== modeCode) continue;
      const code = this.fMode[i];
      const m = (code === 0 ? "drag" : code === 1 ? "inertia" : "idle") as FrameSample["mode"];
      fn({ at: this.fAt[i], dt: this.fDt[i], drawMs: this.fDraw[i], mode: m, picking: this.fPick[i] === 1 });
    }
  }

  /** p95 interval of adjacent presented frames, optionally by mode. */
  frameStats(mode?: FrameSample["mode"], since = 0) {
    const dts: number[] = [], draws: number[] = [];
    let sum = 0;
    this.eachFrame((f) => { dts.push(f.dt); draws.push(f.drawMs); sum += f.dt; }, mode, since);
    if (!dts.length) return { count: 0, p95: undefined, max: undefined, mean: undefined, drawMs: undefined };
    dts.sort((a, b) => a - b);
    draws.sort((a, b) => a - b);
    const p95 = dts[Math.min(dts.length - 1, Math.floor(dts.length * 0.95))];
    const drawP95 = draws[Math.min(draws.length - 1, Math.floor(draws.length * 0.95))];
    return { count: dts.length, p95, max: dts[dts.length - 1], mean: sum / dts.length, drawMs: drawP95 };
  }

  /** Draw-time comparison: rotation-only vs. frames that also applied picks. */
  drawTimeReport() {
    const spin: number[] = [], picked: number[] = [];
    this.eachFrame((f) => (f.picking ? picked : spin).push(f.drawMs));
    const avg = (v: number[]) => (v.length ? v.reduce((n, x) => n + x, 0) / v.length : 0);
    const p95 = (v: number[]) => {
      if (!v.length) return 0;
      const s = [...v].sort((a, b) => a - b);
      return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))];
    };
    return {
      spin: { count: spin.length, meanMs: avg(spin), p95Ms: p95(spin) },
      picking: { count: picked.length, meanMs: avg(picked), p95Ms: p95(picked) },
    };
  }

  startRequest(key: string, url: string, purpose: RequestRecord["purpose"]): RequestRecord {
    const record: RequestRecord = {
      id: this.nextRequest++, key, url, bytes: 0, startedAt: performance.now(),
      status: "loading", purpose,
    };
    this.requests.push(record);
    emit();
    return record;
  }

  finishRequest(record: RequestRecord, bytes: number) {
    record.bytes = bytes;
    record.finishedAt = performance.now();
    record.status = "ok";
    emit();
    return record;
  }

  failRequest(record: RequestRecord) {
    record.finishedAt = performance.now();
    record.status = "error";
    emit();
  }

  receivedBytes(): number {
    return this.requests.reduce((sum, r) => (r.status === "ok" ? sum + r.bytes : sum), 0);
  }

  /** Bytes whose body finished before `until` (for first-lap accounting). */
  receivedBytesBefore(until: number | undefined): number {
    if (until === undefined) return this.receivedBytes();
    return this.requests.reduce(
      (sum, r) => (r.status === "ok" && (r.finishedAt ?? Infinity) <= until ? sum + r.bytes : sum), 0);
  }

  bytesForSuffix(suffix: string): number {
    return this.requests.reduce(
      (sum, r) => (r.status === "ok" && r.key.endsWith(suffix) ? sum + r.bytes : sum), 0);
  }

  loading(): RequestRecord[] {
    return this.requests.filter((r) => r.status === "loading");
  }

  /** Record the identity of a frame the visitor can actually see. */
  logEvent(kind: EventRecord["kind"], detail: string, bytes = 0, waitMs = 0) {
    this.events.push({ id: this.nextEvent++, at: performance.now(), kind, detail, bytes, waitMs });
    if (this.events.length > 200) this.events.shift();
    emit();
  }

  recordStage(name: string, identity: { model: string; step: number; bladeCount: number; partNames: string[] },
    waitedBytes: number, fromCache: boolean, since?: number): StageRecord {
    const stage: StageRecord = {
      id: this.nextStage++, name, startedAt: since ?? performance.now(),
      endedAt: performance.now(),
      model: identity.model, step: identity.step, bladeCount: identity.bladeCount,
      partNames: identity.partNames, waitedBytes, fromCache,
    };
    this.stages.push(stage);
    if (identity.partNames.length) emit();
    return stage;
  }

  markFirstFrame() {
    if (this.marks.firstFrameAt === undefined) {
      // Navigation-relative: the kiosk's requirement is about the visitor's
      // wait from page open, not from React mount.
      const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
      const t = performance.now();
      this.marks.firstFrameAt = t;
      this.marks.navStart = nav?.startTime ?? 0;
      this.marks.firstFrameFromNav = t;
      emit();
    }
  }

  markFirstRotate() {
    if (this.marks.firstRotateAt === undefined) {
      this.marks.firstRotateAt = performance.now();
      emit();
    }
  }

  markFirstFullTurn() {
    if (this.marks.firstFullTurnAt === undefined) {
      this.marks.firstFullTurnAt = performance.now();
      emit();
    }
  }

  snapshot() {
    return {
      bootAt: this.bootAt,
      receivedBytes: this.receivedBytes(),
      requests: this.requests.map((r) => ({ ...r })),
      stages: this.stages.map((s) => ({ ...s })),
      events: this.events.map((e) => ({ ...e })),
      picks: this.picks.map((p) => ({ ...p })),
      frames: this.frameStats(),
      drawTimes: this.drawTimeReport(),
      marks: { ...this.marks },
      impellerBytes: this.bytesForSuffix(":detail"),
      firstLapBytes: this.receivedBytesBefore(this.marks.firstFullTurnAt),
      siblingHomeBytes: this.requests
        .filter((r) => r.purpose === "sibling" && r.status === "ok")
        .reduce((sum, r) => sum + r.bytes, 0),
    };
  }
}

export const telemetry = new Telemetry();
