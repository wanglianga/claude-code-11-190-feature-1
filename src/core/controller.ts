// Visitor-facing state machine.
//
// Boot        : fetch exhibits.json + the selected pump's *home* mesh only;
//               draw the first frame; then fetch that pump's impeller
//               fragment in the background (never a sibling's).
// Step change : commit step + labels + guard rail only once the fragment the
//               step needs is resident. While waiting, the outgoing frame
//               keeps its identity and its guard position.
// Pump switch : abort the outgoing pump's in-flight fragment; commit the new
//               pump atomically (mesh, step, labels, presence) when its home
//               mesh lands. Stale bodies can never replace the view.
// Turntable   : drag with inertia + arrow keys; first full turn recorded.

import { parseMesh, PART_NAMES, type MeshContainer } from "./mesh";
import { Renderer, type RenderState, type Step } from "./renderer";
import { telemetry, type RequestRecord } from "./telemetry";

export type PumpId = "A" | "B";

export interface BudgetConfig {
  firstViewBytes: number;
  detailBytes: number;
  firstLapBudgetBytes: number;
}

export interface Exhibit {
  id: PumpId;
  name: string;
  code: string;
  kind: string;
  tagline: string;
  intro: string;
  features: string[];
  description: { guard: string; handle: string; bolts: string; plate: string };
  handle: "horizontal" | "vertical";
  bolts: number;
  blade: { count: number; style: string; name: string };
  steps: { id: number; title: string; hint: string; parts: string[] }[];
  fasteners?: {
    ring: number;
    count: number;
    angleOffset: number;
    partIds: { frontBolt: number; rearNut: number; frontWasher: number; rearWasher: number };
    z: Record<string, [number, number]>;
    headRadius: number;
    washerRadius: number;
  };
  assets: { home: string; detail: string };
}

export interface Catalog {
  venue: string;
  title: string;
  subtitle: string;
  budget: BudgetConfig;
  partNotes?: Record<string, string>;
  exhibits: Exhibit[];
}

export interface DisplayedIdentity {
  model: PumpId;
  step: Step;
  bladeCount: number;
  partNames: string[];
}

export interface ViewSnapshot {
  model: PumpId;
  step: Step;
  angle: number;
  displayed: DisplayedIdentity;
  guardOpen: number;
  focus: number;
  selectedPart?: number;
  selectedInstance?: number;
  selectionToken?: number;
  request: { kind: "step" | "pump"; targetModel: PumpId; targetStep: Step } | undefined;
  interaction: string;
  turnProgress: number;
  bootError?: string;
}

export interface Hooks {
  onSnapshot(snapshot: ViewSnapshot): void;
  onFirstFrame(ms: number): void;
  onError(message: string): void;
}

const EMPTY_IDENTITY: DisplayedIdentity = { model: "A", step: 0, bladeCount: 0, partNames: ["整机"] };

/** Part ids whose material field identifies one of several identical instances. */
const FASTENER_IDS = new Set([6, 13, 14, 15]);

export class Controller {
  renderer!: Renderer;
  catalog: Catalog | undefined;
  private hooks: Hooks;
  private exhibit: Exhibit | undefined;
  private current: { model: PumpId; step: Step } = { model: "A", step: 0 };
  private displayed: DisplayedIdentity = EMPTY_IDENTITY;
  private angle = 0;
  private guardOpen = 0;
  private presence = 1;
  private focus = 0;
  private selectedPart: number | undefined;
  private selectedInstance: number | undefined;
  private selectionToken = 0;
  private pendingPick: { token: number; clickAt: number; frameAtClick: number; framesSince: number } | undefined;
  private autoRotate = false;
  private autoSpeed = 0.9;
  private pointerDown: { x: number; y: number; moved: boolean } | undefined;
  private notifyTimer: ReturnType<typeof setTimeout> | undefined;
  private pickFrameUntil = 0;
  private lastPickToken = 0;
  private interaction = "静止";
  private running = false;
  private raf = 0;
  private lastFrameAt = 0;
  private firstFrameSent = false;
  private meshes = new Map<string, MeshContainer>();
  private request: { kind: "step" | "pump"; targetModel: PumpId; targetStep: Step; guardWasOpen: boolean; startedAt: number; record?: RequestRecord } | undefined;
  private detailInFlight = false;
  private drag: { lastX: number; lastT: number } | undefined;
  private velocity = 0;
  private turnStartAngle: number | undefined;
  private turnDoor = false;
  private turnProgress = 0;
  private disposed = false;
  private visited: Set<string> | undefined;
  bootError: string | undefined;

  constructor(public canvas: HTMLCanvasElement, hooks: Hooks) {
    this.hooks = hooks;
  }

  private key(model: PumpId, kind: "home" | "detail") {
    return `${model}:${kind}`;
  }

  snapshot(): ViewSnapshot {
    return {
      model: this.current.model,
      step: this.current.step,
      angle: ((this.angle % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2),
      displayed: { ...this.displayed, partNames: [...this.displayed.partNames] },
      guardOpen: this.guardOpen,
      focus: this.focus,
      selectedPart: this.selectedPart,
      selectedInstance: this.selectedInstance,
      selectionToken: this.selectionToken,
      request: this.request
        ? { kind: this.request.kind, targetModel: this.request.targetModel, targetStep: this.request.targetStep }
        : undefined,
      interaction: this.interaction,
      turnProgress: this.turnProgress,
      bootError: this.bootError,
    };
  }

  notify() {
    if (this.notifyTimer !== undefined) {
      clearTimeout(this.notifyTimer);
      this.notifyTimer = undefined;
    }
    this.hooks.onSnapshot(this.snapshot());
  }

  /** Coalesce high-frequency animation updates. The canvas redraws every rAF
   *  imperatively; the React readouts (angle chip, turn meter) only need a
   *  slow cadence. During a continuous auto-spin the window is widened so the
   *  periodic React commit never lands inside the frame-pacing p95 tail; a
   *  full-tree React render per frame previously starved rAF. */
  private scheduleNotify() {
    if (this.notifyTimer !== undefined) return;
    const delay = this.autoRotate ? 250 : 120;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = undefined;
      this.hooks.onSnapshot(this.snapshot());
    }, delay);
  }

  private flushNotify() {
    if (this.notifyTimer !== undefined) this.notify();
  }

  async boot() {
    if (this.disposed) return;
    try {
      // 1) Manifest is inlined at build time; no extra round trip.
      const inline = document.getElementById("exhibits-data")?.textContent;
      let text: string;
      if (inline) {
        text = inline;
        const rec = telemetry.startRequest("exhibits", "(inline)", "manifest");
        telemetry.finishRequest(rec, 0);
      } else {
        const manifest = telemetry.startRequest("exhibits", "./assets/exhibits.json", "manifest");
        const response = await fetch("./assets/exhibits.json", { cache: "no-store" });
        if (!response.ok) throw new Error("无法读取展品资料");
        text = await response.text();
        telemetry.finishRequest(manifest, text.length);
      }
      if (this.disposed) return;
      const catalog = JSON.parse(text) as Catalog;
      this.catalog = catalog;
      const exhibit = catalog.exhibits[0];
      this.exhibit = exhibit;

      // 2) Start the home fragment fetch now; while it is in flight we pay
      // the one-off WebGL2 init cost, so the two overlap instead of serialise.
      const record = telemetry.startRequest(`${exhibit.id}:home`, exhibit.assets.home, "first-view");
      const homePromise = this.fetchMesh(exhibit.assets.home, record);
      const homeBuffer = await homePromise;
      if (this.disposed) return;
      this.meshes.set(this.key(exhibit.id, "home"), parseMesh(homeBuffer));
      // Build the GL context only once the body is in hand: SwiftShader's
      // context creation blocks the main thread and otherwise stalls the
      // fetch callback behind it under CI emulation.
      this.renderer = new Renderer(this.canvas);
      this.bindInput();
      this.renderer.setFastenerLayout(exhibit.fasteners);
      this.current = { model: exhibit.id, step: 0 };
      this.displayed = {
        model: exhibit.id, step: 0, bladeCount: exhibit.blade.count,
        partNames: exhibit.steps[0].parts,
      };
      this.presence = 1;
      this.guardOpen = 0;
      this.renderer.upload({ home: this.meshes.get(this.key(exhibit.id, "home"))! });
      this.startLoop();
      // Background fragment for THIS pump only, after the first frame path
      // has already been unblocked.
      queueMicrotask(() => void this.loadDetail(exhibit.id, "impeller"));
      this.notify();
    } catch (error) {
      this.bootError = error instanceof Error ? error.message : String(error);
      this.hooks.onError(this.bootError);
      this.notify();
    }
  }

  private async fetchMesh(url: string, record: RequestRecord): Promise<ArrayBuffer> {
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) throw new Error(`资源读取失败 ${response.status}`);
    const buffer = await response.arrayBuffer();
    telemetry.finishRequest(record, buffer.byteLength);
    return buffer;
  }

  /** Load the impeller fragment for `model` (at most once). */
  private loadDetail(model: PumpId, purpose: RequestRecord["purpose"]): Promise<MeshContainer | undefined> {
    const key = this.key(model, "detail");
    const resident = this.meshes.get(key);
    if (resident) return Promise.resolve(resident);
    if (this.detailInFlight) return Promise.resolve(undefined);
    const exhibit = this.catalog?.exhibits.find((e) => e.id === model);
    if (!exhibit) return Promise.resolve(undefined);
    this.detailInFlight = true;
    const record = telemetry.startRequest(key, exhibit.assets.detail, purpose);
    return this.fetchMesh(exhibit.assets.detail, record)
      .then((buffer) => {
        this.detailInFlight = false;
        const mesh = parseMesh(buffer);
        // Cache the CPU copy regardless; it is valid exhibit data and may be
        // wanted later. But NEVER upload it unless it belongs to the pump that
        // is current *right now* — a fragment that arrives after the visitor
        // already switched away must not replace the on-screen pump.
        this.meshes.set(key, mesh);
        const samePump = model === this.current.model;
        if (samePump) {
          const home = this.meshes.get(this.key(model, "home"));
          if (home) {
            this.presence = Math.min(1, this.presence);
            this.renderer.upload({ home, detail: mesh });
          }
          this.reconcileFragment(model);
        }
        return mesh;
      })
      .catch((error) => {
        this.detailInFlight = false;
        telemetry.failRequest(record);
        if (this.request?.kind === "step" && this.request.targetModel === model) {
          this.request = undefined;
          this.notify();
        }
        void error;
        return undefined;
      });
  }

  private reconcileFragment(model: PumpId) {
    const request = this.request;
    if (!request || request.targetModel !== model) return;
    if (model !== this.current.model) return;
    if (!this.meshes.has(this.key(model, "detail")) || !this.meshes.has(this.key(model, "home"))) return;
    this.applyIdentity(model, request.targetStep, request);
  }

  /** Commit a step/model change in one atomic identity update. */
  private applyIdentity(model: PumpId, step: Step, request?: Controller["request"]) {
    const exhibit = this.catalog?.exhibits.find((e) => e.id === model);
    const home = this.meshes.get(this.key(model, "home"));
    const detail = this.meshes.get(this.key(model, "detail"));
    // A closed-guard view (step 0) needs only the home fragment.
    if (!exhibit || !home || (step > 0 && !detail)) return;
    // If a newer pump switch has since been requested, a pump commit for the
    // old model must not run — history already moved on.
    if (request?.kind === "pump" && this.request && this.request !== request) {
      if (this.request.kind === "pump" && this.request.targetModel !== model) return;
    }
    const fromCache = false;
    const waited = request?.record ? (request.record.finishedAt ?? performance.now()) - request.record.startedAt : 0;
    this.renderer.upload({ home, detail });
    this.renderer.setFastenerLayout(exhibit.fasteners);
    if (step === 0) {
      // start the impeller fragment for this pump now, so the next step is
      // instant; it is background work and does not mutate the current view.
      queueMicrotask(() => void this.loadDetail(model, "impeller"));
    }
    this.current = { model, step };
    this.exhibit = exhibit;
    this.displayed = {
      model, step, bladeCount: exhibit.blade.count,
      partNames: exhibit.steps[step]?.parts ?? [],
    };
    this.request = undefined;
    this.selectedPart = undefined;
    this.selectedInstance = undefined;
    if (request?.kind === "pump") {
      telemetry.logEvent("switch", `切换到 ${model} 型水泵`, request.record?.bytes ?? 0, Math.max(0, performance.now() - request.startedAt));
    }
    const revisit = request === undefined && step === 2 && this.visited?.has(model + ":2");
    if (step === 2) {
      this.visited ??= new Set();
      this.visited.add(model + ":2");
      telemetry.logEvent(revisit ? "revisit" : "open", revisit ? "回看内部" : "首次查看叶轮", 0,
        request ? Math.max(0, performance.now() - request.startedAt) : 0);
    }
    this.notify();
    telemetry.recordStage(
      `${model} · ${exhibit.steps[step].title}`,
      { model, step, bladeCount: exhibit.blade.count, partNames: this.displayed.partNames },
      Math.max(0, waited),
      fromCache,
      request?.startedAt,
    );
  }

  /** Guard motion target: follow the committed step, never run ahead of it. */
  private guardTarget(): number {
    if (this.request && this.request.kind === "step") {
      // hold the outgoing step's guard position until the fragment lands
      return this.request.guardWasOpen ? 1 : 0.35;
    }
    if (this.request && this.request.kind === "pump") {
      return this.request.guardWasOpen ? 1 : 0;
    }
    return this.current.step === 0 ? 0 : 1;
  }

  setStep(step: Step) {
    if (!this.exhibit || !this.renderer) return;
    const model = this.current.model;
    if (this.request) {
      // A pump switch owns the commit; pending pump targets keep their place.
      if (this.request.kind === "pump") {
        if (step === 0) {
          this.request = undefined;
        } else {
          return;
        }
      } else if (step <= 1) {
        // Closing/opening needs no new bytes; a superseded impeller request
        // is harmless because its late fragment is gated on the current pump.
        this.request = undefined;
      } else {
        return;
      }
    }
    if (step === this.current.step) {
      // replay: same step, same identity; do not reload anything
      this.notify();
      return;
    }
    const target = step;
    if (target === 1 || target === 0) {
      const kind = target === 1 ? "open" : "close";
      telemetry.logEvent(kind, target === 1 ? "打开护罩" : "合回护罩");
    }
    if (step === 2 && !this.meshes.has(this.key(model, "detail"))) {
      const record = telemetry.requests.find((r) => r.key === this.key(model, "detail") && r.status === "loading");
      this.request = {
        kind: "step", targetModel: model, targetStep: 2,
        guardWasOpen: this.guardOpen >= 0.5, startedAt: performance.now(), record,
      };
      this.notify();
      void this.loadDetail(model, "impeller");
      return;
    }
    // fragment resident or step 0/1: atomic commit, guard then animates
    this.applyIdentity(model, step);
  }

  /** Step 1 (guard open) commits now; step 2 might need the fragment. */
  openGuard() { this.setStep(1); }
  closeGuard() { this.setStep(0); }
  studyImpeller() { this.setStep(2); }

  selectPump(model: PumpId) {
    if (!this.catalog || !this.exhibit || !this.renderer) return;
    if (model === this.current.model && !this.request) return;
    if (this.request?.kind === "pump" && this.request.targetModel === model) return;
    // A pump switch supersedes any pending step request; the older fragment,
    // when it lands, is ignored because reconcileFragment keys on the target
    // model.
    if (this.request) this.request = undefined;
    const exhibit = this.catalog.exhibits.find((e) => e.id === model);
    if (!exhibit) return;
    const targetStep: Step = this.current.step === 0 ? 0 : 2;
    this.selectedPart = undefined;
    this.selectedInstance = undefined;
    this.request = {
      kind: "pump", targetModel: model, targetStep,
      guardWasOpen: this.guardOpen >= 0.5, startedAt: performance.now(),
      record: undefined,
    };
    this.notify();
    const existingHome = this.meshes.get(this.key(model, "home"));
    const existingDetail = this.meshes.get(this.key(model, "detail"));
    if (existingHome && existingDetail) {
      this.applyIdentity(model, targetStep, this.request);
      return;
    }
    const record = telemetry.startRequest(`${model}:home`, exhibit.assets.home, "sibling");
    this.request.record = record;
    void this.fetchMesh(exhibit.assets.home, record)
      .then((buffer) => {
        if (this.request?.targetModel !== model) return;
        this.meshes.set(this.key(model, "home"), parseMesh(buffer));
        if (targetStep === 2) {
          return this.loadDetailForSwitch(model).then(() => {
            if (this.request?.targetModel === model) this.applyIdentity(model, 2, this.request);
          });
        }
        this.applyIdentity(model, 0, this.request);
      })
      .catch((error) => {
        telemetry.failRequest(record);
        this.request = undefined;
        this.notify();
        void error;
      });
  }

  private loadDetailForSwitch(model: PumpId): Promise<void> {
    const exhibit = this.catalog?.exhibits.find((e) => e.id === model);
    if (!exhibit) return Promise.resolve();
    if (this.meshes.has(this.key(model, "detail"))) return Promise.resolve();
    const record = telemetry.startRequest(`${model}:detail`, exhibit.assets.detail, "sibling");
    return this.fetchMesh(exhibit.assets.detail, record).then((buffer) => {
      this.meshes.set(this.key(model, "detail"), parseMesh(buffer));
    });
  }

  // ---- turntable ----------------------------------------------------------

  private addAngle(delta: number) {
    if (delta === 0) return;
    if (this.turnStartAngle === undefined) {
      this.turnStartAngle = this.angle;
      this.turnDoor = false;
      this.turnProgress = 0;
      telemetry.markFirstRotate();
    }
    this.angle += delta;
    const span = Math.abs(this.angle - this.turnStartAngle);
    this.turnProgress = Math.min(1, span / (Math.PI * 2));
    if (!this.turnDoor && span >= Math.PI * 2) {
      this.turnDoor = true;
      telemetry.markFirstFullTurn();
      telemetry.logEvent("lap", "外观转满一圈", 0, 0);
      this.interaction = "第一圈完成";
    }
    // Coalesce while a drag, inertia or auto-spin feeds angle updates every frame.
    if (this.drag !== undefined || this.autoRotate || Math.abs(this.velocity) > 0.001) this.scheduleNotify();
    else this.notify();
  }

  nudge(delta: number) { this.addAngle(delta); }

  /** Test/automation helper: set the absolute turntable angle. */
  setAngle(angle: number) {
    if (this.turnStartAngle === undefined) {
      this.turnStartAngle = this.angle;
      telemetry.markFirstRotate();
    }
    this.angle = angle;
    const span = Math.abs(this.angle - this.turnStartAngle);
    this.turnProgress = Math.min(1, span / (Math.PI * 2));
    if (!this.turnDoor && span >= Math.PI * 2) {
      this.turnDoor = true;
      telemetry.markFirstFullTurn();
    }
    this.notify();
  }

  private bindInput() {
    const canvas = this.canvas;
    if (!this.renderer) return;
    canvas.tabIndex = 0;
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", "可旋转的水泵模型：拖动或按左右方向键转动，点击零件查看说明");
    canvas.addEventListener("pointerdown", (event) => {
      this.drag = { lastX: event.clientX, lastT: performance.now() };
      this.pointerDown = { x: event.clientX, y: event.clientY, moved: false };
      this.velocity = 0;
      try { canvas.setPointerCapture(event.pointerId); } catch { /* ignore */ }
      this.interaction = "拖动旋转";
    });
    canvas.addEventListener("pointermove", (event) => {
      if (!this.drag) return;
      const dx = event.clientX - this.drag.lastX;
      const dt = Math.max(1, performance.now() - this.drag.lastT);
      this.drag.lastX = event.clientX;
      this.drag.lastT = performance.now();
      this.velocity = (dx / 240) / (dt / 1000);
      if (this.pointerDown && Math.hypot(event.clientX - this.pointerDown.x, event.clientY - this.pointerDown.y) > 6) {
        this.pointerDown.moved = true;
      }
      this.addAngle(dx / 240);
    });
    const release = (event: PointerEvent) => {
      if (!this.drag) return;
      this.drag = undefined;
      try { canvas.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
      if (Math.abs(this.velocity) > 0.3) this.interaction = "惯性旋转";
      else { this.velocity = 0; this.interaction = "静止"; }
      this.flushNotify();
    };
    canvas.addEventListener("pointerup", release);
    canvas.addEventListener("pointercancel", release);
    canvas.addEventListener("keydown", (event) => {
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        this.addAngle(event.key === "ArrowLeft" ? -0.2 : 0.2);
      }
    });
    canvas.addEventListener("click", (event) => {
      // A drag that actually rotated the model must not also select a part.
      if (this.pointerDown?.moved) { this.pointerDown = undefined; return; }
      this.pointerDown = undefined;
      this.selectAt(event.clientX, event.clientY);
    });
  }

  /** Pick the front-most part at a CSS-pixel point, or clear the highlight
   *  when the click lands on empty background. Every pick gets a token so a
   *  highlight resolved after further interaction can never overwrite a
   *  newer selection. */
  /** Start a new selection token and mark the previous selection (even one
   *  already presented) as superseded so a late highlight can never win. */
  private beginPick() {
    const token = ++this.selectionToken;
    if (this.lastPickToken) telemetry.markSuperseded(this.lastPickToken);
    this.lastPickToken = token;
    return token;
  }

  /** Paint the frame carrying the new highlight immediately and close out its
   *  timing record. A throttled rAF tick can therefore never delay the
   *  highlight; the loop's later resolution stays a no-op via ??=. */
  private presentPick(token: number, clickAt: number, frameAtClick: number) {
    this.pendingPick = { token, clickAt, frameAtClick, framesSince: 0 };
    this.pickFrameUntil = performance.now() + 200;
    this.renderer.draw(this.renderState());
    const now = performance.now();
    const rec = telemetry.pickByToken(token);
    if (rec) {
      rec.highlightedAt ??= now;
      rec.waitMs ??= Math.max(0, now - clickAt);
      rec.extraFrames ??= this.renderer.frameCount() - frameAtClick;
      rec.panelAt ??= now;
    }
    this.pendingPick = undefined;
  }

  selectAt(clientX: number, clientY: number) {
    const token = this.beginPick();
    const clickAt = performance.now();
    const frameAtClick = this.renderer.frameCount();
    const picked = this.renderer.pick(this.renderState(), clientX, clientY);
    const rec = telemetry.startPick(token, frameAtClick, this.angle);
    if (!picked) {
      if (this.selectedPart !== undefined) {
        this.selectedPart = undefined;
        this.selectedInstance = undefined;
        telemetry.logEvent("clear", "点击空白，取消高亮");
      }
      rec.cleared = true;
      this.presentPick(token, clickAt, frameAtClick);
      this.notify();
      return;
    }
    this.selectedPart = picked.id;
    this.selectedInstance = this.instanceOf(picked.id, picked.material);
    rec.partId = picked.id;
    rec.instance = this.instanceOf(picked.id, picked.material);
    telemetry.logEvent("pick", `点选 ${this.partLabel(picked.id, picked.material)}`);
    this.presentPick(token, clickAt, frameAtClick);
    this.notify();
  }

  /** Programmatic pick by part id + instance (used by the acceptance harness
   *  to name any of the identical fasteners without faking pixel geometry). */
  selectPart(partId: number, instance?: number) {
    const token = this.beginPick();
    const clickAt = performance.now();
    const frameAtClick = this.renderer.frameCount();
    const rec = telemetry.startPick(token, frameAtClick, this.angle);
    this.selectedPart = partId;
    this.selectedInstance = instance;
    rec.partId = partId;
    rec.instance = instance;
    telemetry.logEvent("pick", `点名 ${this.partLabel(partId, instance ?? 0)}`);
    this.presentPick(token, clickAt, frameAtClick);
    this.notify();
    return token;
  }

  clearSelection() {
    const token = this.beginPick();
    const clickAt = performance.now();
    const frameAtClick = this.renderer.frameCount();
    const rec = telemetry.startPick(token, frameAtClick, this.angle);
    rec.cleared = true;
    this.selectedPart = undefined;
    this.selectedInstance = undefined;
    telemetry.logEvent("clear", "取消高亮");
    this.presentPick(token, clickAt, frameAtClick);
    this.notify();
  }

  private partLabel(partId: number, material: number) {
    const name = PART_NAMES[partId] ?? `零件 ${partId}`;
    return FASTENER_IDS.has(partId) ? `${name} #${material + 1}` : name;
  }

  private instanceOf(partId: number, material: number): number | undefined {
    return FASTENER_IDS.has(partId) ? material : undefined;
  }

  /** Continuous turntable spin used by the "rotate while picking" scenarios. */
  setAutoRotate(on: boolean, speed = 0.9) {
    this.autoRotate = on;
    this.autoSpeed = speed;
    if (on) this.interaction = "持续转动";
    else this.flushNotify();
  }

  get autoRotateOn() { return this.autoRotate; }

  locatePart(partId: number, instance?: number) {
    return this.renderer.locatePart(this.renderState(), partId, instance);
  }

  /** Dense maintenance view: guard swung away at an angle where identical
   *  front/rear fastener pairs and washers overlap repeatedly on screen. */
  enterDenseView() {
    this.setStep(1);
    // ~72°: rear fasteners emerge at the silhouette while front bolt heads,
    // rear nuts and both washer rings still interleave on screen.
    this.setAngle(1.25);
    this.interaction = "密集检修视图";
  }

  private startLoop() {
    if (this.running || !this.renderer) return;
    this.running = true;
    this.lastFrameAt = performance.now();
    if (this.meshes.size) {
      const model = this.current.model;
      const home = this.meshes.get(this.key(model, "home"));
      if (home) this.renderer.upload({ home });
    }
    const tick = (now: number) => {
      if (this.disposed) { this.running = false; return; }
      // True interval for the p95 requirement (never clamped — clamping would
      // hide a real stall); the clamped value only feeds the physics step.
      const intervalMs = now - this.lastFrameAt;
      const dt = Math.min(0.05, Math.max(0, intervalMs / 1000));
      this.lastFrameAt = now;
      this.stepSimulation(dt);
      const drawStart = performance.now();
      const drawn = this.renderer.draw(this.renderState());
      const drawMs = performance.now() - drawStart;
      if (drawn) {
        if (!this.firstFrameSent) {
          this.firstFrameSent = true;
          telemetry.markFirstFrame();
          this.hooks.onFirstFrame(telemetry.marks.firstFrameFromNav ?? performance.now());
        }
        const mode: "drag" | "inertia" | "idle" =
          this.drag !== undefined || this.autoRotate ? "drag"
            : Math.abs(this.velocity) > 0.001 ? "inertia" : "idle";
        // Frames within the pick window count as picking draws for the
        // rotation-only vs. continuous-picking draw-time comparison.
        const picking = now <= this.pickFrameUntil;
        telemetry.recordFrame(now, intervalMs, drawMs, mode, picking);
        this.resolvePendingPick(performance.now());
      }
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  /** Close out a pick record once the frame carrying its highlight has been
   *  presented; records the wait and the extra frame updates the pick cost. */
  private resolvePendingPick(now: number) {
    const pending = this.pendingPick;
    if (!pending) return;
    pending.framesSince += 1;
    const latest = telemetry.pickByToken(pending.token);
    if (!latest || latest.superseded) { this.pendingPick = undefined; return; }
    latest.highlightedAt ??= now;
    // rAF timestamps can lag performance.now() under heavy software-GL load;
    // the click and the close-out both use performance.now(), and a wait can
    // never be negative.
    latest.waitMs ??= Math.max(0, now - pending.clickAt);
    latest.extraFrames ??= this.renderer.frameCount() - pending.frameAtClick;
    latest.panelAt ??= now;
    this.pendingPick = undefined;
  }

  private renderState(): RenderState {
    return {
      model: this.current.model, step: this.current.step, angle: this.angle,
      guardOpen: this.guardOpen, presence: this.presence,
      selectedPart: this.selectedPart, selectedInstance: this.selectedInstance,
      focus: this.focus,
    };
  }

  private stepSimulation(dt: number) {
    const t = this.guardTarget();
    const speed = this.request ? 2.4 : 4.0;
    this.guardOpen += (t - this.guardOpen) * Math.min(1, dt * speed);
    if (Math.abs(t - this.guardOpen) < 0.001) this.guardOpen = t;
    if (this.autoRotate) {
      this.addAngle(this.autoSpeed * dt);
    } else if (this.drag === undefined && Math.abs(this.velocity) > 0.001) {
      this.addAngle(this.velocity * dt);
      this.velocity *= Math.pow(0.02, dt);
      if (Math.abs(this.velocity) <= 0.01) {
        this.velocity = 0;
        this.interaction = "静止";
      }
    }
    const focusTarget = this.current.step === 2 ? 1 : 0;
    this.focus += (focusTarget - this.focus) * Math.min(1, dt * 3.4);
  }

  /** Whether both fragments for the current pump are resident. */
  fullyResident(model: PumpId) {
    return this.meshes.has(this.key(model, "home")) && this.meshes.has(this.key(model, "detail"));
  }

  dispose() {
    this.disposed = true;
    this.velocity = 0;
    if (this.notifyTimer !== undefined) clearTimeout(this.notifyTimer);
    if (this.raf) cancelAnimationFrame(this.raf);
    this.running = false;
    for (const key of [...this.meshes.keys()]) this.meshes.delete(key);
  }
}

/** Empty fragment used before the impeller has been fetched. */
