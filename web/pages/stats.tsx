/**
 * /stats: listening stats, laid out like Aura's "Listening" screen.
 *
 * - Stat tiles: today, this week, all time, streak, finished.
 * - Last 14 days: one series, so one color and no legend (the title names it).
 *   Thin columns (≤ 24px, 4px rounded tops, square at the baseline), hairline
 *   gridlines with clean ticks, the busiest day labelled at its cap, a tooltip on
 *   hover and keyboard focus, and a table view with every value.
 * - Most listened books and authors as thin ranked bars with values in text.
 *
 * The bar color is the Gemini purple (#bf5af2): it passes the dark-mode checks
 * of the dataviz palette validator (lightness band, chroma, ≥ 3:1 contrast on the
 * card surface), where the brighter brand cyan is too light for a chart mark.
 */
import type { Stats } from "../../shared/schemas";
import { Cover } from "../components/cover";
import { Icon } from "../components/icons";
import { itemHref } from "../components/item-card";
import { ErrorState, Page, PageLoading } from "../components/ui";
import { formatDuration } from "../lib/format";
import { useResource } from "../lib/resource";

/** The one chart color (validated, see the header comment). */
const BAR = "#bf5af2";

export function StatsPage() {
  const stats = useResource<Stats>("/me/stats");
  const data = stats.data;

  return (
    <Page>
      <h1 class="headline-lg mb-8 md:text-5xl md:leading-[3.5rem]">Listening</h1>
      {stats.error && !data ? <ErrorState error={stats.error} onRetry={stats.reload} /> : null}
      {!data && stats.loading && <PageLoading />}
      {data && (
        <>
          <div class="grid grid-cols-2 gap-4 md:gap-6 lg:grid-cols-4">
            <StatTile label="Today" value={formatDuration(data.todaySeconds)} />
            <StatTile label="This week" value={formatDuration(data.weekSeconds)} />
            <StatTile label="All time" value={formatDuration(data.allTimeSeconds)} />
            <StatTile
              label="Day streak"
              value={String(data.currentStreakDays)}
              note={data.longestStreakDays > 0 ? `Longest ${data.longestStreakDays}` : undefined}
              icon="fire"
            />
          </div>
          <div class="mt-4 grid grid-cols-2 gap-4 md:mt-6 md:gap-6 lg:grid-cols-4">
            <StatTile label="Books finished" value={String(data.booksFinished)} href="/browse?status=finished" />
            <StatTile label="Episodes played" value={String(data.episodesFinished)} />
          </div>

          <section class="mt-14" aria-labelledby="days-title">
            <h2 id="days-title" class="label-sm mb-4 text-dim">
              Last 14 days
            </h2>
            <DaysChart days={data.days} />
          </section>

          {(data.topItems.length > 0 || data.topAuthors.length > 0) && (
            <div class="mt-14 grid gap-10 lg:grid-cols-2">
              {data.topItems.length > 0 && (
                <section>
                  <h2 class="label-sm mb-4 text-dim">Most listened</h2>
                  <ol class="card flex flex-col gap-1 rounded-card p-3">
                    {data.topItems.map((t) => (
                      <li key={t.itemId}>
                        <a
                          href={itemHref(t.itemId)}
                          class="flex items-center gap-4 rounded-[1.25rem] p-2 hover:bg-silver/5"
                        >
                          <Cover
                            url={t.coverUrl}
                            title={t.title}
                            class="w-12 rounded-[0.75rem]"
                            fallbackText="text-[0.5rem]"
                          />
                          <RankedBar label={t.title} seconds={t.seconds} max={data.topItems[0]!.seconds} />
                        </a>
                      </li>
                    ))}
                  </ol>
                </section>
              )}
              {data.topAuthors.length > 0 && (
                <section>
                  <h2 class="label-sm mb-4 text-dim">Top authors</h2>
                  <ol class="card flex flex-col gap-1 rounded-card p-3">
                    {data.topAuthors.map((a) => (
                      <li key={a.id}>
                        <a
                          href={`/person/${a.id}`}
                          class="flex items-center gap-4 rounded-[1.25rem] p-2 hover:bg-silver/5"
                        >
                          <RankedBar label={a.name} seconds={a.seconds} max={data.topAuthors[0]!.seconds} />
                        </a>
                      </li>
                    ))}
                  </ol>
                </section>
              )}
            </div>
          )}

          <p class="mt-12 text-sm text-dim">
            Days start at midnight in {data.timezone.replace(/_/g, " ")}.{" "}
            <a href="/settings" class="text-cyan hover:underline">
              Change time zone
            </a>
          </p>
        </>
      )}
    </Page>
  );
}

// ─── Tiles ──────────────────────────────────────────────────────────────────

interface TileProps {
  label: string;
  value: string;
  note?: string;
  icon?: "fire";
  href?: string;
}

/** A stat tile: label, big value (gradient, as in Aura), optional note. */
function StatTile({ label, value, note, icon, href }: TileProps) {
  const body = (
    <>
      <p class="label-sm flex items-center gap-1.5 text-dim">
        {label}
        {href && <Icon name="chevronRight" size={16} />}
      </p>
      <p class="gradient-text mt-3 flex items-center gap-2 text-4xl font-semibold leading-tight md:text-5xl">
        {value}
        {icon && <Icon name={icon} size={30} class="text-pink" />}
      </p>
      {note && <p class="mt-2 text-sm text-dim">{note}</p>}
    </>
  );
  const cls = "card block rounded-card p-6 md:p-7";
  return href ? (
    <a href={href} class={`${cls} transition-colors hover:bg-surface`}>
      {body}
    </a>
  ) : (
    <div class={cls}>{body}</div>
  );
}

// ─── Last 14 days ───────────────────────────────────────────────────────────

/** Tick steps (minutes) to choose from, smallest first. */
const STEPS_MIN = [5, 10, 15, 30, 60, 120, 180, 240, 360, 480];

/** A clean axis for a maximum: the smallest step giving at most 4 intervals. */
export function axisTicks(maxSeconds: number): number[] {
  const maxMin = Math.max(1, maxSeconds / 60);
  const step = STEPS_MIN.find((s) => maxMin / s <= 4) ?? Math.ceil(maxMin / 4 / 60) * 60;
  const top = Math.max(step, Math.ceil(maxMin / step) * step);
  const ticks: number[] = [];
  for (let m = 0; m <= top; m += step) ticks.push(m * 60);
  return ticks;
}

/** Short tick label: "0", "30m", "1h", "1h 30m". */
function tickLabel(seconds: number): string {
  return seconds === 0 ? "0" : formatDuration(seconds);
}

/** "Mon 3 Mar" for a YYYY-MM-DD date (read as a calendar day, no time zone shift). */
function dayLabel(date: string, style: "long" | "day" = "long"): string {
  const [y, m, d] = date.split("-").map(Number);
  const utc = new Date(Date.UTC(y!, m! - 1, d!));
  if (style === "day") return String(d);
  return new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  }).format(utc);
}

/** Column chart of daily listening, with tooltips and a table view. */
function DaysChart({ days }: { days: Stats["days"] }) {
  const max = Math.max(0, ...days.map((d) => d.seconds));
  const ticks = axisTicks(max);
  const top = ticks.at(-1)!;
  const busiest = max > 0 ? days.findIndex((d) => d.seconds === max) : -1;
  const plotHeight = 180; // px; the axis band below is added on top, so nothing clips

  return (
    <div class="card rounded-card p-5 md:p-7">
      <div class="flex gap-3">
        {/* Y axis ticks (text tokens, tabular so they align). */}
        <div
          class="relative w-12 shrink-0 text-right text-xs tabular-nums text-dim"
          style={{ height: `${plotHeight}px` }}
          aria-hidden="true"
        >
          {ticks.map((t) => (
            <span key={t} class="absolute right-0 -translate-y-1/2" style={{ top: `${(1 - t / top) * plotHeight}px` }}>
              {tickLabel(t)}
            </span>
          ))}
        </div>

        <div class="min-w-0 flex-1">
          <div class="relative" style={{ height: `${plotHeight}px` }}>
            {/* Hairline gridlines, recessive. */}
            {ticks.map((t) => (
              <div
                key={t}
                class="absolute inset-x-0 h-px bg-silver/10"
                style={{ top: `${(1 - t / top) * plotHeight}px` }}
                aria-hidden="true"
              />
            ))}
            <div class="absolute inset-0 flex items-end">
              {days.map((d, i) => {
                const height = (d.seconds / top) * plotHeight;
                const label = `${dayLabel(d.date)}: ${d.seconds > 0 ? formatDuration(d.seconds) : "no listening"}`;
                return (
                  <div
                    key={d.date}
                    tabIndex={0}
                    role="img"
                    aria-label={label}
                    class="group relative flex h-full flex-1 items-end justify-center outline-none"
                  >
                    {d.seconds > 0 ? (
                      <div
                        class="w-[60%] max-w-6 rounded-t-[4px] transition-[filter] group-hover:brightness-125 group-focus-visible:brightness-125"
                        style={{ height: `${Math.max(2, height)}px`, background: BAR }}
                      />
                    ) : (
                      // A grey stub: "no listening" is a value, not missing data.
                      <div class="h-0.5 w-[60%] max-w-6 bg-silver/25" />
                    )}
                    {/* Selective direct label: only the busiest day, at its cap. */}
                    {i === busiest && (
                      <span
                        class="pointer-events-none absolute whitespace-nowrap text-xs font-medium text-silver group-hover:invisible group-focus-visible:invisible"
                        style={{ bottom: `${height + 6}px` }}
                        aria-hidden="true"
                      >
                        {formatDuration(d.seconds)}
                      </span>
                    )}
                    {/* Tooltip on hover and keyboard focus: value first, then the day. */}
                    <span
                      class="glass pointer-events-none invisible absolute z-10 whitespace-nowrap rounded-[0.75rem] px-3 py-2 text-left group-hover:visible group-focus-visible:visible"
                      style={{ bottom: `${Math.min(plotHeight - 40, height + 8)}px` }}
                      aria-hidden="true"
                    >
                      <span class="block font-semibold">{d.seconds > 0 ? formatDuration(d.seconds) : "0m"}</span>
                      <span class="block text-xs text-dim">{dayLabel(d.date)}</span>
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
          {/* Baseline and day labels. */}
          <div class="h-px bg-silver/25" aria-hidden="true" />
          <div class="mt-2 flex text-xs tabular-nums text-dim" aria-hidden="true">
            {days.map((d) => (
              <span key={d.date} class="flex-1 text-center">
                {dayLabel(d.date, "day")}
              </span>
            ))}
          </div>
        </div>
      </div>

      <details class="mt-5">
        <summary class="label-md cursor-pointer select-none text-dim hover:text-silver">Show as table</summary>
        <table class="mt-3 w-full max-w-sm text-sm">
          <thead>
            <tr class="text-left text-dim">
              <th class="py-1 font-medium">Day</th>
              <th class="py-1 text-right font-medium">Listened</th>
            </tr>
          </thead>
          <tbody>
            {days.map((d) => (
              <tr key={d.date} class="border-t border-silver/10">
                <td class="py-1.5">{dayLabel(d.date)}</td>
                <td class="py-1.5 text-right tabular-nums">{formatDuration(d.seconds)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}

// ─── Ranked lists ───────────────────────────────────────────────────────────

/** Name, a thin bar scaled to the top entry, and the time in text. */
function RankedBar({ label, seconds, max }: { label: string; seconds: number; max: number }) {
  return (
    <span class="min-w-0 flex-1">
      <span class="flex items-baseline justify-between gap-3">
        <span class="truncate font-medium">{label}</span>
        <span class="shrink-0 text-sm tabular-nums text-dim">{formatDuration(seconds)}</span>
      </span>
      <span class="mt-2 block h-1.5 rounded-full bg-silver/10" aria-hidden="true">
        <span
          class="block h-full rounded-full"
          style={{ width: `${Math.max(2, (seconds / Math.max(1, max)) * 100)}%`, background: BAR }}
        />
      </span>
    </span>
  );
}
