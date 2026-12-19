/**
 * DuckDB-backed ZSTD Parquet writer & Copy-on-Write (CoW) merge engine for
 * Apache Iceberg v2.
 *
 * Adopts Mako's app-binding pattern: accumulates incoming rows/files into a
 * temporary disk-backed DuckDB database (bounded memory even on 1 GiB Cloud
 * Run pods) and exports clean ZSTD-compressed Parquet files with exact Iceberg
 * `FIELD_IDS` and full column min/max/null metrics.
 */
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { randomUUID } from "node:crypto";
import { DuckDBInstance } from "@duckdb/node-api";
import { escapeDuckDBString, quoteDuckDBIdentifier } from "./config";
import {
  encodeIcebergSingleValue,
  icebergTypeToDuckDBSql,
  type IcebergDataFileMetrics,
  type IcebergSchema,
  type IcebergStructField,
} from "./iceberg-types";

const DEFAULT_DUCKDB_MEMORY_MB = 384;
const DEFAULT_ROW_GROUP_SIZE = 122_880;
const DEFAULT_ZSTD_LEVEL = 3;
const STAGE_FLUSH_ROWS = 2048;

export interface WrittenParquetFile {
  localPath: string;
  bytes: Uint8Array;
  metrics: Omit<IcebergDataFileMetrics, "filePath">;
}

function buildFieldIdsClause(fields: IcebergStructField[]): string {
  const entries = fields.map(f => `${quoteDuckDBIdentifier(f.name)}: ${f.id}`);
  return `{${entries.join(", ")}}`;
}

function normalizeCellForDuckDB(
  value: unknown,
  icebergType: IcebergStructField["type"],
): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    if (icebergType === "timestamptz" || icebergType === "timestamp") {
      const ms = value > 1e12 ? value : value * 1000;
      const d = new Date(ms);
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    }
    return String(value);
  }
  if (typeof value === "string") {
    // Strip NUL bytes which DuckDB appender/Parquet string casts can reject
    return value.includes("\0") ? value.replace(/\0/g, "") : value;
  }
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    return Buffer.from(value).toString("base64");
  }
  if (
    typeof value === "object" &&
    "_bsontype" in (value as Record<string, unknown>) &&
    typeof (value as { toString?: unknown }).toString === "function"
  ) {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function buildCastExpression(
  colRef: string,
  icebergType: IcebergStructField["type"],
): string {
  const duckType = icebergTypeToDuckDBSql(icebergType);
  if (duckType === "VARCHAR") return `CAST(${colRef} AS VARCHAR)`;
  if (duckType === "BLOB") return `TRY_CAST(${colRef} AS BLOB)`;
  return `TRY_CAST(${colRef} AS ${duckType})`;
}

async function createTempDuckDB(): Promise<{
  dbDir: string;
  instance: DuckDBInstance;
  cleanup: () => Promise<void>;
}> {
  const dbDir = await fs.mkdtemp(path.join(os.tmpdir(), "mako-iceberg-"));
  const dbFile = path.join(dbDir, "work.duckdb");
  const instance = await DuckDBInstance.create(dbFile, {
    memory_limit: `${DEFAULT_DUCKDB_MEMORY_MB}MB`,
    threads: "1",
  });
  return {
    dbDir,
    instance,
    cleanup: async () => {
      try {
        instance.closeSync();
      } catch {
        // ignore close errors
      }
      await fs
        .rm(dbDir, { recursive: true, force: true })
        .catch(() => undefined);
    },
  };
}

/**
 * Extract Iceberg-compatible column metrics (column sizes, value counts,
 * null counts, min/max binary bounds) from a Parquet file using DuckDB's
 * built-in `parquet_metadata` table function.
 */
async function extractParquetMetrics(
  conn: Awaited<ReturnType<DuckDBInstance["connect"]>>,
  parquetPath: string,
  schema: IcebergSchema,
  fileSizeInBytes: number,
): Promise<Omit<IcebergDataFileMetrics, "filePath">> {
  const fieldByName = new Map<string, IcebergStructField>();
  for (const f of schema.fields) {
    fieldByName.set(f.name, f);
    fieldByName.set(f.name.toLowerCase(), f);
  }

  const fileMetaReader = await conn.runAndReadAll(
    `SELECT num_rows FROM parquet_file_metadata(${escapeDuckDBString(parquetPath)})`,
  );
  const fileMetaRows = fileMetaReader.getRowObjects() as Array<{
    num_rows?: number | bigint;
  }>;
  const recordCount = Number(fileMetaRows[0]?.num_rows ?? 0);

  const metaReader = await conn.runAndReadAll(
    `SELECT path_in_schema, num_values, total_compressed_size, stats_null_count, stats_min_value, stats_max_value
     FROM parquet_metadata(${escapeDuckDBString(parquetPath)})`,
  );
  const metaRows = metaReader.getRowObjects() as Array<{
    path_in_schema?: string;
    num_values?: number | bigint;
    total_compressed_size?: number | bigint;
    stats_null_count?: number | bigint | null;
    stats_min_value?: string | null;
    stats_max_value?: string | null;
  }>;

  const columnSizes = new Map<number, number>();
  const valueCounts = new Map<number, number>();
  const nullValueCounts = new Map<number, number>();
  const rawMinByField = new Map<number, string>();
  const rawMaxByField = new Map<number, string>();

  for (const row of metaRows) {
    const colName = row.path_in_schema;
    if (!colName) continue;
    const field =
      fieldByName.get(colName) ?? fieldByName.get(colName.toLowerCase());
    if (!field) continue;

    columnSizes.set(
      field.id,
      (columnSizes.get(field.id) ?? 0) + Number(row.total_compressed_size ?? 0),
    );
    valueCounts.set(
      field.id,
      (valueCounts.get(field.id) ?? 0) + Number(row.num_values ?? 0),
    );
    if (row.stats_null_count !== null && row.stats_null_count !== undefined) {
      nullValueCounts.set(
        field.id,
        (nullValueCounts.get(field.id) ?? 0) + Number(row.stats_null_count),
      );
    }
    if (row.stats_min_value !== null && row.stats_min_value !== undefined) {
      const prev = rawMinByField.get(field.id);
      if (prev === undefined || row.stats_min_value < prev) {
        rawMinByField.set(field.id, row.stats_min_value);
      }
    }
    if (row.stats_max_value !== null && row.stats_max_value !== undefined) {
      const prev = rawMaxByField.get(field.id);
      if (prev === undefined || row.stats_max_value > prev) {
        rawMaxByField.set(field.id, row.stats_max_value);
      }
    }
  }

  const lowerBounds = new Map<number, Uint8Array>();
  const upperBounds = new Map<number, Uint8Array>();
  for (const f of schema.fields) {
    const minStr = rawMinByField.get(f.id);
    if (minStr !== undefined) {
      const encoded = encodeIcebergSingleValue(minStr, f.type);
      if (encoded) lowerBounds.set(f.id, encoded);
    }
    const maxStr = rawMaxByField.get(f.id);
    if (maxStr !== undefined) {
      const encoded = encodeIcebergSingleValue(maxStr, f.type);
      if (encoded) upperBounds.set(f.id, encoded);
    }
  }

  return {
    fileSizeInBytes,
    recordCount,
    columnSizes,
    valueCounts,
    nullValueCounts,
    lowerBounds,
    upperBounds,
  };
}

/**
 * Append JS row objects into a DuckDB table (`_stage` -> typed `targetTable`)
 * using `DuckDBAppender` for high throughput and bounded memory.
 */
async function loadRowsIntoDuckDBTable(
  conn: Awaited<ReturnType<DuckDBInstance["connect"]>>,
  tableName: string,
  rows: Record<string, unknown>[],
  schema: IcebergSchema,
): Promise<void> {
  const stageCols = schema.fields
    .map(f => `${quoteDuckDBIdentifier(f.name)} VARCHAR`)
    .join(", ");
  const typedCols = schema.fields
    .map(
      f => `${quoteDuckDBIdentifier(f.name)} ${icebergTypeToDuckDBSql(f.type)}`,
    )
    .join(", ");

  const stageTable = `_stage_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
  await conn.run(
    `CREATE TABLE ${quoteDuckDBIdentifier(stageTable)} (${stageCols})`,
  );
  await conn.run(
    `CREATE TABLE ${quoteDuckDBIdentifier(tableName)} (${typedCols})`,
  );

  if (rows.length === 0) {
    await conn.run(`DROP TABLE ${quoteDuckDBIdentifier(stageTable)}`);
    return;
  }

  const castSelect = schema.fields
    .map(f => {
      const q = quoteDuckDBIdentifier(f.name);
      return `${buildCastExpression(q, f.type)} AS ${q}`;
    })
    .join(", ");

  // Resolve case-insensitive row keys once per field
  const flushStage = async () => {
    await conn.run(
      `INSERT INTO ${quoteDuckDBIdentifier(tableName)} SELECT ${castSelect} FROM ${quoteDuckDBIdentifier(stageTable)}`,
    );
    await conn.run(`DELETE FROM ${quoteDuckDBIdentifier(stageTable)}`);
  };

  let appender = await conn.createAppender(stageTable);
  let stagedCount = 0;

  try {
    for (const row of rows) {
      for (const field of schema.fields) {
        let rawVal = row[field.name];
        if (rawVal === undefined) {
          // Case-insensitive fallback
          const lower = field.name.toLowerCase();
          for (const k of Object.keys(row)) {
            if (k.toLowerCase() === lower) {
              rawVal = row[k];
              break;
            }
          }
        }
        const cell = normalizeCellForDuckDB(rawVal, field.type);
        if (cell === null) {
          appender.appendNull();
        } else {
          appender.appendVarchar(cell);
        }
      }
      appender.endRow();
      stagedCount++;

      if (stagedCount >= STAGE_FLUSH_ROWS) {
        appender.closeSync();
        await flushStage();
        appender = await conn.createAppender(stageTable);
        stagedCount = 0;
      }
    }
  } finally {
    try {
      appender.closeSync();
    } catch {
      // already closed
    }
  }

  if (stagedCount > 0) {
    await flushStage();
  }
  await conn.run(`DROP TABLE ${quoteDuckDBIdentifier(stageTable)}`);
}

async function exportTableToIcebergParquet(
  conn: Awaited<ReturnType<DuckDBInstance["connect"]>>,
  selectSql: string,
  schema: IcebergSchema,
  outPath: string,
): Promise<WrittenParquetFile> {
  const fieldIds = buildFieldIdsClause(schema.fields);
  await conn.run(
    `COPY (${selectSql}) TO ${escapeDuckDBString(outPath)} (FORMAT PARQUET, COMPRESSION ZSTD, COMPRESSION_LEVEL ${DEFAULT_ZSTD_LEVEL}, ROW_GROUP_SIZE ${DEFAULT_ROW_GROUP_SIZE}, FIELD_IDS ${fieldIds})`,
  );
  const bytes = new Uint8Array(await fs.readFile(outPath));
  const metrics = await extractParquetMetrics(
    conn,
    outPath,
    schema,
    bytes.byteLength,
  );
  return { localPath: outPath, bytes, metrics };
}

/**
 * Write an in-memory batch of rows to a ZSTD Parquet file with exact Iceberg
 * `FIELD_IDS` and full column metrics.
 */
export async function writeRowsToIcebergParquet(params: {
  rows: Record<string, unknown>[];
  schema: IcebergSchema;
}): Promise<WrittenParquetFile> {
  const { dbDir, instance, cleanup } = await createTempDuckDB();
  try {
    const conn = await instance.connect();
    try {
      await loadRowsIntoDuckDBTable(conn, "_out", params.rows, params.schema);
      const outPath = path.join(dbDir, `${randomUUID()}.parquet`);
      return await exportTableToIcebergParquet(
        conn,
        `SELECT * FROM "_out"`,
        params.schema,
        outPath,
      );
    } finally {
      conn.closeSync();
    }
  } finally {
    await cleanup();
  }
}

/**
 * Re-encode an existing local Parquet file (e.g. produced by Mako's
 * `buildParquetFromBatches`) into an Iceberg-compliant ZSTD Parquet file with
 * exact `FIELD_IDS` and aligned schema columns.
 */
export async function alignParquetFileToIcebergSchema(params: {
  sourceParquetPath: string;
  schema: IcebergSchema;
}): Promise<WrittenParquetFile> {
  const { dbDir, instance, cleanup } = await createTempDuckDB();
  try {
    const conn = await instance.connect();
    try {
      const descReader = await conn.runAndReadAll(
        `SELECT name FROM parquet_schema(${escapeDuckDBString(params.sourceParquetPath)}) WHERE type IS NOT NULL`,
      );
      const existingCols = new Map<string, string>();
      for (const r of descReader.getRowObjects() as Array<{ name?: string }>) {
        if (r.name) {
          existingCols.set(r.name, r.name);
          existingCols.set(r.name.toLowerCase(), r.name);
        }
      }

      const projections = params.schema.fields.map(field => {
        const srcName =
          existingCols.get(field.name) ??
          existingCols.get(field.name.toLowerCase());
        const targetIdent = quoteDuckDBIdentifier(field.name);
        const duckType = icebergTypeToDuckDBSql(field.type);
        if (!srcName) {
          return `CAST(NULL AS ${duckType}) AS ${targetIdent}`;
        }
        return `${buildCastExpression(quoteDuckDBIdentifier(srcName), field.type)} AS ${targetIdent}`;
      });

      const outPath = path.join(dbDir, `${randomUUID()}.parquet`);
      const selectSql = `SELECT ${projections.join(", ")} FROM read_parquet(${escapeDuckDBString(params.sourceParquetPath)})`;
      return await exportTableToIcebergParquet(
        conn,
        selectSql,
        params.schema,
        outPath,
      );
    } finally {
      conn.closeSync();
    }
  } finally {
    await cleanup();
  }
}

/**
 * Inspect the column names and DuckDB SQL types of a local Parquet file.
 */
export async function inspectLocalParquetSchema(
  parquetPath: string,
): Promise<Array<{ name: string; type: string }>> {
  const instance = await DuckDBInstance.create(":memory:");
  try {
    const conn = await instance.connect();
    try {
      const reader = await conn.runAndReadAll(
        `DESCRIBE SELECT * FROM read_parquet(${escapeDuckDBString(parquetPath)})`,
      );
      return (
        reader.getRowObjects() as Array<{
          column_name?: string;
          column_type?: string;
        }>
      )
        .filter((r): r is { column_name: string; column_type: string } =>
          Boolean(r.column_name),
        )
        .map(r => ({ name: r.column_name, type: r.column_type || "VARCHAR" }));
    } finally {
      conn.closeSync();
    }
  } finally {
    instance.closeSync();
  }
}

/**
 * Copy-on-Write (CoW) merge in DuckDB: merges existing Parquet file bytes with
 * incoming rows (or incoming Parquet file bytes) by `keyColumns`, honoring
 * `conflictStrategy` ("update" | "ignore" | "replace"), `_mako_source_ts` /
 * `_mako_ingest_seq` ordering, and `_mako_absent_cols` sparse-row preservation.
 */
export async function mergeIntoIcebergParquet(params: {
  existingParquetFiles: Uint8Array[];
  incomingRows?: Record<string, unknown>[];
  incomingParquetFiles?: Uint8Array[];
  schema: IcebergSchema;
  keyColumns: string[];
  conflictStrategy?: "update" | "ignore" | "replace";
}): Promise<WrittenParquetFile> {
  const { dbDir, instance, cleanup } = await createTempDuckDB();
  try {
    const conn = await instance.connect();
    try {
      const strategy = params.conflictStrategy ?? "update";
      const allFields = params.schema.fields;
      const fieldNamesLower = new Set(allFields.map(f => f.name.toLowerCase()));
      const keySetLower = new Set(params.keyColumns.map(k => k.toLowerCase()));

      // Helper to read an array of Parquet buffers into a typed DuckDB table
      const loadParquetBuffers = async (
        tableName: string,
        buffers: Uint8Array[],
        prefix: string,
      ) => {
        const typedCols = allFields
          .map(
            f =>
              `${quoteDuckDBIdentifier(f.name)} ${icebergTypeToDuckDBSql(f.type)}`,
          )
          .join(", ");
        await conn.run(
          `CREATE TABLE ${quoteDuckDBIdentifier(tableName)} (${typedCols})`,
        );
        for (let idx = 0; idx < buffers.length; idx++) {
          const fp = path.join(dbDir, `${prefix}-${idx}.parquet`);
          await fs.writeFile(fp, buffers[idx]);
          const desc = await conn.runAndReadAll(
            `SELECT name FROM parquet_schema(${escapeDuckDBString(fp)}) WHERE type IS NOT NULL`,
          );
          const present = new Map<string, string>();
          for (const r of desc.getRowObjects() as Array<{ name?: string }>) {
            if (r.name) {
              present.set(r.name, r.name);
              present.set(r.name.toLowerCase(), r.name);
            }
          }
          const proj = allFields.map(f => {
            const src =
              present.get(f.name) ?? present.get(f.name.toLowerCase());
            const targetIdent = quoteDuckDBIdentifier(f.name);
            if (!src) {
              return `CAST(NULL AS ${icebergTypeToDuckDBSql(f.type)}) AS ${targetIdent}`;
            }
            return `${buildCastExpression(quoteDuckDBIdentifier(src), f.type)} AS ${targetIdent}`;
          });
          await conn.run(
            `INSERT INTO ${quoteDuckDBIdentifier(tableName)} SELECT ${proj.join(", ")} FROM read_parquet(${escapeDuckDBString(fp)})`,
          );
        }
      };

      await loadParquetBuffers(
        "_existing",
        params.existingParquetFiles,
        "existing",
      );

      if (
        params.incomingParquetFiles &&
        params.incomingParquetFiles.length > 0
      ) {
        await loadParquetBuffers(
          "_incoming_raw",
          params.incomingParquetFiles,
          "incoming",
        );
      } else {
        await loadRowsIntoDuckDBTable(
          conn,
          "_incoming_raw",
          params.incomingRows ?? [],
          params.schema,
        );
      }

      // Deduplicate incoming rows by keyColumns first (keeping latest by source_ts / ingest_seq / rowid)
      const partitionBy = params.keyColumns
        .map(k => quoteDuckDBIdentifier(k))
        .join(", ");

      const orderTerms: string[] = [];
      if (fieldNamesLower.has("_mako_source_ts")) {
        orderTerms.push(
          `${quoteDuckDBIdentifier("_mako_source_ts")} DESC NULLS LAST`,
        );
      }
      if (fieldNamesLower.has("_mako_ingest_seq")) {
        orderTerms.push(
          `${quoteDuckDBIdentifier("_mako_ingest_seq")} DESC NULLS LAST`,
        );
      }
      orderTerms.push("rowid DESC");
      const orderByClause = orderTerms.join(", ");

      await conn.run(
        `CREATE TABLE "_incoming" AS
         SELECT * EXCLUDE (_mako_rn) FROM (
           SELECT *, ROW_NUMBER() OVER (PARTITION BY ${partitionBy} ORDER BY ${orderByClause}) AS _mako_rn
           FROM "_incoming_raw"
         ) WHERE _mako_rn = 1`,
      );

      const joinCond = params.keyColumns
        .map(
          k =>
            `T.${quoteDuckDBIdentifier(k)} IS NOT DISTINCT FROM S.${quoteDuckDBIdentifier(k)}`,
        )
        .join(" AND ");

      const hasSourceTs = fieldNamesLower.has("_mako_source_ts");
      const hasIngestSeq = fieldNamesLower.has("_mako_ingest_seq");
      const hasAbsentCols = fieldNamesLower.has("_mako_absent_cols");

      // Guard: when both T and S match, does S win over T?
      const incomingWinsExpr =
        strategy === "ignore"
          ? "FALSE"
          : hasSourceTs
            ? `(S."_mako_source_ts" IS NULL OR T."_mako_source_ts" IS NULL OR S."_mako_source_ts" >= T."_mako_source_ts")`
            : hasIngestSeq
              ? `(S."_mako_ingest_seq" IS NULL OR T."_mako_ingest_seq" IS NULL OR S."_mako_ingest_seq" >= T."_mako_ingest_seq")`
              : "TRUE";

      const keyMatchCheck = `(${params.keyColumns
        .map(k => `T.${quoteDuckDBIdentifier(k)} IS NOT NULL`)
        .join(" OR ")})`;
      const incomingPresentCheck = `(${params.keyColumns
        .map(k => `S.${quoteDuckDBIdentifier(k)} IS NOT NULL`)
        .join(" OR ")})`;

      const selectExprs = allFields.map(f => {
        const q = quoteDuckDBIdentifier(f.name);
        if (keySetLower.has(f.name.toLowerCase())) {
          return `COALESCE(S.${q}, T.${q}) AS ${q}`;
        }
        if (strategy === "ignore") {
          return `CASE WHEN ${keyMatchCheck} THEN T.${q} ELSE S.${q} END AS ${q}`;
        }
        // Honour _mako_absent_cols (sparse-rows.ts): if incoming marks this
        // column as absent on a matched row, preserve T.<col>.
        const absentGuard =
          hasAbsentCols && f.name !== "_mako_absent_cols"
            ? `WHEN ${keyMatchCheck} AND ${incomingPresentCheck} AND S."_mako_absent_cols" IS NOT NULL AND CONTAINS(S."_mako_absent_cols", ${escapeDuckDBString(`"${f.name}"`)}) THEN T.${q}`
            : "";

        return `CASE
          WHEN NOT ${keyMatchCheck} THEN S.${q}
          WHEN NOT ${incomingPresentCheck} THEN T.${q}
          ${absentGuard}
          WHEN ${incomingWinsExpr} THEN S.${q}
          ELSE T.${q}
        END AS ${q}`;
      });

      const mergedSelect = `SELECT ${selectExprs.join(", ")} FROM "_existing" T FULL OUTER JOIN "_incoming" S ON ${joinCond}`;
      const outPath = path.join(dbDir, `${randomUUID()}.parquet`);
      return await exportTableToIcebergParquet(
        conn,
        mergedSelect,
        params.schema,
        outPath,
      );
    } finally {
      conn.closeSync();
    }
  } finally {
    await cleanup();
  }
}

/**
 * Copy-on-Write (CoW) delete in DuckDB: removes rows matching `keyFilters`
 * (AND'd equality) from the provided Parquet buffers and exports a clean ZSTD
 * Parquet file with exact Iceberg `FIELD_IDS`.
 */
export async function deleteFromIcebergParquet(params: {
  existingParquetFiles: Uint8Array[];
  schema: IcebergSchema;
  keyFilters: Record<string, unknown>;
}): Promise<{ file: WrittenParquetFile; deletedRows: number }> {
  const { dbDir, instance, cleanup } = await createTempDuckDB();
  try {
    const conn = await instance.connect();
    try {
      const allFields = params.schema.fields;
      const typedCols = allFields
        .map(
          f =>
            `${quoteDuckDBIdentifier(f.name)} ${icebergTypeToDuckDBSql(f.type)}`,
        )
        .join(", ");
      await conn.run(`CREATE TABLE "_existing" (${typedCols})`);

      for (let idx = 0; idx < params.existingParquetFiles.length; idx++) {
        const fp = path.join(dbDir, `existing-${idx}.parquet`);
        await fs.writeFile(fp, params.existingParquetFiles[idx]);
        const desc = await conn.runAndReadAll(
          `SELECT name FROM parquet_schema(${escapeDuckDBString(fp)}) WHERE type IS NOT NULL`,
        );
        const present = new Map<string, string>();
        for (const r of desc.getRowObjects() as Array<{ name?: string }>) {
          if (r.name) {
            present.set(r.name, r.name);
            present.set(r.name.toLowerCase(), r.name);
          }
        }
        const proj = allFields.map(f => {
          const src = present.get(f.name) ?? present.get(f.name.toLowerCase());
          const targetIdent = quoteDuckDBIdentifier(f.name);
          if (!src) {
            return `CAST(NULL AS ${icebergTypeToDuckDBSql(f.type)}) AS ${targetIdent}`;
          }
          return `${buildCastExpression(quoteDuckDBIdentifier(src), f.type)} AS ${targetIdent}`;
        });
        await conn.run(
          `INSERT INTO "_existing" SELECT ${proj.join(", ")} FROM read_parquet(${escapeDuckDBString(fp)})`,
        );
      }

      const beforeReader = await conn.runAndReadAll(
        `SELECT COUNT(*)::BIGINT AS cnt FROM "_existing"`,
      );
      const beforeCount = Number(
        (beforeReader.getRowObjects()[0] as { cnt?: bigint | number })?.cnt ??
          0,
      );

      const predicates: string[] = [];
      for (const [col, val] of Object.entries(params.keyFilters)) {
        const field = allFields.find(
          f => f.name === col || f.name.toLowerCase() === col.toLowerCase(),
        );
        const ident = quoteDuckDBIdentifier(field?.name ?? col);
        if (val === null || val === undefined) {
          predicates.push(`${ident} IS NULL`);
        } else {
          const lit = escapeDuckDBString(
            normalizeCellForDuckDB(val, field?.type ?? "string") ?? "",
          );
          predicates.push(
            `${ident} = ${buildCastExpression(lit, field?.type ?? "string")}`,
          );
        }
      }

      const whereClause =
        predicates.length > 0 ? `WHERE NOT (${predicates.join(" AND ")})` : "";
      const outPath = path.join(dbDir, `${randomUUID()}.parquet`);
      const file = await exportTableToIcebergParquet(
        conn,
        `SELECT * FROM "_existing" ${whereClause}`,
        params.schema,
        outPath,
      );

      const deletedRows = Math.max(0, beforeCount - file.metrics.recordCount);
      return { file, deletedRows };
    } finally {
      conn.closeSync();
    }
  } finally {
    await cleanup();
  }
}
