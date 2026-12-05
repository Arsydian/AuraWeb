/**
 * /settings/devices: pair the Aura app and manage signed-in devices.
 *
 * Pairing: "Pair a device" asks the Worker for a one-time code (valid 10
 * minutes). The QR code holds the whole setup string (server URL, the Access
 * service token and the code), so Aura can connect with one scan; the short
 * code is for typing by hand. Admins can switch to everyone's devices.
 */
import { useEffect, useState } from "preact/hooks";
import { encode } from "uqr";
import type { Device, PairingCode } from "../../shared/schemas";
import { Icon } from "../components/icons";
import { Confirm } from "../components/sheet";
import { BackButton, Empty, ErrorState, InlineError, Page, PageLoading } from "../components/ui";
import { api } from "../lib/api";
import { formatDate, formatRelative } from "../lib/format";
import { invalidate, useResource } from "../lib/resource";
import { can } from "../lib/session";
import { showToast } from "../lib/toast";

export function DevicesPage() {
  const [all, setAll] = useState(false);
  const devices = useResource<{ devices: Device[] }>(all ? "/devices?all=true" : "/devices");
  const [revoking, setRevoking] = useState<Device | null>(null);
  // Signed-out devices stay in the table for the record; only list active ones.
  const active = devices.data?.devices.filter((d) => d.revokedAt === null) ?? [];

  return (
    <Page narrow>
      <div class="mb-8 flex items-center gap-2">
        <BackButton fallback="/settings" />
        <h1 class="headline-lg">Devices</h1>
      </div>

      <PairCard onPaired={() => invalidate("/devices")} />

      <section class="mt-12">
        <div class="mb-3 flex flex-wrap items-center justify-between gap-3 px-2">
          <h2 class="label-sm text-dim">{all ? "Everyone's devices" : "Your devices"}</h2>
          {can("devices.manage.all") && (
            <button type="button" class="btn-ghost px-4 py-1.5 text-sm" aria-pressed={all} onClick={() => setAll(!all)}>
              Show everyone's
            </button>
          )}
        </div>
        {devices.error && !devices.data ? <ErrorState error={devices.error} onRetry={devices.reload} /> : null}
        {!devices.data && devices.loading && <PageLoading />}
        {devices.data && active.length === 0 && (
          <Empty icon="mobile" title="No devices yet">
            Pair the Aura app above to listen on your phone.
          </Empty>
        )}
        {active.length > 0 && (
          <ul class="card flex flex-col divide-y divide-silver/10 rounded-card">
            {active.map((d) => (
              <li key={d.id} class="flex items-center gap-4 p-5 md:p-6">
                <Icon name="mobile" class="shrink-0 text-cyan" />
                <div class="min-w-0 flex-1">
                  <p class="truncate font-medium">{d.name}</p>
                  <p class="mt-0.5 text-sm text-dim">
                    {all && <span class="block truncate">{d.userEmail}</span>}
                    Paired {formatDate(d.createdAt)} ·{" "}
                    {d.lastSeenAt ? `last used ${formatRelative(d.lastSeenAt)}` : "not used yet"}
                  </p>
                </div>
                <button type="button" class="btn-ghost shrink-0 px-4 py-2 text-sm" onClick={() => setRevoking(d)}>
                  Sign out
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <Confirm
        open={revoking !== null}
        onClose={() => setRevoking(null)}
        title={`Sign out ${revoking?.name ?? "device"}?`}
        confirmLabel="Sign out device"
        destructive
        onConfirm={async () => {
          if (!revoking) return;
          await api(`/devices/${encodeURIComponent(revoking.id)}`, { method: "DELETE" });
          showToast(`${revoking.name} signed out`);
          invalidate("/devices");
        }}
      >
        Aura on this device stops syncing at once. Downloaded books stay on the phone; pair it again to keep listening.
      </Confirm>
    </Page>
  );
}

// ─── Pairing ────────────────────────────────────────────────────────────────

/** Re-render every second while `active`; returns the current time. */
function useClock(active: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now()); // catch up at once: the state may date from when the page opened
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

/** "9:41" from milliseconds. */
function countdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/** The pair button, then the QR code, code and countdown. */
function PairCard({ onPaired }: { onPaired: () => void }) {
  const [pairing, setPairing] = useState<PairingCode | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const now = useClock(pairing !== null);
  const left = pairing ? pairing.expiresAt - now : 0;
  const expired = pairing !== null && left <= 0;

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      setPairing(await api<PairingCode>("/devices/pairing-code", { method: "POST" }));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const done = () => {
    setPairing(null);
    onPaired();
  };

  if (!pairing) {
    return (
      <div class="card flex flex-col items-start gap-5 rounded-card p-6 md:flex-row md:items-center md:p-8">
        <span class="grid size-14 shrink-0 place-items-center rounded-full bg-cyan/10 text-cyan">
          <Icon name="qrCode" size={30} />
        </span>
        <div class="flex-1">
          <h2 class="title-md">Pair the Aura app</h2>
          <p class="mt-1 text-dim">Show a QR code to scan with Aura. Each code works once, for 10 minutes.</p>
          <InlineError error={error} />
        </div>
        <button type="button" class="btn-glow shrink-0" onClick={create} disabled={busy}>
          <Icon name="add" size={20} />
          {busy ? "Creating…" : "Pair a device"}
        </button>
      </div>
    );
  }

  return (
    <div class="card grid gap-8 rounded-card p-6 md:grid-cols-[auto_1fr] md:p-8">
      <div class="mx-auto w-full max-w-64 md:w-64">
        <div class={`rounded-panel bg-white p-2 ${expired ? "opacity-20" : ""}`}>
          <QrCode text={pairing.setup} label="QR code for pairing Aura" />
        </div>
      </div>
      <div class="flex flex-col gap-5">
        <div>
          <h2 class="title-md">{expired ? "This code has expired" : "Scan with Aura"}</h2>
          <ol class="mt-3 list-decimal space-y-1 pl-5 text-dim">
            <li>In Aura, open Settings and choose Add server.</li>
            <li>Scan this QR code. Or enter the address and code below.</li>
            <li>Aura signs in as you. Come back here and press Done.</li>
          </ol>
        </div>
        <dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2">
          <dt class="text-dim">Server</dt>
          <dd class="break-all font-medium">{pairing.serverUrl}</dd>
          <dt class="text-dim">Code</dt>
          <dd class="font-mono text-2xl font-semibold tracking-[0.2em] text-cyan">{pairing.code}</dd>
          <dt class="text-dim">Expires</dt>
          <dd class="tabular-nums" aria-live="off">
            {expired ? "Expired" : `in ${countdown(left)}`}
          </dd>
        </dl>
        <p class="flex gap-2 text-sm text-dim">
          <Icon name="info" size={18} class="mt-0.5 shrink-0" />
          This code signs a device in to your account. Don't share it or post a screenshot of it.
        </p>
        <div class="flex flex-wrap gap-3">
          {expired ? (
            <button type="button" class="btn-glow" onClick={create} disabled={busy}>
              <Icon name="refresh" size={20} /> New code
            </button>
          ) : (
            <button type="button" class="btn-glow" onClick={done}>
              <Icon name="check" size={20} /> Done
            </button>
          )}
          <button type="button" class="btn-ghost" onClick={() => setPairing(null)}>
            Cancel
          </button>
        </div>
        <InlineError error={error} />
      </div>
    </div>
  );
}

/**
 * A QR code drawn as one SVG path (no innerHTML, so the strict CSP holds).
 * Error correction M survives a little glare on a laptop screen.
 */
export function QrCode({ text, label }: { text: string; label: string }) {
  const qr = encode(text, { ecc: "M", border: 2 });
  let d = "";
  qr.data.forEach((row, y) =>
    row.forEach((on, x) => {
      if (on) d += `M${x} ${y}h1v1h-1z`;
    }),
  );
  return (
    <svg
      viewBox={`0 0 ${qr.size} ${qr.size}`}
      role="img"
      aria-label={label}
      class="block h-auto w-full"
      shape-rendering="crispEdges"
    >
      <path d={d} fill="#000" />
    </svg>
  );
}
