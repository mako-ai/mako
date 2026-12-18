/**
 * Close Event Log API polling (`/event/`), for two gaps left when a Close
 * connection runs without webhooks:
 *
 * 1. `custom_objects`: Close has no list or Search endpoint for custom objects
 *    without a `lead_id`. Polling `GET /event/?object_type=custom_object`
 *    (cursor-paginated, 30-day retention) discovers every created, updated and
 *    deleted custom object; live ones are fetched via `GET /custom_object/{id}/`
 *    and deleted ones (or 404s on fetch) emit soft-delete tombstones.
 * 2. Delete tombstones for Search entities (`leads`, `contacts`,
 *    `opportunities`, `activities:*`): Search returns live rows only. On
 *    incremental polls (`since` set), polling
 *    `GET /event/?object_type=<type>&action=deleted&date_updated__gte=<since>`
 *    emits soft-delete tombstones (`is_deleted = true`, `_mako_deleted_at`) so
 *    deleted or merged-away rows are marked deleted in the warehouse.
 */
import type { ReadBatch } from "@makoai/connector-sdk";
import { type CloseClient, CloseHttpError } from "./client.ts";
import { normalizeClosePayload } from "./records.ts";

type Row = Record<string, unknown>;

export const EVENT_PAGE_SIZE = 50;

/**
 * Close's `GET /event/` requires BOTH `object_type` and `action` together
 * (omitting either returns HTTP 400). Walk all three actions for
 * `custom_objects` in a deterministic, chunk-resumable order.
 */
export const CUSTOM_OBJECT_EVENT_ACTIONS = [
  "created",
  "updated",
  "deleted",
] as const;

/** A Close object id: a prefix, `_`, then letters and digits. */
const CLOSE_ID = /^[a-z]+_[A-Za-z0-9]{1,64}$/;

export interface CloseEventEntry {
  id?: string;
  object_type?: string;
  object_id?: string;
  action?: string;
  date_created?: string;
  date_updated?: string;
  data?: unknown;
  previous_data?: unknown;
}

interface CloseEventPageResponse {
  data?: CloseEventEntry[];
  cursor_next?: string | null;
}

export function eventPageSize(value: unknown): number {
  const n = Number(value);
  return Number.isInteger(n) && n > 0
    ? Math.min(n, EVENT_PAGE_SIZE)
    : EVENT_PAGE_SIZE;
}

const TZ_SUFFIX = /(?:Z|[+-]\d{2}:?\d{2})$/i;

function eventTimestamp(event: CloseEventEntry): string {
  const candidate = event.date_updated || event.date_created;
  if (typeof candidate === "string" && candidate) {
    // Live Close `/event/` timestamps are naive UTC (e.g. "2019-01-15T12:48:23.395000")
    // with no timezone suffix. Append "Z" so non-UTC hosts never parse as local time.
    const trimmed = candidate.trim();
    const iso = TZ_SUFFIX.test(trimmed) ? trimmed : `${trimmed}Z`;
    const parsed = new Date(iso);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return new Date().toISOString();
}

function eventObjectId(event: CloseEventEntry): string | null {
  const data =
    event.data && typeof event.data === "object"
      ? (event.data as Row)
      : undefined;
  const prev =
    event.previous_data && typeof event.previous_data === "object"
      ? (event.previous_data as Row)
      : undefined;
  const raw = event.object_id ?? data?.id ?? prev?.id;
  if (typeof raw !== "string" || !raw.trim()) return null;
  return raw.trim();
}

function buildTombstone(
  entity: string,
  objectId: string,
  event: CloseEventEntry,
  includePreviousData = true,
): Row {
  const eventTs = eventTimestamp(event);
  const rawPrev =
    includePreviousData &&
    event.previous_data &&
    typeof event.previous_data === "object" &&
    !Array.isArray(event.previous_data)
      ? (event.previous_data as Row)
      : undefined;
  const base = rawPrev ? normalizeClosePayload(entity, rawPrev) : {};
  return {
    ...base,
    id: objectId,
    date_updated: eventTs,
    is_deleted: true,
    _mako_deleted_at: eventTs,
  };
}

/**
 * Keep only the newest event per `object_id` within a single `/event/` page.
 * Avoids redundant `GET /custom_object/{id}/` fetches when multiple updates
 * hit the same object in one page, and ensures a delete beats an earlier edit.
 */
function latestEventsByObjectId(
  events: CloseEventEntry[],
): Array<{ objectId: string; event: CloseEventEntry; ts: string }> {
  const byId = new Map<string, { event: CloseEventEntry; ts: string }>();
  for (const event of events) {
    const objectId = eventObjectId(event);
    if (!objectId) continue;
    const ts = eventTimestamp(event);
    const existing = byId.get(objectId);
    if (!existing || ts > existing.ts) {
      byId.set(objectId, { event, ts });
    } else if (ts === existing.ts && event.action === "deleted") {
      byId.set(objectId, { event, ts });
    }
  }
  return Array.from(byId.entries()).map(([objectId, entry]) => ({
    objectId,
    event: entry.event,
    ts: entry.ts,
  }));
}

export interface ReadCustomObjectEventsOptions {
  api: CloseClient;
  fillApi: CloseClient;
  since?: Date;
  pageSize: number;
  pause: () => Promise<void>;
  startActionIndex?: number;
  startCursor?: string;
  log?: (message: string) => void;
}

/**
 * Poll `custom_objects` via `GET /event/?object_type=custom_object&action=<a`>
 * (walking `created`, `updated`, `deleted` — Close requires both `object_type`
 * and `action`) + `GET /custom_object/{id}/`. Yields one batch per event page
 * so each chunk is bounded and resumable across retries via
 * `{ actionIndex, eventCursor }`.
 */
export async function* readCustomObjectEvents(
  options: ReadCustomObjectEventsOptions,
): AsyncGenerator<ReadBatch> {
  const limit = eventPageSize(options.pageSize);
  const rawStart = Number(options.startActionIndex);
  let actionIndex =
    Number.isInteger(rawStart) &&
    rawStart >= 0 &&
    rawStart < CUSTOM_OBJECT_EVENT_ACTIONS.length
      ? rawStart
      : 0;
  let cursor: string | undefined = options.startCursor;

  while (actionIndex < CUSTOM_OBJECT_EVENT_ACTIONS.length) {
    const action = CUSTOM_OBJECT_EVENT_ACTIONS[actionIndex];
    const params: Record<string, unknown> = {
      object_type: "custom_object",
      action,
      _limit: limit,
    };
    // Live-verified on Close CH: pass `date_updated__gte` on cursor pages too
    // so multi-page incremental polls stop cleanly at `since` instead of
    // walking the full 30-day event log.
    if (options.since) {
      params.date_updated__gte = options.since.toISOString();
    }
    if (cursor) {
      params._cursor = cursor;
    }

    const response = await options.api.get<CloseEventPageResponse>(
      "/event/",
      params,
    );
    const events = Array.isArray(response?.data) ? response.data : [];
    const deduped = latestEventsByObjectId(events);
    const records: Row[] = [];

    for (const { objectId, event } of deduped) {
      if (!CLOSE_ID.test(objectId)) {
        options.log?.(
          `Skipping custom_object event with unexpected object_id: ${objectId}`,
        );
        continue;
      }
      if (action === "deleted" || event.action === "deleted") {
        records.push(buildTombstone("custom_objects", objectId, event));
        continue;
      }
      try {
        const body = await options.fillApi.get<Row>(
          `/custom_object/${objectId}/`,
        );
        const normalized = normalizeClosePayload("custom_objects", {
          ...(body && typeof body === "object" ? body : {}),
          id: objectId,
        });
        normalized._mako_deleted_at = null;
        records.push(normalized);
      } catch (error) {
        if (error instanceof CloseHttpError && error.status === 404) {
          // On a 404 during a created/updated fetch, `event.previous_data`
          // holds pre-edit values, so emit a minimal tombstone without it.
          records.push(
            buildTombstone("custom_objects", objectId, event, false),
          );
          continue;
        }
        throw error;
      }
    }

    const rawNext =
      typeof response?.cursor_next === "string" && response.cursor_next
        ? response.cursor_next
        : undefined;
    const moreInAction = Boolean(rawNext && rawNext !== cursor);
    if (moreInAction) {
      yield {
        records,
        state: { actionIndex, eventCursor: rawNext },
        hasMore: true,
      };
      cursor = rawNext;
      await options.pause();
      continue;
    }

    const nextActionIndex = actionIndex + 1;
    const hasMore = nextActionIndex < CUSTOM_OBJECT_EVENT_ACTIONS.length;
    yield {
      records,
      state: hasMore ? { actionIndex: nextActionIndex } : {},
      hasMore,
    };
    if (!hasMore) return;
    actionIndex = nextActionIndex;
    cursor = undefined;
    await options.pause();
  }
}

export interface ReadDeleteEventsOptions {
  api: CloseClient;
  entity: string;
  objectType: string;
  since?: Date;
  pageSize: number;
  pause: () => Promise<void>;
  startCursor?: string;
}

/**
 * Poll `GET /event/?object_type=<objectType>&action=deleted` (with
 * `date_updated__gte=<since>` on page 1 when `since` is set) to emit
 * soft-delete tombstones for Search entities on both incremental polls and
 * full backfills (covering Close's 30-day event retention).
 */
export async function* readDeleteEvents(
  options: ReadDeleteEventsOptions,
): AsyncGenerator<ReadBatch> {
  let cursor: string | undefined = options.startCursor;
  const limit = eventPageSize(options.pageSize);

  while (true) {
    const params: Record<string, unknown> = {
      object_type: options.objectType,
      action: "deleted",
      _limit: limit,
    };
    // Live-verified on Close CH: pass `date_updated__gte` on cursor pages too
    // so multi-page incremental polls stop cleanly at `since` instead of
    // walking the full 30-day event log.
    if (options.since) {
      params.date_updated__gte = options.since.toISOString();
    }
    if (cursor) {
      params._cursor = cursor;
    }

    const response = await options.api.get<CloseEventPageResponse>(
      "/event/",
      params,
    );
    const events = Array.isArray(response?.data) ? response.data : [];
    const deduped = latestEventsByObjectId(events);
    const records: Row[] = deduped.map(({ objectId, event }) =>
      buildTombstone(options.entity, objectId, event),
    );

    const rawNext =
      typeof response?.cursor_next === "string" && response.cursor_next
        ? response.cursor_next
        : undefined;
    const hasMore = Boolean(rawNext && rawNext !== cursor);
    yield {
      records,
      state: hasMore ? { phase: "deletes", eventCursor: rawNext } : {},
      hasMore,
    };
    if (!hasMore) return;
    cursor = rawNext;
    await options.pause();
  }
}
