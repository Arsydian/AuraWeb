/**
 * Glow colors from cover art, like Aura's cover_palette.dart.
 *
 * The player and book pages tint their background glow and accents with two
 * colors picked from the cover. The cover is drawn onto a tiny canvas (covers
 * are same-origin, so the pixels are readable), and the most prominent vivid
 * hues win. Dark or washed-out picks are nudged until they visibly glow on
 * black. Grey covers fall back to the Gemini cyan → purple.
 */
import { useEffect, useState } from "preact/hooks";

/** Two CSS colors: primary glow and secondary glow. */
export type Palette = [string, string];

/** Gemini Glow defaults (cyan → purple). */
export const DEFAULT_PALETTE: Palette = ["#00f0ff", "#bf5af2"];

/** RGB (0–255) → HSL (h 0–360, s and l 0–1). */
export function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return [h * 60, s, l];
}

/** Clamp a color into the range that reads as glow on true black (Aura's _ensureGlowable). */
export function glowable(h: number, s: number, l: number): string {
  const sat = Math.min(1, Math.max(0.35, s));
  const light = Math.min(0.75, Math.max(0.45, l));
  return `hsl(${Math.round(h)} ${Math.round(sat * 100)}% ${Math.round(light * 100)}%)`;
}

/** Hue bins of 30°. */
const BINS = 12;

/**
 * Pick two glow colors from RGBA pixel data, or null if the image has no
 * usable color (black and white art, or a blank image).
 */
export function pickPalette(pixels: Uint8ClampedArray): Palette | null {
  const weight = new Float64Array(BINS);
  const hueX = new Float64Array(BINS); // hues are averaged as vectors (350° and 10° average to 0°)
  const hueY = new Float64Array(BINS);
  const sat = new Float64Array(BINS);
  const light = new Float64Array(BINS);

  for (let i = 0; i + 3 < pixels.length; i += 4) {
    if (pixels[i + 3]! < 128) continue; // transparent
    const [h, s, l] = rgbToHsl(pixels[i]!, pixels[i + 1]!, pixels[i + 2]!);
    if (l < 0.12 || l > 0.92 || s < 0.2) continue; // near-black, near-white or grey
    // Vivid, mid-lightness pixels count most.
    const w = s * Math.max(0.05, 1 - Math.abs(l - 0.55) * 1.5);
    const bin = Math.floor(h / (360 / BINS)) % BINS;
    weight[bin]! += w;
    hueX[bin]! += Math.cos((h * Math.PI) / 180) * w;
    hueY[bin]! += Math.sin((h * Math.PI) / 180) * w;
    sat[bin]! += s * w;
    light[bin]! += l * w;
  }

  const total = weight.reduce((a, b) => a + b, 0);
  if (total < 0.5) return null;

  const order = [...weight.keys()].sort((a, b) => weight[b]! - weight[a]!);
  const first = order[0]!;
  // The second color should be a different hue (at least 60° away) with some presence.
  const second =
    order.find((bin) => {
      const distance = Math.min(Math.abs(bin - first), BINS - Math.abs(bin - first));
      return distance >= 2 && weight[bin]! >= total * 0.08;
    }) ?? null;

  const colorOf = (bin: number, lighten = 0) => {
    const w = weight[bin]!;
    const h = (Math.atan2(hueY[bin]!, hueX[bin]!) * 180) / Math.PI;
    return glowable((h + 360) % 360, sat[bin]! / w, light[bin]! / w + lighten);
  };
  const primary = colorOf(first);
  // Single-hue covers: a darker twin of the main color.
  const secondary = second === null ? colorOf(first, -0.2) : colorOf(second);
  return [primary, secondary];
}

/** Palettes already worked out, by cover URL. */
const cache = new Map<string, Promise<Palette>>();

/** Load a cover and pick its palette (cached; falls back to the defaults). */
export function coverPalette(url: string): Promise<Palette> {
  let result = cache.get(url);
  if (!result) {
    result = new Promise<Palette>((resolve) => {
      const img = new Image();
      img.decoding = "async";
      img.onload = () => {
        try {
          const size = 24;
          const canvas = document.createElement("canvas");
          canvas.width = size;
          canvas.height = size;
          const ctx = canvas.getContext("2d", { willReadFrequently: true });
          if (!ctx) return resolve(DEFAULT_PALETTE);
          ctx.drawImage(img, 0, 0, size, size);
          resolve(pickPalette(ctx.getImageData(0, 0, size, size).data) ?? DEFAULT_PALETTE);
        } catch {
          resolve(DEFAULT_PALETTE);
        }
      };
      img.onerror = () => resolve(DEFAULT_PALETTE);
      img.src = url;
    });
    cache.set(url, result);
  }
  return result;
}

/** React to a cover URL with its palette (defaults while loading or without a cover). */
export function usePalette(url: string | null | undefined): Palette {
  const [palette, setPalette] = useState<Palette>(DEFAULT_PALETTE);
  useEffect(() => {
    let live = true;
    if (!url) {
      setPalette(DEFAULT_PALETTE);
      return;
    }
    void coverPalette(url).then((p) => live && setPalette(p));
    return () => {
      live = false;
    };
  }, [url]);
  return palette;
}

/** CSS custom properties that retint glows and accents inside an element. */
export function paletteStyle(palette: Palette): Record<string, string> {
  return { "--accent-a": palette[0], "--accent-b": palette[1] };
}
