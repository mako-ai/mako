/**
 * Minimal, spec-compliant Apache Avro Object Container File (OCF) writer and
 * reader tailored for Apache Iceberg v2 manifests and manifest lists.
 *
 * Zero native dependencies: uses Node's built-in `node:crypto` and `node:zlib`.
 * Produces standard Avro 1.11 OCF files (`Obj\x01`) readable by Apache Iceberg
 * (Java/Trino/Spark/Polaris), DuckDB Iceberg, ClickHouse DataLakeCatalog, and
 * PyIceberg.
 */
import { randomBytes } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import type { IcebergDataFileMetrics, IcebergSchema } from "./iceberg-types";

// ---------------------------------------------------------------------------
// Low-level Avro binary encoder / decoder
// ---------------------------------------------------------------------------

class AvroBufferWriter {
  private chunks: Buffer[] = [];

  writeBytesRaw(buf: Uint8Array): void {
    this.chunks.push(Buffer.from(buf));
  }

  writeByte(b: number): void {
    this.chunks.push(Buffer.from([b & 0xff]));
  }

  writeBoolean(val: boolean): void {
    this.writeByte(val ? 1 : 0);
  }

  writeLong(val: number | bigint): void {
    const n = typeof val === "bigint" ? val : BigInt(Math.trunc(val));
    // Zigzag encode signed 64-bit integer
    let zigzag = (n << 1n) ^ (n >> 63n);
    // Mask to unsigned 64-bit
    zigzag = BigInt.asUintN(64, zigzag);
    const out: number[] = [];
    while ((zigzag & ~0x7fn) !== 0n) {
      out.push(Number((zigzag & 0x7fn) | 0x80n));
      zigzag >>= 7n;
    }
    out.push(Number(zigzag));
    this.chunks.push(Buffer.from(out));
  }

  writeInt(val: number): void {
    this.writeLong(BigInt(Math.trunc(val)));
  }

  writeBytes(buf: Uint8Array): void {
    this.writeLong(buf.byteLength);
    if (buf.byteLength > 0) {
      this.writeBytesRaw(buf);
    }
  }

  writeString(str: string): void {
    const buf = Buffer.from(str, "utf8");
    this.writeLong(buf.byteLength);
    if (buf.byteLength > 0) {
      this.chunks.push(buf);
    }
  }

  writeUnionIndex(index: number): void {
    this.writeLong(index);
  }

  writeArray<T>(items: T[], writeItem: (item: T) => void): void {
    if (items.length > 0) {
      this.writeLong(items.length);
      for (const item of items) {
        writeItem(item);
      }
    }
    this.writeLong(0);
  }

  writeMap(entries: Array<[string, Uint8Array]>): void {
    if (entries.length > 0) {
      this.writeLong(entries.length);
      for (const [k, v] of entries) {
        this.writeString(k);
        this.writeBytes(v);
      }
    }
    this.writeLong(0);
  }

  toBuffer(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

class AvroBufferReader {
  private pos = 0;

  constructor(private readonly buf: Buffer) {}

  get offset(): number {
    return this.pos;
  }

  get remaining(): number {
    return this.buf.length - this.pos;
  }

  readByte(): number {
    if (this.pos >= this.buf.length) throw new Error("Avro unexpected EOF");
    return this.buf[this.pos++];
  }

  readFixed(len: number): Buffer {
    if (this.pos + len > this.buf.length) {
      throw new Error("Avro unexpected EOF reading fixed bytes");
    }
    const slice = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return slice;
  }

  readBoolean(): boolean {
    return this.readByte() !== 0;
  }

  readLongBigInt(): bigint {
    let result = 0n;
    let shift = 0n;
    while (true) {
      const b = BigInt(this.readByte());
      result |= (b & 0x7fn) << shift;
      if ((b & 0x80n) === 0n) break;
      shift += 7n;
    }
    // Zigzag decode
    return (result >> 1n) ^ -(result & 1n);
  }

  readLong(): number {
    return Number(this.readLongBigInt());
  }

  readInt(): number {
    return this.readLong();
  }

  readBytes(): Uint8Array {
    const len = this.readLong();
    if (len < 0) throw new Error(`Negative Avro bytes length: ${len}`);
    return new Uint8Array(this.readFixed(len));
  }

  readString(): string {
    const len = this.readLong();
    if (len < 0) throw new Error(`Negative Avro string length: ${len}`);
    return this.readFixed(len).toString("utf8");
  }

  readArray<T>(readItem: () => T): T[] {
    const out: T[] = [];
    while (true) {
      let count = this.readLong();
      if (count === 0) break;
      if (count < 0) {
        count = -count;
        this.readLong(); // skip block byte size
      }
      for (let i = 0; i < count; i++) {
        out.push(readItem());
      }
    }
    return out;
  }

  readMap<T>(readVal: () => T): Record<string, T> {
    const out: Record<string, T> = {};
    while (true) {
      let count = this.readLong();
      if (count === 0) break;
      if (count < 0) {
        count = -count;
        this.readLong(); // skip block byte size
      }
      for (let i = 0; i < count; i++) {
        const key = this.readString();
        out[key] = readVal();
      }
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// Generic Avro OCF container writer & reader
// ---------------------------------------------------------------------------

const AVRO_MAGIC = Buffer.from([0x4f, 0x62, 0x6a, 0x01]); // "Obj\x01"

function writeAvroOcf(params: {
  schemaJson: string;
  metadata: Record<string, string>;
  records: Buffer[];
  codec?: "null" | "deflate";
}): Uint8Array {
  const codec = params.codec ?? "deflate";
  const syncMarker = randomBytes(16);
  const out = new AvroBufferWriter();

  // Magic
  out.writeBytesRaw(AVRO_MAGIC);

  // Header metadata map
  const metaEntries: Array<[string, Uint8Array]> = [
    ["avro.schema", Buffer.from(params.schemaJson, "utf8")],
    ["avro.codec", Buffer.from(codec, "utf8")],
  ];
  for (const [k, v] of Object.entries(params.metadata)) {
    metaEntries.push([k, Buffer.from(v, "utf8")]);
  }
  out.writeMap(metaEntries);

  // 16-byte sync marker
  out.writeBytesRaw(syncMarker);

  // Data block (if any records)
  if (params.records.length > 0) {
    const rawBlock = Buffer.concat(params.records);
    const payload = codec === "deflate" ? deflateRawSync(rawBlock) : rawBlock;
    out.writeLong(params.records.length);
    out.writeLong(payload.byteLength);
    out.writeBytesRaw(payload);
    out.writeBytesRaw(syncMarker);
  }

  return new Uint8Array(out.toBuffer());
}

type AvroSchemaNode =
  | string
  | AvroSchemaNode[]
  | {
      type: string;
      name?: string;
      fields?: Array<{ name: string; type: AvroSchemaNode }>;
      items?: AvroSchemaNode;
      values?: AvroSchemaNode;
      size?: number;
      symbols?: string[];
    };

function readAvroValue(
  reader: AvroBufferReader,
  schema: AvroSchemaNode,
): unknown {
  if (typeof schema === "string") {
    switch (schema) {
      case "null":
        return null;
      case "boolean":
        return reader.readBoolean();
      case "int":
        return reader.readInt();
      case "long":
        return reader.readLong();
      case "float":
        return reader.readFixed(4).readFloatLE(0);
      case "double":
        return reader.readFixed(8).readDoubleLE(0);
      case "bytes":
        return reader.readBytes();
      case "string":
        return reader.readString();
      default:
        throw new Error(`Unsupported Avro primitive schema: ${schema}`);
    }
  }
  if (Array.isArray(schema)) {
    const branchIdx = reader.readInt();
    return readAvroValue(reader, schema[branchIdx]);
  }
  switch (schema.type) {
    case "record": {
      const obj: Record<string, unknown> = {};
      for (const field of schema.fields ?? []) {
        obj[field.name] = readAvroValue(reader, field.type);
      }
      return obj;
    }
    case "array":
      return reader.readArray(() =>
        readAvroValue(reader, schema.items ?? "null"),
      );
    case "map":
      return reader.readMap(() =>
        readAvroValue(reader, schema.values ?? "null"),
      );
    case "fixed":
      return new Uint8Array(reader.readFixed(schema.size ?? 0));
    case "enum": {
      const idx = reader.readInt();
      return schema.symbols?.[idx] ?? idx;
    }
    default:
      return readAvroValue(reader, schema.type);
  }
}

export function readAvroOcf(bytes: Uint8Array): {
  metadata: Record<string, string>;
  records: Array<Record<string, unknown>>;
} {
  const buf = Buffer.from(bytes);
  const reader = new AvroBufferReader(buf);
  const magic = reader.readFixed(4);
  if (!magic.equals(AVRO_MAGIC)) {
    throw new Error("Invalid Avro OCF file (bad magic header)");
  }

  const rawMeta = reader.readMap(() => reader.readBytes());
  const metadata: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawMeta)) {
    metadata[k] = Buffer.from(v).toString("utf8");
  }
  const syncMarker = reader.readFixed(16);
  const schema = JSON.parse(metadata["avro.schema"]) as AvroSchemaNode;
  const codec = metadata["avro.codec"] || "null";

  const records: Array<Record<string, unknown>> = [];
  while (reader.remaining > 0) {
    const count = reader.readLong();
    const blockByteSize = reader.readLong();
    const compressed = reader.readFixed(blockByteSize);
    const blockSync = reader.readFixed(16);
    if (!blockSync.equals(syncMarker)) {
      throw new Error("Avro OCF sync marker mismatch");
    }
    const rawBlock =
      codec === "deflate" ? inflateRawSync(compressed) : compressed;
    const blockReader = new AvroBufferReader(rawBlock);
    for (let i = 0; i < count; i++) {
      records.push(
        readAvroValue(blockReader, schema) as Record<string, unknown>,
      );
    }
  }

  return { metadata, records };
}

// ---------------------------------------------------------------------------
// Apache Iceberg v2 Manifest & Manifest-List Avro Schemas & Encoders
// ---------------------------------------------------------------------------

/**
 * Iceberg v2 manifest_entry Avro schema (unpartitioned spec_id=0).
 * Field IDs strictly follow Apache Iceberg Table Spec v2.
 */
function buildManifestAvroSchema(): Record<string, unknown> {
  const intLongMap = (name: string, keyId: number, valId: number) => [
    "null",
    {
      type: "array",
      logicalType: "map",
      items: {
        type: "record",
        name,
        fields: [
          { name: "key", type: "int", "field-id": keyId },
          { name: "value", type: "long", "field-id": valId },
        ],
      },
    },
  ];
  const intBytesMap = (name: string, keyId: number, valId: number) => [
    "null",
    {
      type: "array",
      logicalType: "map",
      items: {
        type: "record",
        name,
        fields: [
          { name: "key", type: "int", "field-id": keyId },
          { name: "value", type: "bytes", "field-id": valId },
        ],
      },
    },
  ];

  return {
    type: "record",
    name: "manifest_entry",
    fields: [
      { name: "status", type: "int", "field-id": 0 },
      {
        name: "snapshot_id",
        type: ["null", "long"],
        default: null,
        "field-id": 1,
      },
      {
        name: "sequence_number",
        type: ["null", "long"],
        default: null,
        "field-id": 3,
      },
      {
        name: "file_sequence_number",
        type: ["null", "long"],
        default: null,
        "field-id": 4,
      },
      {
        name: "data_file",
        "field-id": 2,
        type: {
          type: "record",
          name: "r2",
          fields: [
            { name: "content", type: "int", "field-id": 134 },
            { name: "file_path", type: "string", "field-id": 100 },
            { name: "file_format", type: "string", "field-id": 101 },
            {
              name: "partition",
              type: { type: "record", name: "r102", fields: [] },
              "field-id": 102,
            },
            { name: "record_count", type: "long", "field-id": 103 },
            { name: "file_size_in_bytes", type: "long", "field-id": 104 },
            {
              name: "column_sizes",
              type: intLongMap("k117_v118", 117, 118),
              default: null,
              "field-id": 108,
            },
            {
              name: "value_counts",
              type: intLongMap("k119_v120", 119, 120),
              default: null,
              "field-id": 109,
            },
            {
              name: "null_value_counts",
              type: intLongMap("k121_v122", 121, 122),
              default: null,
              "field-id": 110,
            },
            {
              name: "nan_value_counts",
              type: intLongMap("k138_v139", 138, 139),
              default: null,
              "field-id": 137,
            },
            {
              name: "lower_bounds",
              type: intBytesMap("k126_v127", 126, 127),
              default: null,
              "field-id": 125,
            },
            {
              name: "upper_bounds",
              type: intBytesMap("k129_v130", 129, 130),
              default: null,
              "field-id": 128,
            },
            {
              name: "key_metadata",
              type: ["null", "bytes"],
              default: null,
              "field-id": 131,
            },
            {
              name: "split_offsets",
              type: [
                "null",
                { type: "array", items: "long", "element-id": 133 },
              ],
              default: null,
              "field-id": 132,
            },
            {
              name: "equality_ids",
              type: [
                "null",
                { type: "array", items: "int", "element-id": 136 },
              ],
              default: null,
              "field-id": 135,
            },
            {
              name: "sort_order_id",
              type: ["null", "int"],
              default: null,
              "field-id": 140,
            },
          ],
        },
      },
    ],
  };
}

/**
 * Iceberg v2 manifest_file Avro schema (manifest list).
 */
function buildManifestListAvroSchema(): Record<string, unknown> {
  return {
    type: "record",
    name: "manifest_file",
    fields: [
      { name: "manifest_path", type: "string", "field-id": 500 },
      { name: "manifest_length", type: "long", "field-id": 501 },
      { name: "partition_spec_id", type: "int", "field-id": 502 },
      { name: "content", type: "int", "field-id": 517 },
      { name: "sequence_number", type: "long", "field-id": 515 },
      { name: "min_sequence_number", type: "long", "field-id": 516 },
      { name: "added_snapshot_id", type: "long", "field-id": 503 },
      { name: "added_files_count", type: "int", "field-id": 504 },
      { name: "existing_files_count", type: "int", "field-id": 505 },
      { name: "deleted_files_count", type: "int", "field-id": 506 },
      { name: "added_rows_count", type: "long", "field-id": 512 },
      { name: "existing_rows_count", type: "long", "field-id": 513 },
      { name: "deleted_rows_count", type: "long", "field-id": 514 },
      {
        name: "partitions",
        type: [
          "null",
          {
            type: "array",
            "element-id": 508,
            items: {
              type: "record",
              name: "r508",
              fields: [
                { name: "contains_null", type: "boolean", "field-id": 509 },
                {
                  name: "contains_nan",
                  type: ["null", "boolean"],
                  default: null,
                  "field-id": 518,
                },
                {
                  name: "lower_bound",
                  type: ["null", "bytes"],
                  default: null,
                  "field-id": 510,
                },
                {
                  name: "upper_bound",
                  type: ["null", "bytes"],
                  default: null,
                  "field-id": 511,
                },
              ],
            },
          },
        ],
        default: null,
        "field-id": 507,
      },
      {
        name: "key_metadata",
        type: ["null", "bytes"],
        default: null,
        "field-id": 519,
      },
    ],
  };
}

export interface IcebergManifestEntryInput {
  /** 0 = EXISTING, 1 = ADDED, 2 = DELETED */
  status: 0 | 1 | 2;
  snapshotId: number;
  sequenceNumber: number;
  fileSequenceNumber: number;
  dataFile: IcebergDataFileMetrics;
}

function writeNullableIntLongMap(
  w: AvroBufferWriter,
  map: Map<number, number>,
): void {
  if (map.size === 0) {
    w.writeUnionIndex(0); // null
    return;
  }
  w.writeUnionIndex(1);
  const entries = Array.from(map.entries()).sort((a, b) => a[0] - b[0]);
  w.writeArray(entries, ([k, v]) => {
    w.writeInt(k);
    w.writeLong(v);
  });
}

function writeNullableIntBytesMap(
  w: AvroBufferWriter,
  map: Map<number, Uint8Array>,
): void {
  if (map.size === 0) {
    w.writeUnionIndex(0); // null
    return;
  }
  w.writeUnionIndex(1);
  const entries = Array.from(map.entries()).sort((a, b) => a[0] - b[0]);
  w.writeArray(entries, ([k, v]) => {
    w.writeInt(k);
    w.writeBytes(v);
  });
}

/**
 * Serialize an Iceberg v2 data manifest file (`.avro`).
 */
export function writeIcebergManifestFile(params: {
  schema: IcebergSchema;
  entries: IcebergManifestEntryInput[];
  partitionSpecId?: number;
}): Uint8Array {
  const schemaJson = JSON.stringify(buildManifestAvroSchema());
  const records: Buffer[] = params.entries.map(entry => {
    const w = new AvroBufferWriter();
    w.writeInt(entry.status);
    // snapshot_id: ["null", "long"]
    w.writeUnionIndex(1);
    w.writeLong(entry.snapshotId);
    // sequence_number: ["null", "long"]
    w.writeUnionIndex(1);
    w.writeLong(entry.sequenceNumber);
    // file_sequence_number: ["null", "long"]
    w.writeUnionIndex(1);
    w.writeLong(entry.fileSequenceNumber);

    // data_file
    const df = entry.dataFile;
    w.writeInt(0); // content = 0 (DATA)
    w.writeString(df.filePath);
    w.writeString("PARQUET");
    // partition: empty record (0 bytes)
    w.writeLong(df.recordCount);
    w.writeLong(df.fileSizeInBytes);
    writeNullableIntLongMap(w, df.columnSizes);
    writeNullableIntLongMap(w, df.valueCounts);
    writeNullableIntLongMap(w, df.nullValueCounts);
    w.writeUnionIndex(0); // nan_value_counts = null
    writeNullableIntBytesMap(w, df.lowerBounds);
    writeNullableIntBytesMap(w, df.upperBounds);
    w.writeUnionIndex(0); // key_metadata = null
    if (df.splitOffsets && df.splitOffsets.length > 0) {
      w.writeUnionIndex(1);
      w.writeArray(df.splitOffsets, off => w.writeLong(off));
    } else {
      w.writeUnionIndex(0);
    }
    w.writeUnionIndex(0); // equality_ids = null
    w.writeUnionIndex(0); // sort_order_id = null
    return w.toBuffer();
  });

  return writeAvroOcf({
    schemaJson,
    metadata: {
      schema: JSON.stringify(params.schema),
      "schema-id": String(params.schema["schema-id"]),
      "partition-spec": JSON.stringify([]),
      "partition-spec-id": String(params.partitionSpecId ?? 0),
      "format-version": "2",
      content: "data",
    },
    records,
  });
}

export interface IcebergManifestListEntry {
  manifestPath: string;
  manifestLength: number;
  partitionSpecId: number;
  content: number; // 0 = DATA, 1 = DELETES
  sequenceNumber: number;
  minSequenceNumber: number;
  addedSnapshotId: number;
  addedFilesCount: number;
  existingFilesCount: number;
  deletedFilesCount: number;
  addedRowsCount: number;
  existingRowsCount: number;
  deletedRowsCount: number;
}

/**
 * Serialize an Iceberg v2 manifest list file (`snap-*.avro`).
 */
export function writeIcebergManifestListFile(params: {
  snapshotId: number;
  parentSnapshotId?: number;
  sequenceNumber: number;
  manifests: IcebergManifestListEntry[];
}): Uint8Array {
  const schemaJson = JSON.stringify(buildManifestListAvroSchema());
  const records: Buffer[] = params.manifests.map(m => {
    const w = new AvroBufferWriter();
    w.writeString(m.manifestPath);
    w.writeLong(m.manifestLength);
    w.writeInt(m.partitionSpecId);
    w.writeInt(m.content);
    w.writeLong(m.sequenceNumber);
    w.writeLong(m.minSequenceNumber);
    w.writeLong(m.addedSnapshotId);
    w.writeInt(m.addedFilesCount);
    w.writeInt(m.existingFilesCount);
    w.writeInt(m.deletedFilesCount);
    w.writeLong(m.addedRowsCount);
    w.writeLong(m.existingRowsCount);
    w.writeLong(m.deletedRowsCount);
    w.writeUnionIndex(0); // partitions = null
    w.writeUnionIndex(0); // key_metadata = null
    return w.toBuffer();
  });

  const metadata: Record<string, string> = {
    "snapshot-id": String(params.snapshotId),
    "sequence-number": String(params.sequenceNumber),
    "format-version": "2",
  };
  if (params.parentSnapshotId !== undefined) {
    metadata["parent-snapshot-id"] = String(params.parentSnapshotId);
  }

  return writeAvroOcf({
    schemaJson,
    metadata,
    records,
  });
}

// ---------------------------------------------------------------------------
// Helpers to parse existing Iceberg manifest lists & manifests
// ---------------------------------------------------------------------------

export function parseIcebergManifestList(
  bytes: Uint8Array,
): IcebergManifestListEntry[] {
  const { records } = readAvroOcf(bytes);
  return records.map(r => ({
    manifestPath: String(r.manifest_path),
    manifestLength: Number(r.manifest_length ?? 0),
    partitionSpecId: Number(r.partition_spec_id ?? 0),
    content: Number(r.content ?? 0),
    sequenceNumber: Number(r.sequence_number ?? 0),
    minSequenceNumber: Number(r.min_sequence_number ?? 0),
    addedSnapshotId: Number(r.added_snapshot_id ?? 0),
    addedFilesCount: Number(r.added_files_count ?? 0),
    existingFilesCount: Number(r.existing_files_count ?? 0),
    deletedFilesCount: Number(r.deleted_files_count ?? 0),
    addedRowsCount: Number(r.added_rows_count ?? 0),
    existingRowsCount: Number(r.existing_rows_count ?? 0),
    deletedRowsCount: Number(r.deleted_rows_count ?? 0),
  }));
}

export interface ParsedManifestEntry {
  status: number;
  snapshotId: number;
  sequenceNumber: number;
  fileSequenceNumber: number;
  dataFile: IcebergDataFileMetrics;
}

function parseKvArrayToNumberMap(raw: unknown): Map<number, number> {
  const map = new Map<number, number>();
  if (!Array.isArray(raw)) return map;
  for (const item of raw) {
    if (item && typeof item === "object" && "key" in item && "value" in item) {
      map.set(
        Number((item as { key: unknown }).key),
        Number((item as { value: unknown }).value),
      );
    }
  }
  return map;
}

function parseKvArrayToBytesMap(raw: unknown): Map<number, Uint8Array> {
  const map = new Map<number, Uint8Array>();
  if (!Array.isArray(raw)) return map;
  for (const item of raw) {
    if (item && typeof item === "object" && "key" in item && "value" in item) {
      const val = (item as { value: unknown }).value;
      if (val instanceof Uint8Array) {
        map.set(Number((item as { key: unknown }).key), val);
      }
    }
  }
  return map;
}

export function parseIcebergManifest(bytes: Uint8Array): ParsedManifestEntry[] {
  const { records } = readAvroOcf(bytes);
  return records.map(r => {
    const df = (r.data_file ?? {}) as Record<string, unknown>;
    return {
      status: Number(r.status ?? 0),
      snapshotId: Number(r.snapshot_id ?? 0),
      sequenceNumber: Number(r.sequence_number ?? 0),
      fileSequenceNumber: Number(r.file_sequence_number ?? 0),
      dataFile: {
        filePath: String(df.file_path ?? ""),
        fileSizeInBytes: Number(df.file_size_in_bytes ?? 0),
        recordCount: Number(df.record_count ?? 0),
        columnSizes: parseKvArrayToNumberMap(df.column_sizes),
        valueCounts: parseKvArrayToNumberMap(df.value_counts),
        nullValueCounts: parseKvArrayToNumberMap(df.null_value_counts),
        lowerBounds: parseKvArrayToBytesMap(df.lower_bounds),
        upperBounds: parseKvArrayToBytesMap(df.upper_bounds),
        splitOffsets: Array.isArray(df.split_offsets)
          ? df.split_offsets.map(Number)
          : undefined,
      },
    };
  });
}
