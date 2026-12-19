/**
 * Apache Iceberg v2 type system, schema structures, and Mako/DuckDB type
 * mapping helpers.
 */
import type { ColumnDefinition } from "../../driver";

export type IcebergPrimitiveType =
  | "boolean"
  | "int"
  | "long"
  | "float"
  | "double"
  | "string"
  | "binary"
  | "date"
  | "timestamp"
  | "timestamptz"
  | "uuid";

export interface IcebergStructField {
  id: number;
  name: string;
  required: boolean;
  type: IcebergPrimitiveType | string | Record<string, unknown>;
  doc?: string;
}

export interface IcebergSchema {
  type: "struct";
  "schema-id": number;
  fields: IcebergStructField[];
  "identifier-field-ids"?: number[];
}

export interface IcebergPartitionField {
  "source-id": number;
  "field-id": number;
  name: string;
  transform: string;
}

export interface IcebergPartitionSpec {
  "spec-id": number;
  fields: IcebergPartitionField[];
}

export interface IcebergSnapshot {
  "snapshot-id": number;
  "parent-snapshot-id"?: number;
  "sequence-number": number;
  "timestamp-ms": number;
  "manifest-list": string;
  summary: Record<string, string>;
  "schema-id": number;
}

export interface IcebergSnapshotRef {
  "snapshot-id": number;
  type: "branch" | "tag";
  "max-ref-age-ms"?: number;
  "max-snapshot-age-ms"?: number;
  "min-snapshots-to-keep"?: number;
}

export interface IcebergTableMetadata {
  "format-version": number;
  "table-uuid": string;
  location: string;
  "last-sequence-number"?: number;
  "last-updated-ms"?: number;
  "last-column-id": number;
  "current-schema-id": number;
  schemas: IcebergSchema[];
  "default-spec-id": number;
  "partition-specs": IcebergPartitionSpec[];
  "last-partition-id"?: number;
  "default-sort-order-id"?: number;
  "sort-orders"?: Array<{
    "order-id": number;
    fields: Array<Record<string, unknown>>;
  }>;
  properties?: Record<string, string>;
  "current-snapshot-id"?: number;
  snapshots?: IcebergSnapshot[];
  "snapshot-log"?: Array<{ "timestamp-ms": number; "snapshot-id": number }>;
  refs?: Record<string, IcebergSnapshotRef>;
}

export interface IcebergDataFileMetrics {
  filePath: string;
  fileSizeInBytes: number;
  recordCount: number;
  columnSizes: Map<number, number>;
  valueCounts: Map<number, number>;
  nullValueCounts: Map<number, number>;
  lowerBounds: Map<number, Uint8Array>;
  upperBounds: Map<number, Uint8Array>;
  splitOffsets?: number[];
}

/**
 * Map a source SQL/connector logical type to DuckDB/Iceberg canonical SQL type
 * (used by `DestinationWriter.mapColumnType`).
 */
export function mapSourceTypeToIcebergSql(sourceType: string): string {
  const normalized = sourceType.trim().toLowerCase();
  if (!normalized) return "VARCHAR";

  if (normalized === "bool" || normalized === "boolean") return "BOOLEAN";
  if (
    normalized === "tinyint" ||
    normalized === "smallint" ||
    normalized === "int" ||
    normalized === "int2" ||
    normalized === "int4" ||
    normalized === "integer" ||
    normalized === "bigint" ||
    normalized === "int8" ||
    normalized === "int64" ||
    normalized === "long" ||
    normalized === "serial" ||
    normalized === "bigserial"
  ) {
    return "BIGINT";
  }
  if (
    normalized === "float" ||
    normalized === "float4" ||
    normalized === "float8" ||
    normalized === "float64" ||
    normalized === "real" ||
    normalized === "double" ||
    normalized === "double precision" ||
    normalized.startsWith("numeric") ||
    normalized.startsWith("decimal") ||
    normalized === "bignumeric" ||
    normalized === "number" ||
    normalized === "money"
  ) {
    return "DOUBLE";
  }
  if (normalized === "date") return "DATE";
  if (
    normalized.includes("timestamp") ||
    normalized === "datetime" ||
    normalized === "timestamptz"
  ) {
    return "TIMESTAMPTZ";
  }
  if (
    normalized === "bytes" ||
    normalized === "bytea" ||
    normalized === "blob" ||
    normalized === "binary" ||
    normalized === "varbinary"
  ) {
    return "BLOB";
  }
  return "VARCHAR";
}

/**
 * Map a SQL/Mako column type string to an Iceberg v2 primitive type name.
 */
export function sqlTypeToIcebergPrimitive(
  sqlType: string,
): IcebergPrimitiveType {
  const normalized = sqlType.trim().toLowerCase();
  if (normalized === "boolean" || normalized === "bool") return "boolean";
  if (
    normalized === "int" ||
    normalized === "integer" ||
    normalized === "int4" ||
    normalized === "int32"
  ) {
    return "int";
  }
  if (
    normalized === "bigint" ||
    normalized === "int8" ||
    normalized === "int64" ||
    normalized === "long"
  ) {
    return "long";
  }
  if (
    normalized === "float" ||
    normalized === "float4" ||
    normalized === "real"
  ) {
    return "float";
  }
  if (
    normalized === "double" ||
    normalized === "double precision" ||
    normalized === "float8" ||
    normalized === "float64" ||
    normalized.startsWith("numeric") ||
    normalized.startsWith("decimal")
  ) {
    return "double";
  }
  if (normalized === "date") return "date";
  if (
    normalized === "timestamp" ||
    normalized === "timestamp without time zone"
  ) {
    return "timestamp";
  }
  if (
    normalized.includes("timestamp") ||
    normalized === "timestamptz" ||
    normalized === "datetime"
  ) {
    return "timestamptz";
  }
  if (
    normalized === "blob" ||
    normalized === "binary" ||
    normalized === "bytes" ||
    normalized === "bytea"
  ) {
    return "binary";
  }
  return "string";
}

/**
 * Map an Iceberg v2 type back to a DuckDB SQL column type for Parquet export.
 */
export function icebergTypeToDuckDBSql(
  icebergType: IcebergStructField["type"],
): string {
  if (typeof icebergType !== "string") {
    // Nested structs/lists/maps are stored as JSON strings by Mako EL
    return "VARCHAR";
  }
  const t = icebergType.toLowerCase();
  if (t === "boolean") return "BOOLEAN";
  if (t === "int") return "INTEGER";
  if (t === "long") return "BIGINT";
  if (t === "float") return "FLOAT";
  if (t === "double") return "DOUBLE";
  if (t === "date") return "DATE";
  if (t === "timestamp") return "TIMESTAMP";
  if (t === "timestamptz") return "TIMESTAMPTZ";
  if (t === "binary") return "BLOB";
  if (t.startsWith("decimal")) return "DOUBLE";
  return "VARCHAR";
}

const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/;

/**
 * Infer a single column's DuckDB/Iceberg SQL type from sample values.
 * Defensive: mixed types fall back to VARCHAR; all-null falls back to VARCHAR.
 */
export function inferIcebergSqlTypeFromValues(values: unknown[]): string {
  let detected: string | null = null;
  for (const val of values) {
    if (val === null || val === undefined) continue;
    let current: string;
    if (typeof val === "boolean") {
      current = "BOOLEAN";
    } else if (typeof val === "bigint") {
      current = "BIGINT";
    } else if (typeof val === "number") {
      current = Number.isInteger(val) ? "BIGINT" : "DOUBLE";
    } else if (val instanceof Date) {
      current = "TIMESTAMPTZ";
    } else if (val instanceof Uint8Array || Buffer.isBuffer(val)) {
      current = "BLOB";
    } else if (typeof val === "string") {
      current = ISO_TIMESTAMP_RE.test(val) ? "TIMESTAMPTZ" : "VARCHAR";
    } else {
      current = "VARCHAR";
    }

    if (detected === null) {
      detected = current;
    } else if (detected !== current) {
      // Allow safe numeric widening BIGINT -> DOUBLE
      if (
        (detected === "BIGINT" && current === "DOUBLE") ||
        (detected === "DOUBLE" && current === "BIGINT")
      ) {
        detected = "DOUBLE";
      } else {
        return "VARCHAR";
      }
    }
  }
  return detected ?? "VARCHAR";
}

/**
 * Infer column definitions from a batch of row objects.
 */
export function inferIcebergColumnsFromRows(
  rows: Record<string, unknown>[],
): ColumnDefinition[] {
  const columnSamples = new Map<string, unknown[]>();
  const sampleLimit = Math.min(rows.length, 200);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    for (const key of Object.keys(row)) {
      let arr = columnSamples.get(key);
      if (!arr) {
        arr = [];
        columnSamples.set(key, arr);
      }
      if (i < sampleLimit && arr.length < 50) {
        arr.push(row[key]);
      }
    }
  }

  const columns: ColumnDefinition[] = [];
  for (const [name, samples] of columnSamples.entries()) {
    columns.push({
      name,
      type: inferIcebergSqlTypeFromValues(samples),
      nullable: true,
    });
  }
  return columns;
}

/**
 * Convert Mako `ColumnDefinition[]` to an Iceberg v2 schema starting at field-id 1.
 */
export function columnsToIcebergSchema(
  columns: ColumnDefinition[],
  schemaId = 0,
): IcebergSchema {
  const fields: IcebergStructField[] = columns.map((col, idx) => ({
    id: idx + 1,
    name: col.name,
    required: false, // Always optional for EL safety (matches BigQuery/Postgres nullable defaults)
    type: sqlTypeToIcebergPrimitive(col.type),
  }));
  return {
    type: "struct",
    "schema-id": schemaId,
    fields,
  };
}

/**
 * Return the active schema from Iceberg table metadata.
 */
export function getCurrentIcebergSchema(
  metadata: IcebergTableMetadata,
): IcebergSchema {
  const found = metadata.schemas.find(
    s => s["schema-id"] === metadata["current-schema-id"],
  );
  if (found) return found;
  if (metadata.schemas.length > 0) {
    return metadata.schemas[metadata.schemas.length - 1];
  }
  throw new Error("Iceberg table metadata contains no schemas");
}

/**
 * Encode a single scalar value using Apache Iceberg's binary single-value
 * serialization (Appendix D) for manifest `lower_bounds` / `upper_bounds`.
 */
export function encodeIcebergSingleValue(
  value: unknown,
  icebergType: IcebergStructField["type"],
): Uint8Array | undefined {
  if (
    value === null ||
    value === undefined ||
    typeof icebergType !== "string"
  ) {
    return undefined;
  }
  const t = icebergType.toLowerCase();
  try {
    if (t === "boolean") {
      const b =
        typeof value === "boolean"
          ? value
          : String(value).toLowerCase() === "true";
      return new Uint8Array([b ? 1 : 0]);
    }
    if (t === "int") {
      const n = Number(value);
      if (!Number.isFinite(n)) return undefined;
      const buf = Buffer.alloc(4);
      buf.writeInt32LE(Math.trunc(n), 0);
      return new Uint8Array(buf);
    }
    if (t === "long") {
      const n =
        typeof value === "bigint" ? value : BigInt(Math.trunc(Number(value)));
      const buf = Buffer.alloc(8);
      buf.writeBigInt64LE(n, 0);
      return new Uint8Array(buf);
    }
    if (t === "float") {
      const n = Number(value);
      if (!Number.isFinite(n)) return undefined;
      const buf = Buffer.alloc(4);
      buf.writeFloatLE(n, 0);
      return new Uint8Array(buf);
    }
    if (t === "double") {
      const n = Number(value);
      if (!Number.isFinite(n)) return undefined;
      const buf = Buffer.alloc(8);
      buf.writeDoubleLE(n, 0);
      return new Uint8Array(buf);
    }
    if (t === "date") {
      const d = value instanceof Date ? value : new Date(String(value));
      if (Number.isNaN(d.getTime())) return undefined;
      const days = Math.floor(d.getTime() / 86_400_000);
      const buf = Buffer.alloc(4);
      buf.writeInt32LE(days, 0);
      return new Uint8Array(buf);
    }
    if (t === "timestamp" || t === "timestamptz") {
      let micros: bigint;
      if (value instanceof Date) {
        micros = BigInt(value.getTime()) * 1000n;
      } else if (typeof value === "bigint") {
        micros = value;
      } else {
        const ms = Date.parse(String(value));
        if (Number.isNaN(ms)) return undefined;
        micros = BigInt(ms) * 1000n;
      }
      const buf = Buffer.alloc(8);
      buf.writeBigInt64LE(micros, 0);
      return new Uint8Array(buf);
    }
    if (t === "binary") {
      if (value instanceof Uint8Array) return value;
      return new Uint8Array(Buffer.from(String(value), "utf8"));
    }
    // string / uuid
    return new Uint8Array(Buffer.from(String(value), "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Decode an Iceberg single-value binary bound back to a comparable JS value
 * (used for file-level pruning during CoW upserts & deletes).
 */
export function decodeIcebergSingleValue(
  bytes: Uint8Array,
  icebergType: IcebergStructField["type"],
): string | number | bigint | boolean | undefined {
  if (typeof icebergType !== "string") return undefined;
  const t = icebergType.toLowerCase();
  const buf = Buffer.from(bytes);
  if (t === "boolean" && buf.length >= 1) return buf[0] !== 0;
  if ((t === "int" || t === "date") && buf.length >= 4) {
    return buf.readInt32LE(0);
  }
  if (
    (t === "long" || t === "timestamp" || t === "timestamptz") &&
    buf.length >= 8
  ) {
    return buf.readBigInt64LE(0);
  }
  if (t === "float" && buf.length >= 4) return buf.readFloatLE(0);
  if (t === "double" && buf.length >= 8) return buf.readDoubleLE(0);
  if (t === "string" || t === "uuid") return buf.toString("utf8");
  return undefined;
}
