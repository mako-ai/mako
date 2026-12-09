import { tool } from "ai";
import { z } from "zod";
import {
  listVersions,
  getVersion,
} from "../../services/entity-version.service";
import { consolesChartsRepo } from "../../repositories/consoles-charts";
import { consoleHistory } from "../../apps/workspace-consoles.service";
import { RepoRequiredError } from "../../apps/config";

export const createVersionHistoryTools = (workspaceId: string) => ({
  browse_version_history: tool({
    description:
      "Browse the version history of a saved console. " +
      "Returns a list of past versions (git commits for repo-backed consoles, or legacy saved versions) with who saved them, when, and their commit comment. " +
      "Use after search_consoles to inspect change history, " +
      "understand who changed what, or help the user decide which version to restore " +
      "(consoles restore via their own flows; git-backed apps version through git). " +
      "Pass the entityId from a search result.",
    inputSchema: z.object({
      entityType: z
        .enum(["console"])
        .describe(
          "The versioned entity type (only consoles are versioned here)",
        ),
      entityId: z.string().describe("The ID of the console"),
      limit: z
        .number()
        .optional()
        .default(10)
        .describe("Max versions to return (default 10)"),
    }),
    execute: async ({ entityType, entityId, limit }) => {
      try {
        const cappedLimit = limit || 10;
        const consoleDoc = await consolesChartsRepo.findConsoleById(
          workspaceId,
          entityId,
        );
        if (consoleDoc) {
          if (!consoleDoc.path) {
            return {
              success: true as const,
              entityType,
              entityId,
              total: 0,
              versions: [],
              message:
                "Found 0 saved version(s): this console is an unsaved draft (versions are recorded in git once saved to a folder).",
            };
          }
          try {
            const commits = await consoleHistory(consoleDoc, cappedLimit);
            if (commits.length > 0) {
              return {
                success: true as const,
                entityType,
                entityId,
                path: consoleDoc.path,
                total: commits.length,
                versions: commits.map((c, idx) => ({
                  version: commits.length - idx,
                  sha: c.oid,
                  savedBy: c.author,
                  comment: c.subject || "(no comment)",
                  restoredFrom: null,
                  createdAt: new Date(c.timestamp * 1000).toISOString(),
                })),
                message: `Found ${commits.length} git commit(s) for this ${entityType} (${consoleDoc.path})`,
              };
            }
          } catch (gitErr) {
            if (!(gitErr instanceof RepoRequiredError)) {
              throw gitErr;
            }
          }
        }
        const result = await listVersions(entityId, entityType, {
          limit: cappedLimit,
          workspaceId,
        });
        return {
          success: true as const,
          entityType,
          entityId,
          total: result.total,
          versions: result.versions.map(v => ({
            version: v.version,
            savedBy: v.savedByName,
            comment: v.comment || "(no comment)",
            restoredFrom: v.restoredFrom ?? null,
            createdAt: v.createdAt,
          })),
          message: `Found ${result.total} version(s) for this ${entityType}`,
        };
      } catch (error) {
        return {
          success: false as const,
          error:
            error instanceof Error
              ? error.message
              : "Failed to browse version history",
        };
      }
    },
  }),

  get_version_snapshot: tool({
    description:
      "Get the full snapshot of a specific version of a console. " +
      "Use this to show the user what a past version looked like, or to compare " +
      "with the current state. The snapshot includes the console's code.",
    inputSchema: z.object({
      entityType: z
        .enum(["console"])
        .describe(
          "The versioned entity type (only consoles are versioned here)",
        ),
      entityId: z.string().describe("The ID of the console"),
      version: z.number().describe("The version number to retrieve"),
    }),
    execute: async ({ entityType, entityId, version }) => {
      try {
        const v = await getVersion(entityId, entityType, version, workspaceId);
        if (!v) {
          return {
            success: false as const,
            error: `Version ${version} not found`,
          };
        }
        return {
          success: true as const,
          entityType,
          entityId,
          version: v.version,
          savedBy: v.savedByName,
          comment: v.comment || "(no comment)",
          restoredFrom: v.restoredFrom ?? null,
          createdAt: v.createdAt,
          snapshot: v.snapshot,
        };
      } catch (error) {
        return {
          success: false as const,
          error:
            error instanceof Error
              ? error.message
              : "Failed to get version snapshot",
        };
      }
    },
  }),
});
