import { useEffect, useMemo, useRef, useState } from "react";
import { Controller, type Catalog, type ViewSnapshot } from "./core/controller";
import { telemetry } from "./core/telemetry";
import { InstrumentPanel } from "./ui/InstrumentPanel";
import { Guide } from "./ui/Guide";
import { PartNote } from "./ui/PartNote";
import { PART_NAMES } from "./core/mesh";

export interface TestApi {
  controller: Controller;
  telemetry: typeof telemetry;
  snapshot(): ViewSnapshot;
  catalog(): Catalog | undefined;
  turn(): void;
  open(): void;
  close(): void;
  step(n: number): void;
  pick(model: "A" | "B"): void;
  selectAt(clientX: number, clientY: number): void;
  selectPart(partId: number, instance?: number): number;
  clearSelection(): void;
  setAutoRotate(on: boolean, speed?: number): void;
  locate(partId: number, instance?: number): { x: number; y: number; z: number; radius: number; ringInnerPx?: number; ringOuterPx?: number } | undefined;
  pixel(clientX: number, clientY: number): [number, number, number, number];
  readAll(): { width: number; height: number; rgba: Uint8Array };
  canvasRect(): DOMRect;
  frameStats(mode?: "drag" | "inertia" | "idle", since?: number): unknown;
  drawTimes(): unknown;
  picks(): unknown[];
  resetTelemetry(): void;
}

declare global {
  interface Window {
    __pumpTest?: TestApi;
  }
}

const EMPTY: ViewSnapshot = {
  model: "A",
  step: 0,
  angle: 0,
  displayed: { model: "A", step: 0, bladeCount: 0, partNames: ["整机"] },
  guardOpen: 0,
  focus: 0,
  interaction: "准备",
  turnProgress: 0,
  request: undefined,
};

const stageLabel = (step: number) => ["整机外观", "打开护罩", "叶轮特写"][step] ?? "整机外观";

export function App() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const controllerRef = useRef<Controller | null>(null);
  const [view, setView] = useState<ViewSnapshot>(EMPTY);
  const [catalog, setCatalog] = useState<Catalog>();
  const [firstFrameMs, setFirstFrameMs] = useState<number>();
  const [error, setError] = useState<string>();
  const [bootPhase, setBootPhase] = useState<"loading" | "shell" | "living" | "error">("loading");
  const [panelOpen, setPanelOpen] = useState(true);
  const [, setTelemetryTick] = useState(0);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const controller = new Controller(canvas, {
      onSnapshot: setView,
      onFirstFrame: (ms) => {
        setFirstFrameMs(ms);
        setBootPhase("living");
      },
      onError: (msg) => {
        setError(msg);
        setBootPhase("error");
      },
    });
    controllerRef.current = controller;
    void controller.boot().then(() => {
      setCatalog(controller.catalog ?? undefined);
      if (controller.catalog) setBootPhase((p) => (p === "error" ? p : p === "living" ? p : "shell"));
    });
    const unsub = telemetry.subscribe(() => setTelemetryTick((v) => v + 1));
    window.__pumpTest = {
      controller,
      telemetry,
      snapshot: () => controller.snapshot(),
      catalog: () => controller.catalog,
      turn: () => controller.nudge(Math.PI * 0.2),
      open: () => controller.openGuard(),
      close: () => controller.closeGuard(),
      step: (n) => controller.setStep(n as 0 | 1 | 2),
      pick: (model) => controller.selectPump(model),
      selectAt: (x, y) => controller.selectAt(x, y),
      selectPart: (partId, instance) => controller.selectPart(partId, instance),
      clearSelection: () => controller.clearSelection(),
      setAutoRotate: (on, speed) => controller.setAutoRotate(on, speed),
      locate: (partId, instance) => controller.locatePart(partId, instance),
      pixel: (x, y) => controller.renderer.readPixel(x, y),
      readAll: () => controller.renderer.readAll(),
      canvasRect: () => controller.renderer.canvasRect(),
      frameStats: (mode, since) => telemetry.frameStats(mode, since),
      drawTimes: () => telemetry.drawTimeReport(),
      picks: () => telemetry.snapshot().picks,
      resetTelemetry: () => telemetry.reset(),
    };
    return () => {
      unsub();
      controller.dispose();
      delete window.__pumpTest;
    };
  }, []);

  const exhibit = useMemo(() => {
    if (!catalog) return undefined;
    return catalog.exhibits.find((e) => e.id === view.model) ?? catalog.exhibits[0];
  }, [catalog, view.model]);

  const busy = view.request !== undefined;
  const pendingText = view.request
    ? view.request.kind === "pump"
      ? `切换 ${view.request.targetModel} 型水泵…`
      : "等待叶轮资料…"
    : undefined;

  return (
    <main className="kiosk">
      <section className="machine" aria-label="当前展品">
        <div className="viewport">
          <canvas ref={canvasRef} className="model-canvas" data-testid="model-canvas" />
          <div className="boot" aria-hidden={bootPhase !== "loading"}>
            {bootPhase === "loading" && (
              <>
                <span className="spinner" />
                <b>正在装配模型</b>
                <small>仅载入当前的水泵</small>
              </>
            )}
          </div>
          <div className={`readout ${busy ? "is-busy" : ""}`} data-testid="readout">
            <div className="readout-main">
              <span className="tag" data-testid="model-tag">{view.displayed.model} 型水泵</span>
              <strong data-testid="step-title">
                {exhibit && view.displayed.model === view.model
                  ? exhibit.steps[view.displayed.step]?.title
                  : stageLabel(view.displayed.step)}
              </strong>
              <span className="muted" data-testid="parts-line">{view.displayed.partNames.join(" · ")}</span>
              {view.selectedPart !== undefined && (
                <span className="selected-chip" data-testid="selected-part">
                  已选零件 · {PART_NAMES[view.selectedPart] ?? "未知"}
                  {view.selectedInstance !== undefined &&
                    (view.selectedPart === 6 || view.selectedPart === 13 ||
                      view.selectedPart === 14 || view.selectedPart === 15)
                    ? ` #${view.selectedInstance + 1}`
                    : ""}
                </span>
              )}
            </div>
            {busy && <div className="busy-chip" data-testid="pending">{pendingText}</div>}
          </div>
          <div className="turn-chip" data-testid="turn-chip">
            <span className="mono">朝向 {Math.round((view.angle * 180) / Math.PI) % 360}°</span>
            <span className="turn-meter"><i style={{ width: `${Math.round(view.turnProgress * 100)}%` }} /></span>
            <span className="muted">{view.turnProgress >= 1 ? "已转满一圈" : "转一圈看全外观"}</span>
          </div>
        </div>

        <Guide
          exhibit={exhibit}
          view={view}
          busy={busy}
          onStep={(step) => controllerRef.current?.setStep(step)}
          onSelectPump={(id) => controllerRef.current?.selectPump(id)}
          onNudge={(delta) => controllerRef.current?.nudge(delta)}
          onDenseView={() => controllerRef.current?.enterDenseView()}
        />
      </section>

      {exhibit && (
        <aside className="side">
          <header className="side-head">
            <p className="eyebrow">{catalog?.venue}</p>
            <h1>{catalog?.title}</h1>
            <p className="subtitle">{catalog?.subtitle}</p>
          </header>
          <p className="intro">{exhibit.intro}</p>
          <PartNote view={view} catalog={catalog} />
          <dl className="facts" data-testid="facts">
            <dt>机型</dt><dd>{exhibit.kind}</dd>
            <dt>护罩握把</dt><dd>{exhibit.description.handle}</dd>
            <dt>护罩螺栓</dt><dd>{exhibit.description.bolts}</dd>
            <dt>铭牌</dt><dd>{exhibit.description.plate}</dd>
            <dt>叶轮</dt><dd>{exhibit.blade.name} · {exhibit.blade.count} 片</dd>
          </dl>
          <div className="panel-toggle">
            <button type="button" onClick={() => setPanelOpen((o) => !o)} aria-expanded={panelOpen}>
              {panelOpen ? "收起验收面板" : "展开验收面板"}
            </button>
          </div>
        </aside>
      )}

      {panelOpen && (
        <InstrumentPanel
          view={view}
          exhibit={exhibit}
          catalog={catalog}
          firstFrameMs={firstFrameMs}
        />
      )}

      {error && (
        <div className="fatal" role="alert">
          <h2>展品无法启动</h2>
          <p>{error}</p>
        </div>
      )}
    </main>
  );
}
