/**
 * BigQuery job priority (`INTERACTIVE` vs `BATCH`) and optional reservation
 * routing.
 *
 * Interactive exploration (SQL consoles, notebooks, agents, MCP, ad-hoc
 * queries, on-demand/viewer/preview/publish binding refreshes, ad-hoc dbt)
 * stays on `INTERACTIVE` so users get immediate slot scheduling.
 *
 * Background workloads — sync/CDC writes, scheduled app binding refreshes, and
 * scheduled/CI dbt runs — default to `BATCH`, which yields to `INTERACTIVE`
 * jobs on shared reservations and can use idle/batch capacity at lower cost.
 *
 * A job's priority comes from, in order: the explicit `priority` query option,
 * the enclosing `withBigQueryJobPriority` context (for driver helpers such as
 * `upsertBatch` or streaming binding builds), then `INTERACTIVE`.
 *
 * Rollback env vars (read here and nowhere else):
 * - `BQ_SYNC_WRITE_PRIORITY=INTERACTIVE` rolls sync/CDC writes back.
 * - `BQ_BINDING_SCHEDULED_PRIORITY=INTERACTIVE` rolls scheduled binding
 *   refreshes back.
 * - `BQ_DBT_SCHEDULED_PRIORITY=INTERACTIVE` rolls scheduled/CI dbt runs back.
 * - `BQ_DBT_PRIORITY=BATCH|INTERACTIVE` overrides priority for all dbt runs.
 *
 * Optional reservation routing:
 * - Connection fields `batch_reservation`, `interactive_reservation`, or
 *   `reservation` (full resource name
 *   `projects/{project}/locations/{location}/reservations/{reservation}`, or
 *   `"none"` for on-demand when allowed by org policy).
 * - Env defaults `BQ_BATCH_RESERVATION` and `BQ_INTERACTIVE_RESERVATION`.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export type BigQueryJobPriority = "INTERACTIVE" | "BATCH";

export type DbtPriorityTrigger =
  "schedule" | "manual" | "agent" | "ci" | "adhoc";

export interface BigQueryReservationConfig {
  reservation?: unknown;
  batch_reservation?: unknown;
  interactive_reservation?: unknown;
}

const storage = new AsyncLocalStorage<BigQueryJobPriority>();

function parsePriorityEnv(envName: string): BigQueryJobPriority | undefined {
  const raw = (process.env[envName] || "").trim().toUpperCase();
  if (raw === "INTERACTIVE" || raw === "BATCH") return raw;
  return undefined;
}

function cleanReservation(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

/** The priority for a sync or CDC write: BATCH unless the env says otherwise. */
export function syncWritePriority(): BigQueryJobPriority {
  return parsePriorityEnv("BQ_SYNC_WRITE_PRIORITY") === "INTERACTIVE"
    ? "INTERACTIVE"
    : "BATCH";
}

/**
 * The priority for a scheduled background app binding refresh: BATCH unless
 * `BQ_BINDING_SCHEDULED_PRIORITY=INTERACTIVE`. On-demand viewer, preview,
 * manual, and publish/after-publish refreshes stay INTERACTIVE.
 */
export function scheduledBindingPriority(): BigQueryJobPriority {
  return parsePriorityEnv("BQ_BINDING_SCHEDULED_PRIORITY") === "INTERACTIVE"
    ? "INTERACTIVE"
    : "BATCH";
}

/**
 * The priority for a dbt run:
 * - Scheduled and CI runs default to `BATCH` (override with
 *   `BQ_DBT_SCHEDULED_PRIORITY` or `BQ_DBT_PRIORITY`).
 * - Interactive/manual/agent/ad-hoc runs default to `INTERACTIVE` (override
 *   with `BQ_DBT_PRIORITY`).
 */
export function dbtRunPriority(
  trigger?: DbtPriorityTrigger,
): BigQueryJobPriority {
  const isBackground = trigger === "schedule" || trigger === "ci";
  if (isBackground) {
    return (
      parsePriorityEnv("BQ_DBT_SCHEDULED_PRIORITY") ??
      parsePriorityEnv("BQ_DBT_PRIORITY") ??
      "BATCH"
    );
  }
  return parsePriorityEnv("BQ_DBT_PRIORITY") ?? "INTERACTIVE";
}

/**
 * Optional BigQuery reservation for a job, in precedence order:
 * explicit option -> connection tier-specific reservation -> connection
 * default reservation -> env (`BQ_BATCH_RESERVATION` /
 * `BQ_INTERACTIVE_RESERVATION`).
 */
export function resolveBigQueryReservation(
  priority: BigQueryJobPriority,
  connection?: BigQueryReservationConfig | null,
  explicit?: string,
): string | undefined {
  const fromExplicit = cleanReservation(explicit);
  if (fromExplicit) return fromExplicit;

  if (connection) {
    const tierSpecific =
      priority === "BATCH"
        ? cleanReservation(connection.batch_reservation)
        : cleanReservation(connection.interactive_reservation);
    if (tierSpecific) return tierSpecific;
    const connDefault = cleanReservation(connection.reservation);
    if (connDefault) return connDefault;
  }

  return priority === "BATCH"
    ? cleanReservation(process.env.BQ_BATCH_RESERVATION)
    : cleanReservation(process.env.BQ_INTERACTIVE_RESERVATION);
}

/** Run `fn` with this priority on every BigQuery query job it starts. */
export function withBigQueryJobPriority<T>(
  priority: BigQueryJobPriority,
  fn: () => T,
): T {
  return storage.run(priority, fn);
}

/** Run `fn` as a sync write: `withBigQueryJobPriority(syncWritePriority())`. */
export function asSyncWrite<T>(fn: () => T): T {
  return withBigQueryJobPriority(syncWritePriority(), fn);
}

/**
 * Run `fn` as a scheduled background binding refresh:
 * `withBigQueryJobPriority(scheduledBindingPriority())`.
 */
export function asScheduledBinding<T>(fn: () => T): T {
  return withBigQueryJobPriority(scheduledBindingPriority(), fn);
}

/** The priority for one job: the explicit option, the context, INTERACTIVE. */
export function resolveBigQueryJobPriority(
  explicit?: BigQueryJobPriority,
): BigQueryJobPriority {
  return explicit ?? storage.getStore() ?? "INTERACTIVE";
}

/**
 * How long a BATCH job may sit in PENDING before the caller stops waiting:
 * BQ_BATCH_PENDING_MAX_WAIT_MS, else 10 minutes, at most 6 hours. This wait
 * is on top of the job's run budget, which counts from the job's start.
 * 10 minutes keeps a queued MERGE plus its run inside the 15-minute step
 * limits (connector webhook batches); a longer queue fails the step, and the
 * step's own retry takes over.
 */
export function batchPendingMaxWaitMs(): number {
  const fromEnv = Number.parseInt(
    process.env.BQ_BATCH_PENDING_MAX_WAIT_MS || "",
    10,
  );
  return Number.isFinite(fromEnv) && fromEnv >= 1000
    ? Math.min(fromEnv, 6 * 60 * 60 * 1000)
    : 10 * 60 * 1000;
}
