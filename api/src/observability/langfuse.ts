/**
 * Langfuse tracing bootstrap.
 *
 * Wires the Vercel AI SDK's built-in OpenTelemetry spans into Langfuse via the
 * `LangfuseSpanProcessor`. The AI SDK emits GenAI spans for every call once its
 * OpenTelemetry integration is registered (see below); the processor's default smart
 * filter only exports Langfuse/GenAI/LLM spans, so unrelated HTTP/DB spans never
 * reach Langfuse (and never count toward billable units).
 *
 * IMPORTANT: `initLangfuseTracing()` must be called AFTER environment variables
 * are loaded (see `api/src/index.ts`). Initializing before `dotenv.config()`
 * would make the processor read missing credentials. When the Langfuse keys are
 * absent the bootstrap is a no-op, so local/dev environments without keys run
 * unaffected.
 */

import { context, propagation, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  CompositePropagator,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from "@opentelemetry/core";
import { TracerProvider, type SpanProcessor } from "@opentelemetry/sdk-trace";
import { LangfuseSpanProcessor } from "@langfuse/otel";
import { LegacyOpenTelemetry } from "@ai-sdk/otel";
import { registerTelemetry } from "ai";
import { loggers } from "../logging";
import { OtlpHttpJsonSpanProcessor } from "./tempo-exporter";

const logger = loggers.app();

let provider: TracerProvider | null = null;
let spanProcessor: LangfuseSpanProcessor | null = null;
let otlpProcessor: OtlpHttpJsonSpanProcessor | null = null;

/**
 * Redact obvious secrets before any input/output/metadata leaves the process.
 *
 * The processor passes the stringified JSON of each attribute value; we run a
 * few defensive regexes so connection strings, bearer tokens, provider API
 * keys, or card numbers can never be persisted in a trace even if they slip
 * into a prompt or tool result. This is a safety net — prompts in this app do
 * not intentionally include secrets.
 */
function maskSensitiveData({ data }: { data: unknown }): unknown {
  if (typeof data !== "string") return data;

  return (
    data
      // URI-style connection strings with embedded credentials
      // (mongodb+srv://user:pass@host, postgres://…, redis://…, etc.)
      .replace(
        /\b[a-z][a-z0-9+.-]*:\/\/[^\s"':@/]+:[^\s"'@/]+@[^\s"']+/gi,
        "***REDACTED_CONNECTION_STRING***",
      )
      // Authorization: Bearer <token>
      .replace(/Bearer\s+[A-Za-z0-9._-]{8,}/g, "Bearer ***REDACTED***")
      // Common provider key shapes (OpenAI sk-/pk-, Vercel vck_, SendGrid SG.)
      .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9._-]{12,}/g, "***REDACTED_API_KEY***")
      .replace(/\bvck_[A-Za-z0-9]{12,}/g, "***REDACTED_API_KEY***")
      .replace(/\bSG\.[A-Za-z0-9._-]{12,}/g, "***REDACTED_API_KEY***")
      // Credit card numbers (PCI safety net)
      .replace(
        /\b\d{4}[- ]?\d{4}[- ]?\d{4}[- ]?\d{4}\b/g,
        "***REDACTED_CARD***",
      )
  );
}

/**
 * Initialize Langfuse tracing. Idempotent and safe to call when keys are
 * missing. Returns `true` when tracing was enabled.
 */
export function initLangfuseTracing(): boolean {
  if (provider) return true;

  const publicKey = process.env.LANGFUSE_PUBLIC_KEY;
  const secretKey = process.env.LANGFUSE_SECRET_KEY;
  const baseUrl = process.env.LANGFUSE_BASE_URL;
  const otlpEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();

  if ((!publicKey || !secretKey) && !otlpEndpoint) {
    logger.warn(
      "Tracing disabled: neither LANGFUSE_PUBLIC_KEY/LANGFUSE_SECRET_KEY nor OTEL_EXPORTER_OTLP_ENDPOINT is set",
    );
    return false;
  }

  // Prefer an explicit tracing environment so preview and production
  // deployments (both run with NODE_ENV=production on Cloud Run) stay separate
  // in Langfuse's Environments view. Falls back to NODE_ENV locally.
  const environment =
    process.env.LANGFUSE_TRACING_ENVIRONMENT ||
    process.env.NODE_ENV ||
    "development";

  const processors: SpanProcessor[] = [];
  if (publicKey && secretKey) {
    spanProcessor = new LangfuseSpanProcessor({
      publicKey,
      secretKey,
      baseUrl,
      environment,
      release: process.env.LANGFUSE_RELEASE,
      mask: maskSensitiveData,
      // Long-running Node process: batch spans for throughput. Short-lived
      // (serverless) deployments should use "immediate" instead.
      exportMode: "batched",
    });
    processors.push(spanProcessor);
  }

  if (otlpEndpoint) {
    otlpProcessor = new OtlpHttpJsonSpanProcessor({
      endpoint: otlpEndpoint,
      serviceName: process.env.SERVICE_NAME || "mako-api",
      environment,
    });
    processors.push(otlpProcessor);
  }

  provider = new TracerProvider({
    spanProcessors: processors,
  });
  // What the deprecated NodeTracerProvider.register() did: global provider,
  // an AsyncLocalStorage context manager (so child spans find their parent
  // across awaits) and the W3C trace-context + baggage propagators.
  trace.setGlobalTracerProvider(provider);
  context.setGlobalContextManager(
    new AsyncLocalStorageContextManager().enable(),
  );
  propagation.setGlobalPropagator(
    new CompositePropagator({
      propagators: [
        new W3CTraceContextPropagator(),
        new W3CBaggagePropagator(),
      ],
    }),
  );
  // AI SDK 7 no longer emits spans on its own: the OpenTelemetry integration
  // is a separate package and must be registered. The legacy integration
  // keeps the v6 span shape (`ai.streamText`, `ai.toolCall`, ...) that our
  // Langfuse views are built on. Registered only when Langfuse is enabled, so
  // a keyless deployment traces nothing — as before.
  registerTelemetry(
    new LegacyOpenTelemetry({ tracer: provider.getTracer("ai") }),
  );

  logger.info("OpenTelemetry tracing initialized", {
    langfuse: spanProcessor ? baseUrl || "https://cloud.langfuse.com" : "disabled",
    otlpEndpoint: otlpEndpoint || "disabled",
    environment,
  });

  return true;
}

/** Whether Langfuse tracing is active. */
export function isLangfuseEnabled(): boolean {
  return spanProcessor !== null;
}

/**
 * Flush any buffered spans. Cheap no-op when tracing is disabled. Useful before
 * the process exits or when you need traces to appear promptly.
 */
export async function flushLangfuse(): Promise<void> {
  const flushes: Promise<unknown>[] = [];
  if (spanProcessor) flushes.push(spanProcessor.forceFlush());
  if (otlpProcessor) flushes.push(otlpProcessor.forceFlush());
  if (flushes.length === 0) return;
  try {
    await Promise.all(flushes);
  } catch (error) {
    logger.warn("Tracing flush failed", { error });
  }
}

/** Flush and tear down the tracer provider during graceful shutdown. */
export async function shutdownLangfuse(): Promise<void> {
  if (!provider) return;
  try {
    await provider.shutdown();
  } catch (error) {
    logger.warn("Langfuse shutdown failed", { error });
  }
}
