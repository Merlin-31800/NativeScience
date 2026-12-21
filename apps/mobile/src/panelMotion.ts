export type Panel = "left" | "center" | "right";
export const anchor = { left: -1, center: 0, right: 1 };
export const panelWidths = (width: number) => ({
  left: width < 600 ? width : Math.min(width * 0.82, 372),
  right: width,
});

interface Start {
  origin: Panel;
  startX: number;
  width: number;
  web: boolean;
  tools: boolean;
  dx: number;
  dy: number;
}
export function intent({
  origin,
  startX,
  width,
  web,
  tools,
  dx,
  dy,
}: Start): Panel | "wait" | "reject" {
  const x = Math.abs(dx),
    y = Math.abs(dy);
  if (
    (y > 10 && y > x) ||
    (origin === "left" && dx >= 10) ||
    (origin === "right" && dx <= -10) ||
    (origin === "center" && width >= 600 && dx <= -10) ||
    (origin === "center" &&
      web &&
      width < 600 &&
      ((startX > 32 && dx >= 10) || (startX < width - 32 && dx <= -10)))
  )
    return "reject";
  if (x < 15 || x <= y) return "wait";
  if (origin !== "center") return "center";
  return dx > 0 ? "left" : tools ? "right" : "reject";
}
export function destination(
  from: Panel,
  to: Panel,
  width: number,
  dx: number,
  speed: number,
): Panel {
  const direction = anchor[from] - anchor[to];
  return dx * direction > width / 3 || speed * direction > 500 ? to : from;
}

export interface Drag {
  revision: number;
  position(dx: number): number;
  release(dx: number, speed: number): Panel;
}

// Only the most recent command may publish a settled face. A resize, dismissal,
// or external command also invalidates the current gesture, even at the same anchor.
export class PanelMotion {
  target: Panel = "center";
  revision = 0;
  settled = true;

  command(target: Panel) {
    this.target = target;
    this.settled = false;
    return ++this.revision;
  }
  settle(revision: number) {
    if (revision !== this.revision) return false;
    this.settled = true;
    return true;
  }
  owns(drag: Drag) {
    return drag.revision === this.revision && !this.settled;
  }
  begin(to: Panel, widths: ReturnType<typeof panelWidths>): Drag | undefined {
    const from = this.target;
    if (!this.settled || Math.abs(anchor[from] - anchor[to]) !== 1) return;
    const left = from === "left" || to === "left";
    const width = left ? widths.left : widths.right;
    if (width <= 0) return;
    this.settled = false;
    return {
      revision: ++this.revision,
      position(dx) {
        const value = anchor[from] - dx / width;
        return left
          ? Math.max(-1, Math.min(0, value))
          : Math.min(1, Math.max(0, value));
      },
      release: (dx, speed) => destination(from, to, width, dx, speed),
    };
  }
}
