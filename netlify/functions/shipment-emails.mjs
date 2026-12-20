// Scheduled fallback for transactional shipment emails (Gmail API, OAuth scope gmail.send).
// Notices are normally sent immediately by the admin API right after a shipment or status
// change is saved; this run picks up anything left over (Gmail or Supabase briefly
// unavailable, an earlier notice of the same guide still open) and performs safe retries.
// It runs only on the published production deploy and has no public URL. It does nothing
// unless EMAIL_NOTIFICATIONS_ENABLED is "true", SHIPMENT_EMAIL_FROM, GMAIL_CLIENT_ID,
// GMAIL_CLIENT_SECRET and the Supabase server key are configured, and Gmail was connected from
// the admin panel with that same account.
import { readEnv } from "../lib/admin-auth.mjs";
import { processQueue } from "../lib/shipment-email.mjs";

export default async (_req, context) => {
  try {
    const summary = await processQueue({
      env: readEnv,
      deployContext: context?.deploy?.context,
      published: context?.deploy?.published
    });
    if (summary.claimed || (summary.ready && summary.reason)) {
      console.log(`[shipment-emails] claimed=${summary.claimed} sent=${summary.sent} retried=${summary.retried} failed=${summary.failed} uncertain=${summary.uncertain}${summary.reason ? " reason=" + summary.reason : ""}`);
    }
  } catch (error) {
    console.error(`[shipment-emails] run failed: ${error?.name || "error"}`);
  }
};

export const config = {
  schedule: "*/2 * * * *"
};
