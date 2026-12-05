/**
 * Cover palette: choosing two glow colors from cover pixels.
 */
import { describe, expect, it } from "vitest";
import { glowable, pickPalette, rgbToHsl } from "../../web/lib/palette";

/** RGBA pixel data: `count` pixels of each color. */
function pixels(...runs: Array<[r: number, g: number, b: number, count: number, alpha?: number]>): Uint8ClampedArray {
  const out: number[] = [];
  for (const [r, g, b, count, alpha = 255] of runs) {
    for (let i = 0; i < count; i++) out.push(r, g, b, alpha);
  }
  return new Uint8ClampedArray(out);
}

describe("rgbToHsl", () => {
  it("converts primaries and greys", () => {
    expect(rgbToHsl(255, 0, 0)).toEqual([0, 1, 0.5]);
    expect(rgbToHsl(0, 0, 255)).toEqual([240, 1, 0.5]);
    expect(rgbToHsl(128, 128, 128)[1]).toBe(0);
  });
});

describe("glowable", () => {
  it("lifts dark and dull colors so they glow on black", () => {
    expect(glowable(200, 0.1, 0.1)).toBe("hsl(200 35% 45%)");
    expect(glowable(200, 1, 0.95)).toBe("hsl(200 100% 75%)");
  });
});

describe("pickPalette", () => {
  it("returns null for grey, black-and-white or transparent art", () => {
    expect(pickPalette(pixels([128, 128, 128, 50], [0, 0, 0, 50], [255, 255, 255, 50]))).toBeNull();
    expect(pickPalette(pixels([255, 0, 0, 50, 0]))).toBeNull();
  });

  it("picks the dominant hue, then a clearly different second one", () => {
    expect(pickPalette(pixels([255, 0, 0, 60], [0, 0, 255, 40]))).toEqual(["hsl(0 100% 50%)", "hsl(240 100% 50%)"]);
  });

  it("ignores a neighbouring hue and a speck of another color", () => {
    // Red, orange (the next 30° hue bin, too close to count) and a few blue
    // pixels (under 8% of the weight).
    const palette = pickPalette(pixels([255, 0, 0, 60], [255, 200, 0, 35], [0, 0, 255, 3]));
    expect(palette?.[0]).toBe("hsl(0 100% 50%)");
    // No usable second hue: a darker twin of the first.
    expect(palette?.[1]).toBe("hsl(0 100% 45%)");
  });
});
