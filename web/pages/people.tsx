/**
 * /settings/people (admins): who's in the household and what each person
 * can do.
 *
 * Two gates decide access. Cloudflare Access decides who can reach the site
 * at all (the Google sign-in allow list); roles here decide what they can do
 * once inside. An invite sets the role someone gets on their first sign-in,
 * which is why every invite comes with a reminder to add the email to the
 * Access policy too. The Worker enforces the rules (the last admin can't be
 * demoted, ADMIN_EMAILS people are always admins); this page shows its
 * answers.
 */
import { useState } from "preact/hooks";
import type { Invite, InviteResult, Role, UserAdmin, UserList } from "../../shared/schemas";
import { Icon, type IconName } from "../components/icons";
import { Group, SubPageHeader } from "../components/rows";
import { Confirm } from "../components/sheet";
import { Avatar, ErrorState, InlineError, Page, PageLoading } from "../components/ui";
import { api, errorMessage } from "../lib/api";
import { formatDate, formatRelative } from "../lib/format";
import { invalidate, useResource } from "../lib/resource";
import { me } from "../lib/session";
import { showToast } from "../lib/toast";

// ─── Roles ──────────────────────────────────────────────────────────────────

/** Each role's name, icon and what it adds, in order from least to most. */
export const ROLE_INFO: Record<Role, { label: string; icon: IconName; can: string }> = {
  listener: {
    label: "Listener",
    icon: "headphones",
    can: "Listens, tracks progress and stats, and pairs their own devices.",
  },
  power_user: {
    label: "Power User",
    icon: "download",
    can: "Also downloads books and subscribes to podcasts. Can't upload books, edit details, delete anything or manage people.",
  },
  contributor: {
    label: "Contributor",
    icon: "upload",
    can: "Also uploads books, edits details and rescans the library. Can't delete anything or manage people.",
  },
  admin: {
    label: "Admin",
    icon: "adminPanelSettings",
    can: "Everything: also deletes books and shows, manages people and devices, and undoes anyone's edits.",
  },
};

const ROLES = Object.keys(ROLE_INFO) as Role[];

/** Invites nobody has used yet (used ones are just members now). */
export function pendingInvites(invites: Invite[], users: UserAdmin[]): Invite[] {
  const members = new Set(users.map((u) => u.email));
  return invites.filter((i) => i.acceptedAt === null && !members.has(i.email));
}

/** "Joined 3 Mar 2026 · seen 2 hours ago · 2 devices". */
export function memberDetails(user: UserAdmin, now = Date.now()): string {
  const parts = [`Joined ${formatDate(user.createdAt)}`];
  parts.push(user.lastSeenAt ? `seen ${formatRelative(user.lastSeenAt, now)}` : "not seen yet");
  if (user.deviceCount > 0) parts.push(`${user.deviceCount} device${user.deviceCount === 1 ? "" : "s"}`);
  return parts.join(" · ");
}

// ─── Page ───────────────────────────────────────────────────────────────────

export function PeoplePage() {
  const list = useResource<UserList>("/users");
  const [removing, setRemoving] = useState<UserAdmin | null>(null);
  const myId = me.value?.user.id;

  if (list.error && !list.data) {
    return (
      <Page narrow>
        <SubPageHeader title="People" />
        <ErrorState error={list.error} onRetry={list.reload} />
      </Page>
    );
  }
  if (!list.data) {
    return (
      <Page narrow>
        <SubPageHeader title="People" />
        <PageLoading />
      </Page>
    );
  }

  const { users, invites } = list.data;
  const pending = pendingInvites(invites, users);

  return (
    <Page narrow>
      <SubPageHeader title="People">
        Cloudflare Access decides who can reach this site. Roles here decide what each person can do once they're in.
      </SubPageHeader>

      <InviteCard />

      <Group title={`Members (${users.length})`}>
        {users.map((u) => (
          <MemberRow key={u.id} user={u} isMe={u.id === myId} onRemove={() => setRemoving(u)} />
        ))}
      </Group>

      {pending.length > 0 && (
        <Group title="Waiting to sign in">
          {pending.map((i) => (
            <InviteRow key={i.email} invite={i} />
          ))}
        </Group>
      )}

      <Group title="What each role can do">
        {ROLES.map((r) => (
          <div key={r} class="flex gap-4 p-5 md:p-6">
            <Icon name={ROLE_INFO[r].icon} class="mt-0.5 shrink-0 text-cyan" />
            <div class="min-w-0 flex-1">
              <p class="font-medium">{ROLE_INFO[r].label}</p>
              <p class="mt-1 text-sm text-dim">{ROLE_INFO[r].can}</p>
            </div>
          </div>
        ))}
      </Group>

      <Confirm
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title={`Remove ${removing?.name ?? removing?.email ?? "this person"}?`}
        confirmLabel="Remove"
        destructive
        onConfirm={async () => {
          if (!removing) return;
          await api(`/users/${encodeURIComponent(removing.id)}`, { method: "DELETE" });
          showToast(`${removing.name ?? removing.email} removed`);
          invalidate("/users", "/devices");
        }}
      >
        <p>
          This deletes their account, listening progress and stats, and signs out their devices at once. Books stay in
          the library.
        </p>
        <p class="mt-3">
          Also take <span class="font-medium text-silver">{removing?.email}</span> off the Access policy. While Access
          still lets them in, signing in again gives them a fresh listener account.
        </p>
      </Confirm>
    </Page>
  );
}

// ─── Members ────────────────────────────────────────────────────────────────

/** One member: who they are, their role (changeable unless it's you), Remove. */
function MemberRow({ user, isMe, onRemove }: { user: UserAdmin; isMe: boolean; onRemove: () => void }) {
  const [saving, setSaving] = useState(false);
  const display = user.name ?? user.email;

  const changeRole = async (role: Role) => {
    setSaving(true);
    try {
      await api(`/users/${encodeURIComponent(user.id)}`, { method: "PATCH", json: { role } });
      showToast(`${display} is now ${role === "admin" ? "an" : "a"} ${ROLE_INFO[role].label.toLowerCase()}`);
      invalidate("/users");
    } catch (err) {
      // The select snaps back to the saved role when the list reloads.
      showToast(errorMessage(err), "error", 6000);
      invalidate("/users");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div class="flex flex-wrap items-center gap-x-4 gap-y-3 p-5 md:p-6">
      <Avatar name={display} />
      <div class="min-w-0 flex-1 basis-48">
        <p class="truncate font-medium">{display}</p>
        {user.name && <p class="truncate text-sm text-dim">{user.email}</p>}
        <p class="mt-0.5 text-sm text-dim">{memberDetails(user)}</p>
        {isMe && (
          // Your own role is shown, not editable: changing it here could lock
          // you out of this page.
          <p class="mt-2 flex flex-wrap gap-2 text-xs">
            <span class="chip py-0.5" style={{ "--chip": "var(--color-cyan)" }}>
              You
            </span>
            <span class="chip py-0.5" style={{ "--chip": "var(--color-purple)" }}>
              {ROLE_INFO[user.role].label}
            </span>
          </p>
        )}
      </div>
      {!isMe && (
        // On phones these wrap under the name, indented past the avatar.
        <div class="ml-14 flex shrink-0 items-center gap-2 sm:ml-0">
          <select
            class="select-pill"
            aria-label={`Role for ${display}`}
            value={user.role}
            disabled={saving}
            onChange={(e) => void changeRole(e.currentTarget.value as Role)}
          >
            {ROLES.map((r) => (
              <option key={r} value={r}>
                {ROLE_INFO[r].label}
              </option>
            ))}
          </select>
          <button type="button" class="btn-icon" aria-label={`Remove ${display}`} title="Remove" onClick={onRemove}>
            <Icon name="delete" size={20} />
          </button>
        </div>
      )}
    </div>
  );
}

// ─── Invites ────────────────────────────────────────────────────────────────

/** A pending invite with Cancel. */
function InviteRow({ invite }: { invite: Invite }) {
  const [busy, setBusy] = useState(false);

  const cancel = async () => {
    setBusy(true);
    try {
      await api(`/users/invites/${encodeURIComponent(invite.email)}`, { method: "DELETE" });
      showToast(`Invite for ${invite.email} cancelled`);
      invalidate("/users");
    } catch (err) {
      showToast(errorMessage(err), "error", 6000);
      setBusy(false);
    }
  };

  return (
    <div class="flex flex-wrap items-center gap-x-4 gap-y-3 p-5 md:p-6">
      <Icon name="mail" class="shrink-0 text-purple" />
      <div class="min-w-0 flex-1 basis-48">
        <p class="truncate font-medium">{invite.email}</p>
        <p class="mt-0.5 text-sm text-dim">
          {ROLE_INFO[invite.role].label} · invited {formatRelative(invite.createdAt)}
        </p>
      </div>
      <button type="button" class="btn-ghost shrink-0 px-4 py-2 text-sm" disabled={busy} onClick={cancel}>
        {busy ? "Cancelling…" : "Cancel invite"}
      </button>
    </div>
  );
}

/** Email + role + Invite, then what to do next (Access, sharing the link). */
function InviteCard() {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("listener");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState<InviteResult | null>(null);

  const submit = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await api<InviteResult>("/users/invites", { method: "POST", json: { email: email.trim(), role } });
      setResult(res);
      setEmail("");
      invalidate("/users");
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(location.origin);
      showToast("Link copied");
    } catch {
      showToast("Couldn't copy. Select the link and copy it instead.", "error");
    }
  };

  return (
    <section class="card mb-10 rounded-card p-6 md:p-8">
      <div class="flex items-start gap-4">
        <span class="grid size-12 shrink-0 place-items-center rounded-full bg-cyan/10 text-cyan">
          <Icon name="personAdd" size={26} />
        </span>
        <div class="min-w-0">
          <h2 class="title-md">Invite someone</h2>
          <p class="mt-1 text-dim">They get this role the first time they sign in with Google.</p>
        </div>
      </div>

      {/* Phones stack email, role, what the role can do, then Invite; wider
          screens put the three controls in a row with the description under. */}
      <form class="mt-6 flex flex-col gap-4 sm:flex-row sm:flex-wrap sm:items-end" onSubmit={submit}>
        <label class="min-w-0 flex-1">
          <span class="label-sm text-dim">Email</span>
          <input
            type="email"
            class="input-ghost mt-1"
            required
            autocomplete="off"
            placeholder="name@gmail.com"
            value={email}
            onInput={(e) => setEmail(e.currentTarget.value)}
          />
        </label>
        <label class="shrink-0">
          <span class="label-sm block text-dim">Role</span>
          <select class="select-pill mt-2" value={role} onChange={(e) => setRole(e.currentTarget.value as Role)}>
            {ROLES.map((r) => (
              <option key={r} value={r}>
                {ROLE_INFO[r].label}
              </option>
            ))}
          </select>
        </label>
        <p class="-mt-1 text-sm text-dim sm:order-last sm:mt-0 sm:basis-full">{ROLE_INFO[role].can}</p>
        <button type="submit" class="btn-glow shrink-0" disabled={busy || !email.trim()}>
          <Icon name="personAdd" size={20} />
          {busy ? "Inviting…" : "Invite"}
        </button>
      </form>
      <InlineError error={error} />

      {result && (
        <div class="mt-6 rounded-panel bg-surface-low p-5" role="status">
          <p class="flex items-start gap-2 font-medium">
            <Icon name="checkCircle" size={20} class="mt-0.5 shrink-0 text-cyan" />
            <span class="min-w-0 [overflow-wrap:anywhere]">
              {result.invite.email} is invited as {ROLE_INFO[result.invite.role].label.toLowerCase()}.
            </span>
          </p>
          <ol class="mt-3 list-decimal space-y-2 pl-6 text-sm text-dim">
            <li class="text-silver">{result.accessReminder}</li>
            <li>
              {result.emailSent ? (
                "We emailed them the link."
              ) : (
                <>
                  Send them the link:{" "}
                  <button type="button" class="inline-flex items-center gap-1 font-mono text-cyan" onClick={copyLink}>
                    {location.origin}
                    <Icon name="contentCopy" size={16} label="Copy link" />
                  </button>
                </>
              )}
            </li>
          </ol>
          <button type="button" class="btn-ghost mt-4 px-4 py-1.5 text-sm" onClick={() => setResult(null)}>
            Done
          </button>
        </div>
      )}
    </section>
  );
}
