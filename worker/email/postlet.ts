/**
 * Outbound email through your Postlet Worker (/api/v1/messages/send).
 * Supports bearer agent API keys (`plt_...`),
 * optional Cloudflare Access service tokens and an optional shared secret.
 */
import type { Env } from "../env";

/** True when the Postlet secrets are set. */
export function isPostletConfigured(env: Pick<Env, "POSTLET_URL" | "POSTLET_API_KEY">): boolean {
  return Boolean(env.POSTLET_URL?.trim() && env.POSTLET_API_KEY?.trim());
}

export interface SendEmailInput {
  to: string[];
  subject: string;
  textBody: string;
  htmlBody: string;
}

/**
 * Send one email through Postlet.
 * @throws Error when Postlet isn't configured or refuses the message.
 */
export async function sendPostletEmail(env: Env, fetchFn: typeof fetch, input: SendEmailInput): Promise<void> {
  const baseUrl = env.POSTLET_URL?.trim().replace(/\/+$/, "");
  const apiKey = env.POSTLET_API_KEY?.trim();
  if (!baseUrl || !apiKey) throw new Error("Postlet is not configured (POSTLET_URL / POSTLET_API_KEY missing)");

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`,
  };
  if (env.POSTLET_ACCESS_CLIENT_ID?.trim() && env.POSTLET_ACCESS_CLIENT_SECRET?.trim()) {
    headers["CF-Access-Client-Id"] = env.POSTLET_ACCESS_CLIENT_ID.trim();
    headers["CF-Access-Client-Secret"] = env.POSTLET_ACCESS_CLIENT_SECRET.trim();
  }
  if (env.POSTLET_SERVICE_SECRET?.trim()) {
    headers["X-Postlet-Service-Secret"] = env.POSTLET_SERVICE_SECRET.trim();
  }

  const payload: Record<string, unknown> = { ...input };
  const fromAddress = env.POSTLET_FROM_ADDRESS?.trim();
  if (fromAddress) payload["fromAddress"] = fromAddress;

  const res = await fetchFn(`${baseUrl}/api/v1/messages/send`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(data?.error ? `Postlet (${res.status}): ${data.error}` : `Postlet returned HTTP ${res.status}`);
  }
}

/** Escape text for safe inclusion in HTML email bodies. */
function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

/** Build the invite email for a new household member. */
export function buildInviteEmail(input: {
  inviterName: string;
  role: string;
  url: string;
}): Omit<SendEmailInput, "to"> {
  const roleText =
    input.role === "admin"
      ? "as an admin"
      : input.role === "contributor"
        ? "and can add books and podcasts"
        : input.role === "power_user"
          ? "and can download books and subscribe to podcasts"
          : "to listen";
  const subject = `${input.inviterName} invited you to Aura audiobooks`;
  const textBody = [
    `${input.inviterName} invited you to the household audiobook library ${roleText}.`,
    "",
    `Open ${input.url} and sign in with this Google account.`,
    "",
    "To listen on your phone, install Aura, then open Devices on the website and scan the pairing QR code.",
  ].join("\n");
  const htmlBody = `<!doctype html><html><body style="font-family:Inter,Arial,sans-serif;background:#000;color:#e2e8f0;padding:24px">
<h1 style="font-weight:600;font-size:22px">You're invited to Aura</h1>
<p>${escapeHtml(input.inviterName)} invited you to the household audiobook library ${escapeHtml(roleText)}.</p>
<p><a href="${escapeHtml(input.url)}" style="color:#00f0ff">Open ${escapeHtml(input.url)}</a> and sign in with this Google account.</p>
<p style="color:#cfc4c5">To listen on your phone, install Aura, then open <b>Devices</b> on the website and scan the pairing QR code.</p>
</body></html>`;
  return { subject, textBody, htmlBody };
}
