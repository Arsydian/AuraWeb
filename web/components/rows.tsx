/**
 * Settings-style layout: titled groups of rows in one card, as on Aura's
 * settings screen. Used by /settings and its sub-pages (devices, ingest,
 * people).
 */
import type { ComponentChildren } from "preact";
import { API } from "../lib/api";
import { Icon, type IconName } from "./icons";
import { BackButton } from "./ui";

/** A titled group of rows in one card. */
export function Group({
  title,
  action,
  children,
}: {
  title: string;
  /** Optional control at the right of the title (a filter toggle, "Add"). */
  action?: ComponentChildren;
  children: ComponentChildren;
}) {
  return (
    <section class="mb-10">
      <div class="mb-3 flex flex-wrap items-center justify-between gap-3 px-2">
        <h2 class="label-sm text-dim">{title}</h2>
        {action}
      </div>
      <div class="card flex flex-col divide-y divide-silver/10 rounded-card">{children}</div>
    </section>
  );
}

export interface RowProps {
  icon: IconName;
  title: string;
  description?: ComponentChildren;
  children?: ComponentChildren;
}

/** A settings row: icon, title, description, then any controls below. */
export function Row({ icon, title, description, children }: RowProps) {
  return (
    <div class="flex gap-4 p-5 md:p-6">
      <Icon name={icon} class="mt-0.5 shrink-0 text-cyan" />
      <div class="min-w-0 flex-1">
        <p class="font-medium">{title}</p>
        {description && <p class="mt-1 text-sm text-dim">{description}</p>}
        {children}
      </div>
    </div>
  );
}

/** A row that is a link, with a chevron (or an "opens elsewhere" icon). */
export function LinkRow({ href, external, ...row }: RowProps & { href: string; external?: boolean }) {
  return (
    <a
      href={href}
      // /api/ and /cdn-cgi/ links are outside the router's scope (app.tsx), so
      // they load as real pages. The API document opens in a new tab.
      target={external && href.startsWith(API) ? "_blank" : undefined}
      rel={external ? "noopener" : undefined}
      class="flex items-center transition-colors first:rounded-t-card last:rounded-b-card hover:bg-silver/5"
    >
      <span class="min-w-0 flex-1">
        <Row {...row} />
      </span>
      <Icon name={external ? "openInNew" : "chevronRight"} size={20} class="mr-5 shrink-0 text-dim md:mr-6" />
    </a>
  );
}

/** Page title with a back arrow, for settings sub-pages. */
export function SubPageHeader({
  title,
  back = "/settings",
  children,
}: {
  title: string;
  back?: string;
  /** Text under the title. */
  children?: ComponentChildren;
}) {
  return (
    <header class="mb-8">
      <div class="flex items-center gap-2">
        <BackButton fallback={back} />
        <h1 class="headline-lg">{title}</h1>
      </div>
      {children && <p class="mt-2 max-w-2xl text-dim">{children}</p>}
    </header>
  );
}
