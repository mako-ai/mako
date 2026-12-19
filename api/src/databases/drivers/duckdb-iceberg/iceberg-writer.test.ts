import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DuckDBInstance } from "@duckdb/node-api";
import {
  parseIcebergManifest,
  parseIcebergManifestList,
  writeIcebergManifestFile,
  writeIcebergManifestListFile,
} from "./avro-writer";
import { parseDuckDBIcebergConfig } from "./config";
import {
  columnsToIcebergSchema,
  getCurrentIcebergSchema,
  type IcebergSchema,
  type IcebergSnapshot,
  type IcebergTableMetadata,
} from "./iceberg-types";
import { DirectIcebergWriter } from "./iceberg-writer";
import {
  buildS3RequestUrl,
  parseObjectUri,
  resolveS3Config,
  signS3Request,
  type ObjectStorageClient,
} from "./object-storage";
import { writeRowsToIcebergParquet } from "./parquet-writer";
import { PolarisRestClient } from "./polaris-client";

// ---------------------------------------------------------------------------
// In-memory mock Polaris REST catalog + object store for full EL round-trips
// ---------------------------------------------------------------------------

function createMockPolarisEnv(options?: { failFirstCommitWith409?: boolean }) {
  const objects = new Map<string, Uint8Array>();
  const namespaces = new Set<string>();
  const tables = new Map<string, IcebergTableMetadata>();
  const recordedRequests: Array<{
    method: string;
    url: string;
    headers: Record<string, string>;
  }> = [];
  let commitConflictsLeft = options?.failFirstCommitWith409 ? 1 : 0;

  const storage: ObjectStorageClient = {
    async putObject(uri, body) {
      objects.set(uri, new Uint8Array(body));
    },
    async getObject(uri) {
      const data = objects.get(uri);
      if (!data) throw new Error(`Mock storage 404: ${uri}`);
      return new Uint8Array(data);
    },
    async deleteObject(uri) {
      objects.delete(uri);
    },
    async headObject(uri) {
      const data = objects.get(uri);
      return data ? { exists: true, size: data.byteLength } : { exists: false };
    },
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = (init?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    if (init?.headers && typeof init.headers === "object") {
      for (const [k, v] of Object.entries(
        init.headers as Record<string, string>,
      )) {
        headers[k.toLowerCase()] = String(v);
      }
    }
    recordedRequests.push({ method, url, headers });

    const parsed = new URL(url);
    const p = parsed.pathname;

    // OAuth2 token endpoint
    if (method === "POST" && p.endsWith("/v1/oauth/tokens")) {
      return new Response(
        JSON.stringify({ access_token: "mock-polaris-jwt", expires_in: 3600 }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    // Config endpoint
    if (method === "GET" && p.endsWith("/v1/config")) {
      return new Response(
        JSON.stringify({
          defaults: { prefix: "data-bm" },
          overrides: {
            "s3.endpoint": "https://fsn1.your-objectstorage.com",
            "s3.path-style-access": "true",
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    // Create namespace
    if (method === "POST" && /\/v1\/data-bm\/namespaces$/.test(p)) {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        namespace: string[];
      };
      const key = body.namespace.join(".");
      if (namespaces.has(key)) {
        return new Response("already exists", { status: 409 });
      }
      namespaces.add(key);
      return new Response(JSON.stringify({ namespace: body.namespace }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    // Check namespace
    const nsHeadMatch = /\/v1\/data-bm\/namespaces\/([^/]+)$/.exec(p);
    if (nsHeadMatch && (method === "HEAD" || method === "GET")) {
      const ns = decodeURIComponent(nsHeadMatch[1]).split("\u001f").join(".");
      return new Response(null, { status: namespaces.has(ns) ? 204 : 404 });
    }

    // Create table
    const createTblMatch = /\/v1\/data-bm\/namespaces\/([^/]+)\/tables$/.exec(
      p,
    );
    if (createTblMatch && method === "POST") {
      const ns = decodeURIComponent(createTblMatch[1])
        .split("\u001f")
        .join(".");
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        name: string;
        schema: IcebergSchema;
        properties?: Record<string, string>;
      };
      const key = `${ns}.${body.name}`;
      if (tables.has(key)) {
        return new Response("table exists", { status: 409 });
      }
      const maxId = Math.max(0, ...body.schema.fields.map(f => f.id));
      const meta: IcebergTableMetadata = {
        "format-version": 2,
        "table-uuid": randomUUID(),
        location: `s3://lakehouse-bm/${ns}/${body.name}`,
        "last-sequence-number": 0,
        "last-updated-ms": Date.now(),
        "last-column-id": maxId,
        "current-schema-id": body.schema["schema-id"],
        schemas: [body.schema],
        "default-spec-id": 0,
        "partition-specs": [{ "spec-id": 0, fields: [] }],
        properties: body.properties ?? {},
        snapshots: [],
      };
      tables.set(key, meta);
      return new Response(
        JSON.stringify({
          "metadata-location": `${meta.location}/metadata/00000.metadata.json`,
          metadata: meta,
          config: {},
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    // Load / Commit / Drop table
    const tblMatch =
      /\/v1\/data-bm\/namespaces\/([^/]+)\/tables\/([^/]+)$/.exec(p);
    if (tblMatch) {
      const ns = decodeURIComponent(tblMatch[1]).split("\u001f").join(".");
      const tbl = decodeURIComponent(tblMatch[2]);
      const key = `${ns}.${tbl}`;

      if (method === "GET") {
        const meta = tables.get(key);
        if (!meta) return new Response("not found", { status: 404 });
        return new Response(
          JSON.stringify({
            "metadata-location": `${meta.location}/metadata/latest.metadata.json`,
            metadata: meta,
            config: {},
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (method === "DELETE") {
        if (!tables.has(key)) return new Response("not found", { status: 404 });
        tables.delete(key);
        return new Response(null, { status: 204 });
      }

      if (method === "POST") {
        if (commitConflictsLeft > 0) {
          commitConflictsLeft--;
          return new Response("concurrent commit conflict", { status: 409 });
        }
        const meta = tables.get(key);
        if (!meta) return new Response("not found", { status: 404 });
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          updates: Array<Record<string, unknown>>;
        };
        const updated: IcebergTableMetadata = structuredClone(meta);
        for (const u of body.updates) {
          if (u.action === "add-schema") {
            const s = u.schema as IcebergSchema;
            updated.schemas.push(s);
            if (typeof u["last-column-id"] === "number") {
              updated["last-column-id"] = u["last-column-id"];
            }
          } else if (u.action === "set-current-schema") {
            updated["current-schema-id"] = Number(u["schema-id"]);
          } else if (u.action === "add-snapshot") {
            const snap = u.snapshot as unknown as IcebergSnapshot;
            updated.snapshots = [...(updated.snapshots ?? []), snap];
            updated["last-sequence-number"] = snap["sequence-number"];
          } else if (u.action === "set-snapshot-ref") {
            if (u["ref-name"] === "main") {
              updated["current-snapshot-id"] = Number(u["snapshot-id"]);
            }
          }
        }
        tables.set(key, updated);
        return new Response(
          JSON.stringify({
            "metadata-location": `${updated.location}/metadata/v${updated["last-sequence-number"]}.metadata.json`,
            metadata: updated,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
    }

    return new Response(`Unhandled mock route: ${method} ${url}`, {
      status: 500,
    });
  };

  const config = parseDuckDBIcebergConfig({
    catalogUrl: "https://polaris-market.ops.realadvisor.io/api/catalog",
    warehouse: "data-bm",
    authMethod: "oauth2",
    clientId: "test-client",
    clientSecret: "super-secret-value",
    oauth2Scope: "PRINCIPAL_ROLE:ALL",
    httpHeaders: [
      { name: "CF-Access-Client-Id", value: "cf-id-123", secret: false },
      { name: "CF-Access-Client-Secret", value: "cf-sec-456", secret: true },
    ],
    s3Endpoint: "https://fsn1.your-objectstorage.com",
    s3Region: "fsn1",
    s3AccessKeyId: "hetzner-ak",
    s3SecretAccessKey: "hetzner-sk",
    s3ForcePathStyle: true,
  });

  const polaris = new PolarisRestClient(config, { fetchImpl });
  const writer = new DirectIcebergWriter(config, {
    polarisClient: polaris,
    storageFactory: () => storage,
  });

  /** Read all active rows of a mocked Iceberg table via DuckDB `read_parquet`. */
  async function readTableRows(
    ns: string,
    tbl: string,
  ): Promise<Record<string, unknown>[]> {
    const meta = tables.get(`${ns}.${tbl}`);
    if (!meta || !meta["current-snapshot-id"]) return [];
    const snap = meta.snapshots?.find(
      s => s["snapshot-id"] === meta["current-snapshot-id"],
    );
    if (!snap) return [];

    const mlBytes = await storage.getObject(snap["manifest-list"]);
    const ml = parseIcebergManifestList(mlBytes);
    const dataPaths: string[] = [];
    for (const m of ml) {
      const mBytes = await storage.getObject(m.manifestPath);
      for (const e of parseIcebergManifest(mBytes)) {
        if (e.status !== 2) dataPaths.push(e.dataFile.filePath);
      }
    }
    if (dataPaths.length === 0) return [];

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "iceberg-read-"));
    try {
      const localFiles: string[] = [];
      for (let i = 0; i < dataPaths.length; i++) {
        const fp = path.join(tmpDir, `f-${i}.parquet`);
        await fs.writeFile(fp, await storage.getObject(dataPaths[i]));
        localFiles.push(fp);
      }
      const inst = await DuckDBInstance.create(":memory:");
      try {
        const conn = await inst.connect();
        try {
          const listLit = localFiles.map(f => `'${f}'`).join(", ");
          const res = await conn.runAndReadAll(
            `SELECT * FROM read_parquet([${listLit}], union_by_name=true)`,
          );
          return res.getRowObjects() as Record<string, unknown>[];
        } finally {
          conn.closeSync();
        }
      } finally {
        inst.closeSync();
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  }

  return {
    config,
    polaris,
    writer,
    storage,
    objects,
    tables,
    recordedRequests,
    readTableRows,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("object-storage: Hetzner fsn1 S3 SigV4 & GCS URIs", () => {
  it("parses s3://, s3a://, and gs:// URIs", () => {
    expect(parseObjectUri("s3://lake-bm/raw/t/data/a.parquet")).toEqual({
      scheme: "s3",
      bucket: "lake-bm",
      key: "raw/t/data/a.parquet",
    });
    expect(parseObjectUri("s3a://lake-bm/a/b")).toEqual({
      scheme: "s3",
      bucket: "lake-bm",
      key: "a/b",
    });
    expect(parseObjectUri("gs://ra-lakehouse/ns/tbl/data/f.parquet")).toEqual({
      scheme: "gcs",
      bucket: "ra-lakehouse",
      key: "ns/tbl/data/f.parquet",
    });
  });

  it("builds path-style Hetzner fsn1 S3 URLs and valid AWS4-HMAC-SHA256 headers", () => {
    const conn = parseDuckDBIcebergConfig({
      catalogUrl: "https://polaris-market.ops.realadvisor.io/api/catalog",
      warehouse: "data-bm",
      authMethod: "none",
      s3Endpoint: "https://fsn1.your-objectstorage.com",
      s3Region: "fsn1",
      s3AccessKeyId: "AKIA_TEST",
      s3SecretAccessKey: "SECRET_TEST",
      s3ForcePathStyle: true,
    });
    const s3 = resolveS3Config(conn);
    const { url, host, canonicalUri } = buildS3RequestUrl(
      s3,
      "lakehouse-bm",
      "raw_stripe/charges/data/part-0.parquet",
    );
    expect(url).toBe(
      "https://fsn1.your-objectstorage.com/lakehouse-bm/raw_stripe/charges/data/part-0.parquet",
    );
    expect(host).toBe("fsn1.your-objectstorage.com");
    expect(canonicalUri).toBe(
      "/lakehouse-bm/raw_stripe/charges/data/part-0.parquet",
    );

    const signed = signS3Request({
      method: "PUT",
      s3,
      bucket: "lakehouse-bm",
      key: "raw_stripe/charges/data/part-0.parquet",
      payload: new Uint8Array([1, 2, 3]),
      contentType: "application/octet-stream",
      now: new Date("2026-12-19T10:00:00.000Z"),
    });
    expect(signed.headers.Authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIA_TEST\/20261219\/fsn1\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
    );
    expect(signed.headers["x-amz-date"]).toBe("20261219T100000Z");
  });
});

describe("avro-writer: Iceberg v2 manifest & manifest-list round-trip", () => {
  it("encodes and decodes manifest entries and manifest-list files cleanly", () => {
    const schema = columnsToIcebergSchema([
      { name: "id", type: "VARCHAR" },
      { name: "amount", type: "BIGINT" },
    ]);
    const manifestBytes = writeIcebergManifestFile({
      schema,
      entries: [
        {
          status: 1,
          snapshotId: 123456789,
          sequenceNumber: 1,
          fileSequenceNumber: 1,
          dataFile: {
            filePath: "s3://bucket/t/data/file1.parquet",
            fileSizeInBytes: 4096,
            recordCount: 100,
            columnSizes: new Map([
              [1, 1000],
              [2, 2000],
            ]),
            valueCounts: new Map([
              [1, 100],
              [2, 100],
            ]),
            nullValueCounts: new Map([
              [1, 0],
              [2, 5],
            ]),
            lowerBounds: new Map([[1, Buffer.from("a")]]),
            upperBounds: new Map([[1, Buffer.from("z")]]),
          },
        },
      ],
    });

    const parsedEntries = parseIcebergManifest(manifestBytes);
    expect(parsedEntries).toHaveLength(1);
    expect(parsedEntries[0].status).toBe(1);
    expect(parsedEntries[0].dataFile.filePath).toBe(
      "s3://bucket/t/data/file1.parquet",
    );
    expect(parsedEntries[0].dataFile.recordCount).toBe(100);
    expect(parsedEntries[0].dataFile.columnSizes.get(2)).toBe(2000);
    expect(parsedEntries[0].dataFile.nullValueCounts.get(2)).toBe(5);

    const mlBytes = writeIcebergManifestListFile({
      snapshotId: 123456789,
      sequenceNumber: 1,
      manifests: [
        {
          manifestPath: "s3://bucket/t/metadata/m0.avro",
          manifestLength: manifestBytes.byteLength,
          partitionSpecId: 0,
          content: 0,
          sequenceNumber: 1,
          minSequenceNumber: 1,
          addedSnapshotId: 123456789,
          addedFilesCount: 1,
          existingFilesCount: 0,
          deletedFilesCount: 0,
          addedRowsCount: 100,
          existingRowsCount: 0,
          deletedRowsCount: 0,
        },
      ],
    });
    const parsedMl = parseIcebergManifestList(mlBytes);
    expect(parsedMl).toHaveLength(1);
    expect(parsedMl[0].manifestPath).toBe("s3://bucket/t/metadata/m0.avro");
    expect(parsedMl[0].addedRowsCount).toBe(100);
  });
});

describe("parquet-writer: ZSTD + exact Iceberg FIELD_IDS", () => {
  it("writes ZSTD Parquet with matching Iceberg field_ids and metrics", async () => {
    const schema = columnsToIcebergSchema([
      { name: "id", type: "VARCHAR" },
      { name: "amount", type: "BIGINT" },
      { name: "created_at", type: "TIMESTAMPTZ" },
      { name: "paid", type: "BOOLEAN" },
    ]);

    const written = await writeRowsToIcebergParquet({
      schema,
      rows: [
        {
          id: "ch_1",
          amount: 1500,
          created_at: "2026-12-01T10:00:00.000Z",
          paid: true,
        },
        {
          id: "ch_2",
          amount: 2500,
          created_at: "2026-12-02T10:00:00.000Z",
          paid: false,
        },
      ],
    });

    expect(written.metrics.recordCount).toBe(2);
    expect(written.metrics.lowerBounds.has(1)).toBe(true);
    expect(written.metrics.upperBounds.has(1)).toBe(true);

    // Inspect written Parquet bytes directly with DuckDB
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pq-verify-"));
    try {
      const fp = path.join(tmpDir, "out.parquet");
      await fs.writeFile(fp, written.bytes);
      const inst = await DuckDBInstance.create(":memory:");
      try {
        const conn = await inst.connect();
        try {
          const schemaRows = (
            await conn.runAndReadAll(
              `SELECT name, field_id FROM parquet_schema('${fp}') WHERE field_id IS NOT NULL`,
            )
          ).getRowObjects() as Array<{ name: string; field_id: bigint }>;
          expect(schemaRows).toEqual([
            { name: "id", field_id: 1n },
            { name: "amount", field_id: 2n },
            { name: "created_at", field_id: 3n },
            { name: "paid", field_id: 4n },
          ]);

          const metaRows = (
            await conn.runAndReadAll(
              `SELECT DISTINCT compression FROM parquet_metadata('${fp}')`,
            )
          ).getRowObjects() as Array<{ compression: string }>;
          expect(metaRows[0].compression).toBe("ZSTD");
        } finally {
          conn.closeSync();
        }
      } finally {
        inst.closeSync();
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("DirectIcebergWriter: Polaris REST end-to-end", () => {
  it("sends custom Cloudflare Access headers on OAuth2 and every Polaris call", async () => {
    const env = createMockPolarisEnv();
    const res = await env.writer.ensureSchema("raw_stripe");
    expect(res.success).toBe(true);
    expect(res.created).toBe(true);

    expect(env.recordedRequests.length).toBeGreaterThanOrEqual(3);
    for (const req of env.recordedRequests) {
      expect(req.headers["cf-access-client-id"]).toBe("cf-id-123");
      expect(req.headers["cf-access-client-secret"]).toBe("cf-sec-456");
    }
  });

  it("supports createTable, insertBatch, additive schema evolution, upsertBatch, and deleteBatch", async () => {
    const env = createMockPolarisEnv();
    await env.writer.ensureSchema("raw_stripe");
    const created = await env.writer.createTable("raw_stripe", "charges", [
      { name: "id", type: "VARCHAR" },
      { name: "amount", type: "BIGINT" },
    ]);
    expect(created.success).toBe(true);
    expect(await env.writer.tableExists("raw_stripe", "charges")).toBe(true);

    // Initial insert
    const ins = await env.writer.insertBatch("raw_stripe", "charges", [
      { id: "ch_1", amount: 100 },
      { id: "ch_2", amount: 200 },
    ]);
    expect(ins).toEqual({ success: true, rowsWritten: 2 });

    // Additive schema evolution + upsert (adds `currency` column, updates ch_2, inserts ch_3)
    const ups = await env.writer.upsertBatch(
      "raw_stripe",
      "charges",
      [
        { id: "ch_2", amount: 250, currency: "eur" },
        { id: "ch_3", amount: 300, currency: "chf" },
      ],
      ["id"],
    );
    expect(ups).toEqual({ success: true, rowsWritten: 2 });

    const metaAfterEvolve = env.tables.get("raw_stripe.charges");
    expect(metaAfterEvolve).toBeDefined();
    const currentSchema = getCurrentIcebergSchema(
      metaAfterEvolve as IcebergTableMetadata,
    );
    expect(currentSchema.fields.map(f => [f.id, f.name])).toEqual([
      [1, "id"],
      [2, "amount"],
      [3, "currency"],
    ]);

    const rowsAfterUpsert = await env.readTableRows("raw_stripe", "charges");
    rowsAfterUpsert.sort((a, b) => String(a.id).localeCompare(String(b.id)));
    expect(rowsAfterUpsert).toEqual([
      { id: "ch_1", amount: 100n, currency: null },
      { id: "ch_2", amount: 250n, currency: "eur" },
      { id: "ch_3", amount: 300n, currency: "chf" },
    ]);

    // Delete ch_1
    const del = await env.writer.deleteBatch("raw_stripe", "charges", {
      id: "ch_1",
    });
    expect(del).toEqual({ success: true, rowsWritten: 1 });

    const rowsAfterDelete = await env.readTableRows("raw_stripe", "charges");
    rowsAfterDelete.sort((a, b) => String(a.id).localeCompare(String(b.id)));
    expect(rowsAfterDelete.map(r => r.id)).toEqual(["ch_2", "ch_3"]);
  });

  it("supports atomic staging swap and retries Polaris 409 commit conflicts", async () => {
    const env = createMockPolarisEnv({ failFirstCommitWith409: true });
    await env.writer.ensureSchema("raw_crm");
    await env.writer.createTable("raw_crm", "leads", [
      { name: "id", type: "VARCHAR" },
      { name: "status", type: "VARCHAR" },
    ]);
    // First commit hits 409 and retries cleanly
    const ins1 = await env.writer.insertBatch("raw_crm", "leads", [
      { id: "l_old", status: "archived" },
    ]);
    expect(ins1.success).toBe(true);

    // Prepare staging, load new snapshot, swap atomically
    await env.writer.createStagingTable({
      primarySchema: "raw_crm",
      stagingSchema: "raw_crm",
      originalTableName: "leads",
      stagingTableName: "leads_staging",
    });
    await env.writer.insertBatch("raw_crm", "leads_staging", [
      { id: "l_new_1", status: "open" },
      { id: "l_new_2", status: "won" },
    ]);
    const swap = await env.writer.swapStagingTable({
      primarySchema: "raw_crm",
      stagingSchema: "raw_crm",
      originalTableName: "leads",
      stagingTableName: "leads_staging",
    });
    expect(swap.success).toBe(true);

    const liveRows = await env.readTableRows("raw_crm", "leads");
    liveRows.sort((a, b) => String(a.id).localeCompare(String(b.id)));
    expect(liveRows).toEqual([
      { id: "l_new_1", status: "open" },
      { id: "l_new_2", status: "won" },
    ]);
  });

  it("supports bulk Parquet staging (appendLocalParquetFile + mergeStagingIntoLive) and sparse-column preservation", async () => {
    const env = createMockPolarisEnv();
    await env.writer.ensureSchema("raw_stripe");
    await env.writer.createTable("raw_stripe", "customers", [
      { name: "id", type: "VARCHAR" },
      { name: "email", type: "VARCHAR" },
      { name: "source", type: "VARCHAR" },
      { name: "_mako_source_ts", type: "TIMESTAMPTZ" },
      { name: "_mako_absent_cols", type: "VARCHAR" },
    ]);

    await env.writer.insertBatch("raw_stripe", "customers", [
      {
        id: "cus_1",
        email: "a@example.com",
        source: "webhook_origin",
        _mako_source_ts: "2026-12-01T10:00:00.000Z",
        _mako_absent_cols: null,
      },
      {
        id: "cus_2",
        email: "b@example.com",
        source: "search",
        _mako_source_ts: "2026-12-01T10:00:00.000Z",
        _mako_absent_cols: null,
      },
    ]);

    // Build a local Parquet file (simulating sync-orchestrator buildParquetFromBatches)
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "stg-pq-"));
    try {
      const pqPath = path.join(tmpDir, "batch.parquet");
      const inst = await DuckDBInstance.create(":memory:");
      try {
        const conn = await inst.connect();
        try {
          await conn.run(
            `COPY (
              SELECT 'cus_1' AS id, 'a-new@example.com' AS email, NULL::VARCHAR AS source,
                     TIMESTAMPTZ '2026-12-02T10:00:00+00' AS _mako_source_ts, '["source"]' AS _mako_absent_cols
              UNION ALL
              SELECT 'cus_2' AS id, 'stale@example.com' AS email, 'old' AS source,
                     TIMESTAMPTZ '2026-11-01T10:00:00+00' AS _mako_source_ts, NULL AS _mako_absent_cols
              UNION ALL
              SELECT 'cus_3' AS id, 'c@example.com' AS email, 'api' AS source,
                     TIMESTAMPTZ '2026-12-02T10:00:00+00' AS _mako_source_ts, NULL AS _mako_absent_cols
            ) TO '${pqPath}' (FORMAT PARQUET, COMPRESSION SNAPPY)`,
          );
        } finally {
          conn.closeSync();
        }
      } finally {
        inst.closeSync();
      }

      const loaded = await env.writer.appendLocalParquetFile({
        schemaName: "raw_stripe",
        tableName: "customers_stg",
        parquetPath: pqPath,
        createIfMissing: true,
      });
      expect(loaded.loaded).toBe(3);

      const merged = await env.writer.mergeStagingIntoLive({
        primarySchema: "raw_stripe",
        stagingSchema: "raw_stripe",
        liveTableName: "customers",
        stagingTableName: "customers_stg",
        keyColumns: ["id"],
        writeMode: "append_dedup",
      });
      expect(merged.written).toBe(3);

      const rows = await env.readTableRows("raw_stripe", "customers");
      rows.sort((a, b) => String(a.id).localeCompare(String(b.id)));
      // cus_1 updated email, preserved `source` because _mako_absent_cols listed "source"
      expect(rows[0].email).toBe("a-new@example.com");
      expect(rows[0].source).toBe("webhook_origin");
      // cus_2 ignored stale incoming row because incoming _mako_source_ts < existing _mako_source_ts
      expect(rows[1].email).toBe("b@example.com");
      // cus_3 inserted
      expect(rows[2].email).toBe("c@example.com");
      expect(rows[2].source).toBe("api");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
