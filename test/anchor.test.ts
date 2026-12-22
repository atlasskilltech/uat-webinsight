import { describe, it, expect } from "vitest";
import { toAnchored, snapToSide, SIDE_GAP } from "@/lib/web-agent/anchor";

const W = 56, VW = 1280, VH = 800;

describe("snapToSide: the IRIS launcher never rests mid-screen", () => {
  it("docks a launcher dropped left of centre to the left edge", () => {
    const a = snapToSide(toAnchored(500, 300, W, W, VW, VH));
    expect(a).toMatchObject({ hx: "left", x: SIDE_GAP });
  });
  it("docks a launcher dropped right of centre to the right edge", () => {
    const a = snapToSide(toAnchored(700, 300, W, W, VW, VH));
    expect(a).toMatchObject({ hx: "right", x: SIDE_GAP });
  });
  it("keeps the vertical position", () => {
    const a = snapToSide(toAnchored(600, 120, W, W, VW, VH));
    expect(a).toMatchObject({ vy: "top", y: 120 });
  });
});
