/**
 * /settings: account, playback, Aura devices and about.
 *
 * Laid out like Aura's settings screen: grouped glass cards of rows. Admin
 * tools (upload, ingest status, users) are added to the "Library" group when
 * the signed-in role allows them.
 */
import { useState } from "preact/hooks";
import type { Me, Role } from "../../shared/schemas";
import { Icon } from "../components/icons";
import { Group, LinkRow, Row } from "../components/rows";
import { Avatar, InlineError, Page } from "../components/ui";
import { api, API } from "../lib/api";
import { deviceTimeZone } from "../lib/format";
import { can, me } from "../lib/session";
import { showToast } from "../lib/toast";
import { rate, setRate } from "../player/player";

/** Set by Vite at build time (vite.config.ts); "dev" in tests. */
const VERSION = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "dev";

/** Default speeds offered here; Now Playing has the same presets. */
const SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2];

/** What each role can do, in a sentence. */
const ROLE_TEXT: Record<Role, { label: string; text: string }> = {
  listener: { label: "Listener", text: "Can listen to everything and keep progress in sync." },
  power_user: { label: "Power User", text: "Can also download books and subscribe to podcasts." },
  contributor: { label: "Contributor", text: "Can also upload books, edit details and scan the library." },
  admin: { label: "Admin", text: "Full access, including deleting and managing people." },
};

export function SettingsPage() {
  const session = me.value;
  if (!session) return null; // app.tsx doesn't render pages until /me has loaded

  return (
    <Page narrow>
      <h1 class="headline-lg mb-8 md:text-5xl md:leading-[3.5rem]">Settings</h1>

      <Group title="Account">
        <AccountCard session={session} />
        <TimeZoneRow current={session.user.timezone} />
      </Group>

      <Group title="Playback">
        <Row
          icon="speed"
          title="Default speed"
          description="Used on this browser. Each speed change in the player is remembered too."
        >
          <div class="mt-4 flex flex-wrap gap-2" role="group" aria-label="Default speed">
            {SPEEDS.map((s) => (
              <button
                key={s}
                type="button"
                class="btn-ghost min-w-16 px-4 py-2 text-sm tabular-nums"
                aria-pressed={rate.value === s}
                onClick={() => setRate(s)}
              >
                {s}×
              </button>
            ))}
          </div>
        </Row>
      </Group>

      <LibraryGroup />

      <Group title="Aura app">
        <LinkRow
          href="/settings/devices"
          icon="mobile"
          title="Devices"
          description="Pair the Aura app with a QR code, or sign a phone out."
        />
      </Group>

      <Group title="About">
        <Row
          icon="info"
          title={`AuraWeb ${VERSION}`}
          description="Streams your library from Cloudflare R2. Progress syncs with Aura."
        />
        <LinkRow
          href={`${API}/openapi.json`}
          external
          icon="menuBook"
          title="API description"
          description="OpenAPI document for /api/v1, for building clients."
        />
        <LinkRow
          href="/cdn-cgi/access/logout"
          external
          icon="logout"
          title="Sign out"
          description="Signs this browser out of Cloudflare Access. Paired Aura devices stay signed in."
        />
      </Group>
    </Page>
  );
}

// ─── Library tools ─────────────────────────────────────────────────────────

/** Upload, ingest status and people: shown to the roles that can use them. */
function LibraryGroup() {
  const upload = can("upload");
  const ingest = can("library.ingest.view");
  const people = can("users.manage");
  if (!upload && !ingest && !people) return null;
  return (
    <Group title="Library">
      {upload && (
        <LinkRow
          href="/upload"
          icon="cloudUpload"
          title="Upload"
          description="Add audiobooks or podcast episodes from this computer, a folder at a time."
        />
      )}
      {ingest && (
        <LinkRow
          href="/settings/ingest"
          icon="manageSearch"
          title="Ingest status"
          description="How every folder in the library was read, problems first. Rescan or fill in missing details."
        />
      )}
      {people && (
        <LinkRow
          href="/settings/people"
          icon="group"
          title="People"
          description="Invite your household, choose what each person can do, or remove someone."
        />
      )}
    </Group>
  );
}

// ─── Account ────────────────────────────────────────────────────────────────

/** Name (editable), email and role. */
function AccountCard({ session }: { session: Me }) {
  const { user } = session;
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(user.name ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const role = ROLE_TEXT[user.role];

  const save = async (event: Event) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      me.value = await api<Me>("/me", { method: "PATCH", json: { name: name.trim() } });
      setEditing(false);
      showToast("Name saved");
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="flex flex-col gap-5 p-5 sm:flex-row sm:items-center md:p-6">
      <Avatar name={user.name || user.email} size={64} />
      <div class="min-w-0 flex-1">
        {editing ? (
          <form onSubmit={save} class="flex flex-col gap-3">
            <label class="label-sm text-dim" for="account-name">
              Name
            </label>
            <input
              id="account-name"
              class="input-ghost text-lg"
              value={name}
              maxLength={80}
              required
              autoComplete="name"
              onInput={(e) => setName(e.currentTarget.value)}
            />
            <InlineError error={error} />
            <div class="flex gap-2">
              <button type="submit" class="btn-glow px-5 py-2" disabled={busy || !name.trim()}>
                {busy ? "Saving…" : "Save"}
              </button>
              <button
                type="button"
                class="btn-ghost px-5 py-2"
                onClick={() => {
                  setEditing(false);
                  setName(user.name ?? "");
                }}
              >
                Cancel
              </button>
            </div>
          </form>
        ) : (
          <>
            <p class="title-md flex items-center gap-2">
              <span class="truncate">{user.name || "No name yet"}</span>
              <button type="button" class="btn-icon size-9" onClick={() => setEditing(true)} aria-label="Edit name">
                <Icon name="edit" size={18} />
              </button>
            </p>
            <p class="truncate text-dim">{user.email}</p>
            <p class="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
              <span class="rounded-full border border-purple/50 bg-purple/10 px-3 py-0.5 font-semibold text-purple">
                {role.label}
              </span>
              <span class="text-dim">{role.text}</span>
            </p>
          </>
        )}
      </div>
    </div>
  );
}

/** Every IANA zone the browser knows, or just the current ones on old browsers. */
function allTimeZones(current: string): string[] {
  const zones = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
  const set = new Set([...zones, current, deviceTimeZone(), "UTC"]);
  return [...set].sort();
}

/** The account's time zone: where stats days start and end. */
function TimeZoneRow({ current }: { current: string | null }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const device = deviceTimeZone();
  const value = current ?? device;

  const save = async (timezone: string) => {
    setBusy(true);
    setError(null);
    try {
      me.value = await api<Me>("/me", { method: "PATCH", json: { timezone } });
      showToast("Time zone saved");
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Row
      icon="schedule"
      title="Time zone"
      description="Listening stats count days from midnight here, on every device."
    >
      <div class="mt-4 flex flex-wrap items-center gap-3">
        <select
          class="select-pill max-w-full"
          aria-label="Time zone"
          value={value}
          disabled={busy}
          onChange={(e) => void save(e.currentTarget.value)}
        >
          {allTimeZones(value).map((z) => (
            <option key={z} value={z}>
              {z.replace(/_/g, " ")}
            </option>
          ))}
        </select>
        {value !== device && (
          <button type="button" class="btn-ghost px-4 py-2 text-sm" disabled={busy} onClick={() => void save(device)}>
            Use this device's ({device.replace(/_/g, " ")})
          </button>
        )}
      </div>
      <InlineError error={error} />
    </Row>
  );
}
