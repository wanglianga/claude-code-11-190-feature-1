import { PART_NAMES, PART_NOTE_KEYS } from "../core/mesh";
import type { Catalog, ViewSnapshot } from "../core/controller";

interface Props {
  view: ViewSnapshot;
  catalog: Catalog | undefined;
}

/** Part description card. State arrives through the same onSnapshot channel
 *  as the highlight tint, so the note and the pink highlight paint together in
 *  the next frame (well inside the 150 ms kiosk budget). */
export function PartNote({ view, catalog }: Props) {
  const partId = view.selectedPart;
  if (partId === undefined) {
    return (
      <section className="part-note is-empty" aria-label="零件说明" data-testid="part-note">
        <p className="eyebrow">零件说明</p>
        <b>未选零件</b>
        <small>点击模型上的零件查看说明；点击空白处取消高亮。</small>
      </section>
    );
  }
  const noteKey = PART_NOTE_KEYS[partId];
  const note = (catalog?.partNotes as Record<string, string> | undefined)?.[noteKey ?? ""] ?? "";
  const isFastener = partId === 6 || partId === 13 || partId === 14 || partId === 15;
  const instance = view.selectedInstance;
  const title = PART_NAMES[partId] ?? `零件 ${partId}`;
  return (
    <section className="part-note" aria-label="零件说明" data-testid="part-note" data-part-id={partId}>
      <p className="eyebrow">零件说明</p>
      <b data-testid="part-note-title">
        {title}
        {isFastener && instance !== undefined ? ` #${instance + 1}` : ""}
      </b>
      <small data-testid="part-note-body">{note}</small>
      <span className="part-note-meta mono">
        零件号 {partId}
        {isFastener && instance !== undefined ? ` · 实例 ${instance + 1}` : ""} · 朝向{" "}
        {Math.round((view.angle * 180) / Math.PI) % 360}°
      </span>
    </section>
  );
}
