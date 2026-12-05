/**
 * Small building blocks in the Neural Expressive style: section headers,
 * chips, avatars, loading and error states, the ambient background glow.
 * Buttons are plain <button>/<a> elements with the .btn-glow / .btn-ghost /
 * .btn-icon classes from styles.css.
 */
import type { ComponentChildren, JSX } from "preact";
import { useLocation } from "preact-iso";
import { errorMessage } from "../lib/api";
import { initial } from "../lib/format";
import { canGoBack } from "../lib/nav";
import { Icon, type IconName } from "./icons";

/** Chip accents rotate through the Gemini colors, like Aura's genre row. */
const CHIP_COLORS = ["var(--color-cyan)", "var(--color-purple)", "var(--color-pink)"];

/** The accent color for the n-th chip. */
export function chipColor(index: number): string {
  return CHIP_COLORS[index % CHIP_COLORS.length]!;
}

interface ChipProps extends Omit<JSX.HTMLAttributes<HTMLElement>, "href"> {
  index?: number;
  href?: string;
  pressed?: boolean;
  children: ComponentChildren;
}

/** A rounded genre/filter capsule; a link when `href` is given, else a button. */
export function Chip({ index = 0, href, pressed, children, ...rest }: ChipProps) {
  const style = { "--chip": chipColor(index) } as JSX.CSSProperties;
  if (href) {
    return (
      <a href={href} class="chip" style={style} {...(rest as JSX.HTMLAttributes<HTMLAnchorElement>)}>
        {children}
      </a>
    );
  }
  return (
    <button
      type="button"
      class="chip"
      style={style}
      aria-pressed={pressed}
      {...(rest as JSX.HTMLAttributes<HTMLButtonElement>)}
    >
      {children}
    </button>
  );
}

/** Section title with an optional "See all" link. */
export function SectionHeader({ title, href, action }: { title: string; href?: string; action?: ComponentChildren }) {
  return (
    <div class="mb-4 flex items-end justify-between gap-4">
      <h2 class="title-md md:text-[1.75rem] md:leading-9">{title}</h2>
      {href && (
        <a href={href} class="label-md flex items-center text-dim hover:text-silver">
          See all <Icon name="chevronRight" size={20} />
        </a>
      )}
      {action}
    </div>
  );
}

/** Round avatar with an initial on the cyan → purple gradient. */
export function Avatar({ name, size = 40 }: { name: string; size?: number }) {
  return (
    <span
      class="inline-grid shrink-0 place-items-center rounded-full font-medium text-canvas"
      style={{
        width: `${size}px`,
        height: `${size}px`,
        fontSize: `${Math.round(size * 0.42)}px`,
        background: "linear-gradient(135deg, var(--color-cyan), var(--color-purple))",
      }}
      aria-hidden="true"
    >
      {initial(name)}
    </span>
  );
}

/** Spinning progress indicator. */
export function Spinner({ size = 24, label = "Loading" }: { size?: number; label?: string }) {
  return (
    <span role="status" class="inline-flex text-cyan">
      <Icon name="progressActivity" size={size} class="animate-spin-slow" label={label} />
    </span>
  );
}

/** Centered spinner for a loading page. */
export function PageLoading() {
  return (
    <div class="grid min-h-[50dvh] place-items-center">
      <Spinner size={36} />
    </div>
  );
}

/** A friendly empty state. */
export function Empty({
  icon = "info",
  title,
  children,
}: {
  icon?: IconName;
  title: string;
  children?: ComponentChildren;
}) {
  return (
    <div class="flex flex-col items-center gap-3 px-6 py-16 text-center">
      <span class="grid size-16 place-items-center rounded-full bg-surface-low text-dim">
        <Icon name={icon} size={32} />
      </span>
      <p class="title-md">{title}</p>
      {children && <div class="max-w-md text-dim">{children}</div>}
    </div>
  );
}

/** An error with a retry button. */
export function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <div role="alert" class="flex flex-col items-center gap-4 px-6 py-16 text-center">
      <span class="grid size-16 place-items-center rounded-full bg-error-container/40 text-error">
        <Icon name="error" size={32} />
      </span>
      <p class="max-w-md text-dim">{errorMessage(error)}</p>
      {onRetry && (
        <button type="button" class="btn-ghost" onClick={onRetry}>
          <Icon name="refresh" size={18} /> Try again
        </button>
      )}
    </div>
  );
}

/** Inline error line for forms and dialogs. */
export function InlineError({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <p role="alert" class="flex items-center gap-2 text-sm text-error">
      <Icon name="error" size={18} /> {errorMessage(error)}
    </p>
  );
}

/**
 * The "Environmental Aura": two soft glows behind the content that slowly
 * breathe, tinted by --accent-a / --accent-b (cover colors in the player).
 */
export function AuraBackground({ intensity = 0.35 }: { intensity?: number }) {
  const blob = "absolute rounded-full blur-[100px] animate-breathe";
  return (
    <div class="pointer-events-none absolute inset-0 -z-10 overflow-hidden" aria-hidden="true">
      <div
        class={`${blob} -left-[20%] -top-[25%] h-[70%] w-[80%]`}
        style={{ background: "var(--accent-a)", opacity: intensity }}
      />
      <div
        class={`${blob} -bottom-[30%] -right-[20%] h-[70%] w-[80%] [animation-direction:alternate-reverse]`}
        style={{ background: "var(--accent-b)", opacity: intensity * 0.8 }}
      />
    </div>
  );
}

/** Back arrow: goes back in history, or to `fallback` when opened directly. */
export function BackButton({ fallback = "/" }: { fallback?: string }) {
  const { route } = useLocation();
  const goBack = () => {
    // Only go back within the app; a page opened from a bookmark goes "up" instead.
    if (canGoBack()) window.history.back();
    else route(fallback);
  };
  return (
    <button type="button" class="btn-icon -ml-2" onClick={goBack} aria-label="Back">
      <Icon name="arrowBack" />
    </button>
  );
}

/**
 * Page wrapper with the standard screen margins.
 * @param narrow Cap the content at a readable width (settings-style pages),
 *   keeping its left edge where every other page starts.
 */
export function Page({
  children,
  class: className = "",
  narrow,
}: {
  children: ComponentChildren;
  class?: string;
  narrow?: boolean;
}) {
  return (
    <div class={`mx-auto w-full max-w-[1600px] px-[var(--margin)] pb-12 pt-6 md:pt-10 ${className}`}>
      {narrow ? <div class="max-w-3xl">{children}</div> : children}
    </div>
  );
}
