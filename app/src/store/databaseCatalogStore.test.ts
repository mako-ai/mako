import { describe, expect, it } from "vitest";
import {
  DATABASE_CATALOG_STORE_VERSION,
  migrateDatabaseCatalogState,
} from "./databaseCatalogStore";

describe("databaseCatalogStore migration", () => {
  it("drops cached v3 types and schemas so ClickHouse CF Access fields load fresh", () => {
    const migrated = migrateDatabaseCatalogState(
      {
        types: [
          {
            type: "clickhouse",
            displayName: "ClickHouse",
            consoleLanguage: "sql",
            iconUrl: "/icons/clickhouse.svg",
          },
        ],
        schemas: {
          clickhouse: {
            fields: [{ name: "host", label: "Host", type: "string" }],
          },
        },
      },
      3,
    );

    expect(migrated).toEqual({ types: null, schemas: {} });
  });

  it("preserves current-version cached types and schemas", () => {
    const persisted = {
      types: [
        {
          type: "clickhouse",
          displayName: "ClickHouse",
          consoleLanguage: "sql",
          iconUrl: "/icons/clickhouse.svg",
        },
      ],
      schemas: {
        clickhouse: {
          fields: [
            { name: "host", label: "Host", type: "string" },
            {
              name: "cfAccessClientId",
              label: "Cloudflare Access Client ID",
              type: "string",
              advanced: true,
            },
          ],
        },
      },
    };

    expect(
      migrateDatabaseCatalogState(persisted, DATABASE_CATALOG_STORE_VERSION),
    ).toEqual(persisted);
  });

  it("normalizes missing fields when migrating a current-version payload", () => {
    expect(
      migrateDatabaseCatalogState(undefined, DATABASE_CATALOG_STORE_VERSION),
    ).toEqual({ types: null, schemas: {} });
  });
});
