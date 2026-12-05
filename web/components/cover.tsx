/**
 * Cover art. Covers come from the Worker with a version in the URL, so the
 * browser caches them for good. Books without a cover (or with a broken one)
 * get a gradient tile with the title instead, like Aura.
 */
import { useState } from "preact/hooks";

/** Stable hash of a string → small integer (picks the fallback gradient). */
function hash(text: string): number {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) | 0;
  return Math.abs(h);
}

/** Fallback gradients in the Gemini colors. */
const FALLBACKS = [
  "linear-gradient(135deg, #00f0ff 0%, #3b1d6e 100%)",
  "linear-gradient(135deg, #bf5af2 0%, #1a0f3d 100%)",
  "linear-gradient(135deg, #ff2d55 0%, #4a0d2e 100%)",
  "linear-gradient(135deg, #5ad1f2 0%, #bf5af2 100%)",
];

interface CoverProps {
  url: string | null;
  title: string;
  /** Tailwind classes for size and rounding; the cover is always square. */
  class?: string;
  /** Load right away (above the fold) instead of lazily. */
  eager?: boolean;
  /** Text size class for the fallback title. */
  fallbackText?: string;
}

/** Square cover image, or a gradient tile with the title. */
export function Cover({ url, title, class: className = "", eager, fallbackText = "text-sm" }: CoverProps) {
  const [failed, setFailed] = useState(false);
  const base = `relative aspect-square overflow-hidden bg-surface-low ${className}`;
  if (!url || failed) {
    return (
      <div
        class={`${base} flex items-end p-[8%]`}
        style={{ background: FALLBACKS[hash(title) % FALLBACKS.length] }}
        role="img"
        aria-label={title}
      >
        <span class={`line-clamp-3 font-semibold leading-tight text-silver ${fallbackText}`}>{title}</span>
      </div>
    );
  }
  return (
    <div class={base}>
      <img
        src={url}
        alt=""
        loading={eager ? "eager" : "lazy"}
        decoding="async"
        class="size-full object-cover"
        onError={() => setFailed(true)}
      />
    </div>
  );
}
