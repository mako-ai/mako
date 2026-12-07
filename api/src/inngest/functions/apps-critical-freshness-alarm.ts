/**
 * 15-minute freshness alarm for `critical` tier Apps data bindings
 * (critical-freshness-alarm.ts).
 *
 * Alerts via structured error logs (and optional Slack webhook when
 * `APPS_FRESHNESS_ALERT_WEBHOOK_URL` is set) whenever a `critical` binding's
 * most recent fresh run (`ready` or `skipped`) exceeds the SLA threshold
 * (default 75 minutes via `APPS_CRITICAL_FRESHNESS_MAX_AGE_MINUTES`).
 */
import { inngest } from "../client";
import { checkCriticalAppsFreshness } from "../../apps/critical-freshness-alarm";

export const appsCriticalFreshnessAlarmFunction = inngest.createFunction(
  {
    id: "apps-critical-freshness-alarm",
    name: "Apps Critical Freshness Alarm",
    // One sweep at a time so concurrent ticks cannot race the webhook cooldown.
    concurrency: { limit: 1 },
    // Next tick runs in 15 minutes; no retry loop needed.
    retries: 0,
    triggers: { cron: "*/15 * * * *" },
  },
  async ({ step }) => {
    const result = await step.run("check-critical-freshness", async () => {
      const check = await checkCriticalAppsFreshness();
      return {
        checked: check.checked,
        staleCount: check.stale.length,
        stale: check.stale.map(item => ({
          workspaceId: item.workspaceId,
          projectId: item.projectId,
          appSlug: item.appSlug,
          binding: item.binding,
          reason: item.reason,
          ageMinutes: item.ageMinutes,
          lastFreshAt: item.lastFreshAt ? item.lastFreshAt.toISOString() : null,
          lastStatus: item.lastStatus,
          lastError: item.lastError,
          maxAgeMinutes: item.maxAgeMinutes,
        })),
        logged: check.logged,
        webhookSent: check.webhookSent,
        webhookSuppressed: check.webhookSuppressed,
        webhookError: check.webhookError,
      };
    });
    return result;
  },
);
