import { tool } from "ai";
import { z } from "zod";
import {
  listVersions,
  getVersion,
} from "../../services/entity-version.service";
import { consolesChartsRepo } from "../../repositories/consoles-charts";
import {
  consoleFileVersions,
  consoleHistory,
} from "../../apps/workspace-consoles.service";
import { RepoRequiredError } from "../../apps/config";

export const createVersionHistoryTools = (workspaceId: string) => ({
  browse_version_history: tool({
    description:
      "Browse the version history of a saved console. " +
      "Returns a list of past versions (git commits with 'sha' for repo-backed consoles, or legacy numbered versions) with who saved them, when, and their commit comment. " +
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
        .int()
        .min(1)
        .max(200)
        .optional()
        .default(10)
        .describe("Max versions to return (default 10, max 200)"),
    }),
    execute: async ({ entityType, entityId, limit }) => {
      try {
        const cappedLimit = Math.min(Math.max(1, Math.floor(limit || 10)), 200);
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
                source: "git" as const,
                entityType,
                entityId,
                path: consoleDoc.path,
                total: commits.length,
                versions: commits.map(c => ({
                  sha: c.oid,
                  savedBy: c.author,
                  comment: c.subject || "(no comment)",
                  createdAt: new Date(c.timestamp * 1000).toISOString(),
                })),
                message: `Found ${commits.length} git commit(s) for this ${entityType} (${consoleDoc.path}). Pass 'sha' to get_version_snapshot to inspect a commit.`,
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
          source: "legacy" as const,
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
      "Pass 'sha' for git-backed consoles (from browse_version_history) or 'version' for legacy numbered versions. " +
      "Use this to show the user what a past version looked like, or to compare " +
      "with the current state. The snapshot includes the console's code.",
    inputSchema: z.object({
      entityType: z
        .enum(["console"])
        .describe(
          "The versioned entity type (only consoles are versioned here)",
        ),
      entityId: z.string().describe("The ID of the console"),
      sha: z
        .string()
        .regex(/^[0-9a-f]{7,40}$/i)
        .optional()
        .describe(
          "Git commit SHA from browse_version_history (for git-backed consoles)",
        ),
      version: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "Legacy numeric version from browse_version_history (when source is 'legacy')",
        ),
    }),
    execute: async ({ entityType, entityId, sha, version }) => {
      try {
        if (sha) {
          const consoleDoc = await consolesChartsRepo.findConsoleById(
            workspaceId,
            entityId,
          );
          if (!consoleDoc) {
            return {
              success: false as const,
              error: `Console ${entityId} not found`,
            };
          }
          if (!consoleDoc.path) {
            return {
              success: false as const,
              error: `Console ${entityId} is an unsaved draft and has no git version snapshots yet (save it to a folder first).`,
            };
          }
          const file = await consoleFileVersions(
            consoleDoc,
            sha,
            consoleDoc.path,
          );
          if (file.binary || file.after === null) {
            return {
              success: false as const,
              error: `Commit ${sha} has no readable text snapshot for ${consoleDoc.path}`,
            };
          }
          return {
            success: true as const,
            source: "git" as const,
            entityType,
            entityId,
            path: consoleDoc.path,
            sha,
            snapshot: {
              code: file.after,
              before: file.before,
            },
          };
        }
        if (version === undefined) {
          return {
            success: false as const,
            error:
              "Provide either 'sha' (for git-backed consoles) or 'version' (for legacy numbered versions).",
          };
        }
        const v = await getVersion(entityId, entityType, version, workspaceId);
        if (!v) {
          return {
            success: false as const,
            error: `Version ${version} not found`,
          };
        }
        return {
          success: true as const,
          source: "legacy" as const,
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
