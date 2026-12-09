/**
 * The app frame, matching Aura's AdaptiveScaffold:
 *   - phones: a floating glass bottom bar, with the mini player docked above it
 *   - tablets and desktops (≥ 768px): a navigation rail on the left, and the
 *     mini player along the bottom of the content
 * Also hosts Now Playing, toasts and the "signed out" prompt.
 */
import type { ComponentChildren } from "preact";
import { useLocation } from "preact-iso";
import { signedOut } from "../lib/api";
import { dismissToast, toasts } from "../lib/toast";
import { Icon, type IconName } from "./icons";
import { MiniPlayer } from "./mini-player";
import { NowPlaying } from "./now-playing";

interface Destination {
  href: string;
  label: string;
  icon: IconName;
  activeIcon?: IconName;
  /** Whether a path belongs to this destination. */
  matches: (path: string) => boolean;
}

/** The four destinations, as in Aura. Book, person and series pages count as Library. */
export const DESTINATIONS: Destination[] = [
  {
    href: "/",
    label: "Library",
    icon: "gridView",
    activeIcon: "gridViewFill",
    matches: (p) => p === "/" || /^\/(podcasts|browse|item|person|series)(\/|$)/.test(p),
  },
  { href: "/search", label: "Search", icon: "search", matches: (p) => p.startsWith("/search") },
  { href: "/stats", label: "Stats", icon: "analytics", matches: (p) => p.startsWith("/stats") },
  {
    href: "/settings",
    label: "Settings",
    icon: "settings",
    activeIcon: "settingsFill",
    matches: (p) => p.startsWith("/settings") || p.startsWith("/upload"),
  },
];

/** Wraps every page. */
export function Shell({ children }: { children: ComponentChildren }) {
  const { path } = useLocation();
  return (
    <div class="min-h-dvh md:pl-24">
      <a
        href="#main"
        class="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[60] focus:rounded-full focus:bg-surface-high focus:px-4 focus:py-2"
      >
        Skip to content
      </a>
      <NavRail path={path} />
      {/* Room at the bottom for the floating bar and mini player. */}
      <main id="main" class="pb-44 md:pb-32">
        {children}
      </main>
      <div class="pointer-events-none fixed inset-x-0 bottom-0 z-40 px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:left-24 md:px-6 md:pb-4">
        <div class="pointer-events-auto mx-auto flex max-w-[1600px] flex-col gap-2">
          <Toasts />
          <MiniPlayer />
          <BottomNav path={path} />
        </div>
      </div>
      <NowPlaying />
      <SignedOutPrompt />
    </div>
  );
}

/** Left rail for tablets and desktops. */
function NavRail({ path }: { path: string }) {
  return (
    <nav aria-label="Main" class="fixed inset-y-0 left-0 z-30 hidden w-24 flex-col items-center gap-2 py-6 md:flex">
      <a href="/" class="mb-6" aria-label="AuraWeb home">
        <img src="/logo.webp" alt="" width={48} height={48} class="size-12" />
      </a>
      {DESTINATIONS.map((d) => {
        const active = d.matches(path);
        return (
          <a
            key={d.href}
            href={d.href}
            aria-current={active ? "page" : undefined}
            class={`group flex w-20 flex-col items-center gap-1 py-1.5 ${active ? "text-cyan" : "text-dim hover:text-silver"}`}
          >
            <span
              class={`grid h-8 w-14 place-items-center rounded-full transition-colors ${active ? "bg-cyan/15" : "group-hover:bg-silver/5"}`}
            >
              <Icon name={active && d.activeIcon ? d.activeIcon : d.icon} />
            </span>
            <span class="label-sm normal-case tracking-wide">{d.label}</span>
          </a>
        );
      })}
    </nav>
  );
}

/** Floating glass pill for phones. */
function BottomNav({ path }: { path: string }) {
  return (
    <nav aria-label="Main" class="glass rounded-full px-2 py-1.5 md:hidden">
      <ul class="flex justify-around">
        {DESTINATIONS.map((d) => {
          const active = d.matches(path);
          return (
            <li key={d.href} class="flex-1">
              <a
                href={d.href}
                aria-current={active ? "page" : undefined}
                class={`flex flex-col items-center gap-0.5 rounded-full py-2 ${active ? "text-cyan" : "text-dim"}`}
              >
                <Icon name={active && d.activeIcon ? d.activeIcon : d.icon} />
                <span class="text-[0.625rem] font-semibold tracking-[0.08em]">{d.label}</span>
              </a>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

/** Short notices above the player bar. */
function Toasts() {
  const list = toasts.value;
  if (list.length === 0) return null;
  return (
    <div aria-live="polite" class="flex flex-col items-center gap-2">
      {list.map((t) => (
        <button
          key={t.id}
          type="button"
          onClick={() => dismissToast(t.id)}
          class={`glass flex max-w-full items-center gap-2 rounded-full px-5 py-3 text-sm ${t.kind === "error" ? "border-pink/50 text-error" : ""}`}
        >
          <Icon name={t.kind === "error" ? "error" : "check"} size={18} />
          <span class="truncate">{t.text}</span>
        </button>
      ))}
    </div>
  );
}

/** Shown when the Cloudflare Access session has expired. */
function SignedOutPrompt() {
  if (!signedOut.value) return null;
  return (
    <div
      class="fixed inset-0 z-[70] grid place-items-center bg-canvas/80 p-6 backdrop-blur-sm"
      role="alertdialog"
      aria-labelledby="signed-out-title"
    >
      <div class="glass flex max-w-sm flex-col items-center gap-4 rounded-card p-8 text-center">
        <img src="/logo.webp" alt="" width={64} height={64} class="size-16" />
        <h2 id="signed-out-title" class="title-md">
          Signed out
        </h2>
        <p class="text-dim">Your sign-in has expired. Sign in again to keep listening; your place is saved.</p>
        <button type="button" class="btn-glow w-full" onClick={() => location.reload()}>
          Sign in again
        </button>
      </div>
    </div>
  );
}
