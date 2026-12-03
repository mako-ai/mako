/**
 * Zero-dependency OTLP/HTTP JSON SpanProcessor for Grafana Tempo (or any OTLP receiver).
 *
 * Activated when `OTEL_EXPORTER_OTLP_ENDPOINT` is set (e.g.
 * `http://tempo.monitoring.svc.cluster.local:4318`). Batches finished OTel spans
 * and exports them asynchronously to `${endpoint}/v1/traces` without blocking
 * request paths or adding extra `@opentelemetry/exporter-*` package dependencies.
 */

import type { Context } from "@opentelemetry/api";
import type { ReadableSpan, Span, SpanProcessor } from "@opentelemetry/sdk-trace";

const MAX_BATCH_SIZE = 32;
const FLUSH_INTERVAL_MS = 2000;

interface OtlpKeyValue {
  key: string;
  value:
    | { stringValue: string }
    | { intValue: string }
    | { doubleValue: number }
    | { boolValue: boolean };
}

function toOtlpAttr(key: string, val: unknown): OtlpKeyValue | null {
  if (val === undefined || val === null) return null;
  if (typeof val === "string") {
    return { key, value: { stringValue: val.slice(0, 2000) } };
  }
  if (typeof val === "boolean") {
    return { key, value: { boolValue: val } };
  }
  if (typeof val === "number") {
    if (!Number.isFinite(val)) return null;
    return Number.isInteger(val)
      ? { key, value: { intValue: String(val) } }
      : { key, value: { doubleValue: val } };
  }
  try {
    return { key, value: { stringValue: JSON.stringify(val).slice(0, 2000) } };
  } catch {
    return { key, value: { stringValue: String(val).slice(0, 2000) } };
  }
}

function hrTimeToUnixNano(hr: [number, number]): string {
  return String(BigInt(hr[0]) * 1_000_000_000n + BigInt(hr[1]));
}

export class OtlpHttpJsonSpanProcessor implements SpanProcessor {
  private readonly tracesUrl: string;
  private readonly serviceName: string;
  private readonly environment: string;
  private queue: ReadableSpan[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private flushing: Promise<void> | null = null;

  constructor(options: {
    endpoint: string;
    serviceName?: string;
    environment?: string;
  }) {
    const base = options.endpoint.replace(/\/+$/, "");
    this.tracesUrl = base.endsWith("/v1/traces") ? base : `${base}/v1/traces`;
    this.serviceName = options.serviceName || "mako-api";
    this.environment = options.environment || process.env.NODE_ENV || "development";

    this.timer = setInterval(() => {
      void this.forceFlush();
    }, FLUSH_INTERVAL_MS);
    if (typeof this.timer.unref === "function") {
      this.timer.unref();
    }
  }

  onStart(_span: Span, _parentContext: Context): void {
    // no-op
  }

  onEnd(span: ReadableSpan): void {
    this.queue.push(span);
    if (this.queue.length >= MAX_BATCH_SIZE) {
      void this.forceFlush();
    }
  }

  async forceFlush(): Promise<void> {
    if (this.queue.length === 0) return;
    if (this.flushing) {
      await this.flushing;
      return;
    }
    const batch = this.queue.splice(0, this.queue.length);
    this.flushing = this.sendBatch(batch).finally(() => {
      this.flushing = null;
    });
    await this.flushing;
  }

  async shutdown(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.forceFlush();
  }

  private async sendBatch(spans: ReadableSpan[]): Promise<void> {
    const otlpSpans = spans.map(span => {
      const ctx = span.spanContext();
      const attrs: OtlpKeyValue[] = [];
      for (const [k, v] of Object.entries(span.attributes || {})) {
        const kv = toOtlpAttr(k, v);
        if (kv) attrs.push(kv);
      }
      const parentSpanId =
        (span as ReadableSpan & { parentSpanContext?: { spanId?: string }; parentSpanId?: string })
          .parentSpanContext?.spanId ||
        (span as ReadableSpan & { parentSpanId?: string }).parentSpanId;

      return {
        traceId: ctx.traceId,
        spanId: ctx.spanId,
        ...(parentSpanId ? { parentSpanId } : {}),
        name: span.name,
        kind: (span.kind ?? 0) + 1,
        startTimeUnixNano: hrTimeToUnixNano(span.startTime),
        endTimeUnixNano: hrTimeToUnixNano(span.endTime),
        attributes: attrs,
        status: {
          code: span.status?.code ?? 0,
          ...(span.status?.message ? { message: span.status.message } : {}),
        },
      };
    });

    const payload = {
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: "service.name", value: { stringValue: this.serviceName } },
              {
                key: "deployment.environment",
                value: { stringValue: this.environment },
              },
            ],
          },
          scopeSpans: [
            {
              scope: { name: "mako-api" },
              spans: otlpSpans,
            },
          ],
        },
      ],
    };

    try {
      await fetch(this.tracesUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      // Best-effort telemetry export — never impact request serving
    }
  }
}
