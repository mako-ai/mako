import React, {
  useEffect,
  useState,
  useCallback,
  useMemo,
  useRef,
} from "react";
import {
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
  Button,
  TextField,
  FormControl,
  InputLabel,
  Select,
  MenuItem,
  Box,
  Alert,
  CircularProgress,
  Typography,
  Card,
  CardActionArea,
  Avatar,
  IconButton,
  InputAdornment,
  Tab,
  Tabs,
} from "@mui/material";
import Accordion from "@mui/material/Accordion";
import AccordionSummary from "@mui/material/AccordionSummary";
import AccordionDetails from "@mui/material/AccordionDetails";
import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import Visibility from "@mui/icons-material/Visibility";
import VisibilityOff from "@mui/icons-material/VisibilityOff";
import CheckCircleIcon from "@mui/icons-material/CheckCircle";
import ErrorIcon from "@mui/icons-material/Error";
import SearchIcon from "@mui/icons-material/Search";
import { useWorkspace } from "../contexts/workspace-context";
import { useDatabaseCatalogStore } from "../store/databaseCatalogStore";
import { useSchemaStore } from "../store/schemaStore";
import { useLocalAgentStore } from "../store/localAgentStore";
import {
  isLocalConnectionId,
  connectionLooksLocal,
} from "../lib/local-agent-client";
import { isMakoDesktop } from "../lib/desktop";
import { useForm, Controller } from "react-hook-form";
import { trackEvent } from "../lib/analytics";
import {
  interpretCloudSaveResponse,
  type PersistOutcome,
} from "../lib/connection-save";
import {
  parsePostgresConnectionString,
  buildPostgresConnectionString,
} from "../utils/postgres-connection-string";
import {
  parseMySQLConnectionString,
  buildMySQLConnectionString,
} from "../utils/mysql-connection-string";
import ConnectionWritersPanel from "./ConnectionWritersPanel";
import HeadersFieldEditor, { type HttpHeaderEntry } from "./HeadersFieldEditor";

/** Set a value at a dot-separated path inside a nested object, creating intermediate objects as needed. */
function setNested(obj: Record<string, any>, path: string, value: any) {
  const keys = path.split(".");
  let curr = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    if (!curr[keys[i]] || typeof curr[keys[i]] !== "object") curr[keys[i]] = {};
    curr = curr[keys[i]];
  }
  curr[keys[keys.length - 1]] = value;
}

/** Resolve a dot-separated path on a potentially nested object. */
function getNested(obj: Record<string, any> | undefined, path: string): any {
  if (!obj) return undefined;
  return path.split(".").reduce((acc: any, key) => acc?.[key], obj);
}

/** How the type picker groups engines; anything else is "Other". */
const TYPE_GROUPS: Array<[string, string[]]> = [
  [
    "Warehouses",
    ["bigquery", "clickhouse", "redshift", "trino", "duckdb-iceberg"],
  ],
  [
    "Databases",
    ["postgresql", "cloudsql-postgres", "mysql", "mongodb", "mssql", "sqlite"],
  ],
  ["Cloudflare", ["cloudflare-d1", "cloudflare-kv"]],
];

/** The engines matching `search`, grouped in picker order, empty groups out. */
function groupTypes<T extends { type: string; displayName?: string }>(
  types: T[],
  search: string,
): Array<[string, T[]]> {
  const q = search.trim().toLowerCase();
  const matches = types.filter(
    t =>
      !q ||
      t.type.toLowerCase().includes(q) ||
      (t.displayName ?? "").toLowerCase().includes(q),
  );
  const known = new Set(TYPE_GROUPS.flatMap(([, list]) => list));
  const groups: Array<[string, T[]]> = TYPE_GROUPS.map(([group, list]) => [
    group,
    list
      .map(type => matches.find(t => t.type === type))
      .filter((t): t is T => Boolean(t)),
  ]);
  groups.push(["Other", matches.filter(t => !known.has(t.type))]);
  return groups.filter(([, list]) => list.length > 0);
}

interface CreateDatabaseDialogProps {
  open: boolean;
  onClose: () => void;
  onSuccess: () => void;
  databaseId?: string;
}

const CreateDatabaseDialog: React.FC<CreateDatabaseDialogProps> = ({
  open,
  onClose,
  onSuccess,
  databaseId,
}) => {
  const { currentWorkspace } = useWorkspace();
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [step, setStep] = useState<"select" | "configure">("select");
  // Editing a saved connection: its settings, and who may write through it.
  const [tab, setTab] = useState<"connection" | "access">("connection");
  const [typeSearch, setTypeSearch] = useState("");

  // Password visibility state (keyed by field name)
  const [showPassword, setShowPassword] = useState<Record<string, boolean>>({});

  // Test connection state
  const [testingConnection, setTestingConnection] = useState(false);
  const [testResult, setTestResult] = useState<{
    success: boolean;
    error?: string;
  } | null>(null);

  // Save flow: Save/Create runs a connection test first (savePhase drives the
  // button label). If the test fails, we hold the attempted values and open a
  // modal offering "Edit connection string" vs "Save anyways".
  const [savePhase, setSavePhase] = useState<"idle" | "testing" | "saving">(
    "idle",
  );
  const [failedTest, setFailedTest] = useState<{
    open: boolean;
    values: FormValues | null;
    error?: string;
  }>({ open: false, values: null });

  // Local connection (Mako Agent) state. Local addresses are detected from
  // the form values and routed through the agent automatically — no toggle.
  const isEditingLocal = isLocalConnectionId(databaseId);
  const isDesktop = isMakoDesktop();
  const agentStatus = useLocalAgentStore(s => s.status);
  const ensureAgentChecked = useLocalAgentStore(s => s.ensureChecked);
  const checkAgent = useLocalAgentStore(s => s.checkAgent);

  const agentOfflineMessage = isDesktop
    ? "The Mako Agent isn't reachable on this machine. Try restarting Mako Desktop."
    : "This database is on your local network, which Mako Cloud can't reach. Install Mako Desktop or run the Mako Agent on this machine, then try again.";

  // Ref to prevent infinite loops in two-way binding
  const isUpdatingFromConnectionString = useRef(false);
  const isUpdatingFromFields = useRef(false);

  type FormValues = {
    name: string;
    type: string;
    connection: Record<string, any>;
  };

  const {
    register,
    control,
    handleSubmit,
    reset,
    setValue,
    watch,
    formState: { errors },
  } = useForm<FormValues>({
    defaultValues: { name: "", type: "", connection: {} },
    mode: "onSubmit",
    reValidateMode: "onChange",
  });

  const fetchTypes = useDatabaseCatalogStore(s => s.fetchTypes);
  const fetchSchema = useDatabaseCatalogStore(s => s.fetchSchema);
  const dbTypes = useDatabaseCatalogStore(s => s.types);
  const schemas = useDatabaseCatalogStore(s => s.schemas);
  const testConnection = useSchemaStore(s => s.testConnection);
  const fetchDatabase = useSchemaStore(s => s.fetchDatabase);
  const saveDatabase = useSchemaStore(s => s.saveDatabase);

  // Toggle password visibility for a field
  const togglePasswordVisibility = useCallback((fieldName: string) => {
    setShowPassword(prev => ({ ...prev, [fieldName]: !prev[fieldName] }));
  }, []);

  // Test connection without saving
  const handleTestConnection = useCallback(async () => {
    if (!currentWorkspace) return;

    const values = watch();
    if (!values.type) {
      setTestResult({ success: false, error: "Database type is required" });
      return;
    }

    setTestingConnection(true);
    setTestResult(null);

    const looksLocal = connectionLooksLocal(values.connection);
    // Existing connections keep their home (cloud or agent); new connections
    // are routed by address detection.
    const local = isEditingLocal || (!databaseId && looksLocal);

    try {
      if (local) {
        // Fresh probe: the agent may have been started since the last check.
        const status = await checkAgent();
        if (status !== "online") {
          setTestResult({ success: false, error: agentOfflineMessage });
          return;
        }
      }

      const res = await testConnection(
        currentWorkspace.id,
        {
          type: values.type,
          connection: values.connection,
          connectionId: local ? undefined : (databaseId ?? undefined),
        },
        { local },
      );

      if (!res.success && !local && looksLocal) {
        // Editing a cloud connection pointed at a local address: the cloud
        // server can never reach it, so explain instead of surfacing a bare
        // ECONNREFUSED.
        setTestResult({
          success: false,
          error: `${res.error || "Connection failed"} — this address points at your local network, which Mako Cloud can't reach. Create a new connection instead; local addresses connect through the Mako Agent automatically.`,
        });
        return;
      }

      setTestResult(res);
    } catch (err) {
      setTestResult({
        success: false,
        error: err instanceof Error ? err.message : "Connection test failed",
      });
    } finally {
      setTestingConnection(false);
    }
  }, [
    currentWorkspace,
    watch,
    testConnection,
    isEditingLocal,
    databaseId,
    checkAgent,
    agentOfflineMessage,
  ]);

  // Watch PostgreSQL fields for two-way binding
  const watchedConnection = watch("connection");
  const watchedType = watch("type");

  // Detect local addresses (localhost, 127.0.0.1, private LAN ranges, ...)
  // to drive routing and the web-only informational banner.
  const looksLocal = useMemo(
    () => connectionLooksLocal(watchedConnection),
    [watchedConnection],
  );

  // Probe the agent as soon as a local address is detected so the banner and
  // routing reflect reality (cheap no-op while a probe is already in flight).
  useEffect(() => {
    if (looksLocal) {
      checkAgent().catch(() => undefined);
    }
  }, [looksLocal, checkAgent]);

  const supportsConnectionStringType =
    watchedType === "postgresql" ||
    watchedType === "redshift" ||
    watchedType === "mysql";

  // Two-way binding: Connection string -> Individual fields (PostgreSQL/MySQL)
  useEffect(() => {
    if (!supportsConnectionStringType) return;
    if (isUpdatingFromFields.current) return;
    if (!watchedConnection?.connectionString) return;

    const parsed =
      watchedType === "postgresql" || watchedType === "redshift"
        ? parsePostgresConnectionString(watchedConnection.connectionString)
        : parseMySQLConnectionString(watchedConnection.connectionString);
    if (!parsed) return;

    isUpdatingFromConnectionString.current = true;

    // Update individual fields from parsed connection string
    if (parsed.host !== undefined && parsed.host !== watchedConnection.host) {
      setValue("connection.host", parsed.host);
    }
    if (parsed.port !== undefined && parsed.port !== watchedConnection.port) {
      setValue("connection.port", parsed.port);
    }
    if (
      parsed.database !== undefined &&
      parsed.database !== watchedConnection.database
    ) {
      setValue("connection.database", parsed.database);
    }
    if (
      parsed.username !== undefined &&
      parsed.username !== watchedConnection.username
    ) {
      setValue("connection.username", parsed.username);
    }
    if (
      parsed.password !== undefined &&
      parsed.password !== watchedConnection.password
    ) {
      setValue("connection.password", parsed.password);
    }
    if (parsed.ssl !== undefined && parsed.ssl !== watchedConnection.ssl) {
      setValue("connection.ssl", parsed.ssl);
    }

    // Reset flag after a tick to allow re-triggering
    setTimeout(() => {
      isUpdatingFromConnectionString.current = false;
    }, 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    supportsConnectionStringType,
    watchedType,
    watchedConnection?.connectionString,
    setValue,
  ]);

  // Two-way binding: Individual fields -> Connection string (PostgreSQL/MySQL)
  useEffect(() => {
    if (!supportsConnectionStringType) return;
    if (isUpdatingFromConnectionString.current) return;
    if (!watchedConnection?.use_connection_string) return;

    // Only build if we have at least a host
    if (!watchedConnection.host) return;

    isUpdatingFromFields.current = true;

    const builtString =
      watchedType === "postgresql" || watchedType === "redshift"
        ? buildPostgresConnectionString({
            host: watchedConnection.host,
            port: watchedConnection.port,
            database: watchedConnection.database,
            username: watchedConnection.username,
            password: watchedConnection.password,
            ssl: watchedConnection.ssl,
          })
        : buildMySQLConnectionString({
            host: watchedConnection.host,
            port: watchedConnection.port,
            database: watchedConnection.database,
            username: watchedConnection.username,
            password: watchedConnection.password,
            ssl: watchedConnection.ssl,
          });

    if (builtString && builtString !== watchedConnection.connectionString) {
      setValue("connection.connectionString", builtString);
    }

    setTimeout(() => {
      isUpdatingFromFields.current = false;
    }, 0);
  }, [
    supportsConnectionStringType,
    watchedType,
    watchedConnection?.use_connection_string,
    watchedConnection?.host,
    watchedConnection?.port,
    watchedConnection?.database,
    watchedConnection?.username,
    watchedConnection?.password,
    watchedConnection?.ssl,
    watchedConnection?.connectionString,
    setValue,
  ]);

  // Reset or fetch data when dialog opens
  useEffect(() => {
    if (!open) return;

    if (databaseId && currentWorkspace) {
      // Edit mode: fetch existing database
      setLoading(true);
      setStep("configure"); // Skip type selection

      fetchDatabase(currentWorkspace.id, databaseId)
        .then(async db => {
          if (db) {
            const typedDb = db as {
              name: string;
              type: string;
              connection?: Record<string, unknown>;
            };
            // Ensure schema is loaded
            if (!schemas[typedDb.type]) {
              await fetchSchema(typedDb.type);
            }

            const rawConn = (typedDb.connection || {}) as Record<
              string,
              unknown
            >;
            const nextConnection: Record<string, unknown> = { ...rawConn };
            const rawHeaders = rawConn.httpHeaders;
            if (
              rawHeaders &&
              typeof rawHeaders === "object" &&
              !Array.isArray(rawHeaders)
            ) {
              nextConnection.httpHeaders = Object.entries(
                rawHeaders as Record<string, unknown>,
              )
                .filter(([, v]) => typeof v === "string")
                .map(([name, value]) => ({
                  name,
                  value: value as string,
                  secret: true,
                }));
            }

            const hasHttpHeaders =
              Array.isArray(nextConnection.httpHeaders) &&
              nextConnection.httpHeaders.length > 0;
            const legacyId =
              typeof rawConn.cf_access_client_id === "string"
                ? rawConn.cf_access_client_id
                : "";
            const legacySecret =
              typeof rawConn.cf_access_client_secret === "string"
                ? rawConn.cf_access_client_secret
                : "";

            if (!hasHttpHeaders && (legacyId || legacySecret)) {
              const synthesized: HttpHeaderEntry[] = [];
              if (legacyId) {
                synthesized.push({
                  name: "CF-Access-Client-Id",
                  value: legacyId,
                  secret: false,
                });
              }
              if (legacySecret) {
                synthesized.push({
                  name: "CF-Access-Client-Secret",
                  value: legacySecret,
                  secret: true,
                });
              }
              nextConnection.httpHeaders = synthesized;
              delete nextConnection.cf_access_client_id;
              delete nextConnection.cf_access_client_secret;
            }

            reset({
              name: typedDb.name,
              type: typedDb.type,
              connection: nextConnection,
            });
          }
        })
        .catch(err => {
          console.error("Failed to fetch database details:", err);
          setError("Failed to load database details");
        })
        .finally(() => {
          setLoading(false);
        });
    } else {
      // Create mode: reset form
      reset({ name: "", type: "", connection: {} });
      setStep("select");
      setError(null);
    }

    // Detect the Mako Local Agent early so local-address routing and the
    // web banner are ready by the time the user fills in the form.
    ensureAgentChecked().catch(() => undefined);
  }, [
    open,
    databaseId,
    currentWorkspace,
    reset,
    fetchSchema,
    schemas,
    fetchDatabase,
    ensureAgentChecked,
  ]);

  const handleClose = () => {
    reset({ name: "", type: "", connection: {} });
    setError(null);
    setStep("select");
    setShowPassword({});
    setTestResult(null);
    setSavePhase("idle");
    setFailedTest({ open: false, values: null });
    setTab("connection");
    setTypeSearch("");
    onClose();
  };

  // Save a connection, optionally verifying reachability first. For local
  // (Mako Agent) connections we test via the agent then save; for cloud
  // connections the API tests-before-save in one call (verifyBeforeSave) so
  // lastConnectedAt stays authoritative. `verify: false` is the "Save anyways"
  // escape hatch and never reports the connection as verified.
  const persistConnection = useCallback(
    async (
      values: FormValues,
      { verify }: { verify: boolean },
    ): Promise<PersistOutcome> => {
      if (!currentWorkspace) return { outcome: "error", error: "No workspace" };

      const local =
        isEditingLocal ||
        (!databaseId && connectionLooksLocal(values.connection));

      if (local) {
        const status = await checkAgent();
        if (status !== "online") {
          return { outcome: "error", error: agentOfflineMessage };
        }
        if (verify) {
          setSavePhase("testing");
          const test = await testConnection(
            currentWorkspace.id,
            { type: values.type, connection: values.connection },
            { local: true },
          );
          if (!test.success) {
            return { outcome: "test_failed", error: test.error };
          }
        }
        setSavePhase("saving");
        const res = await saveDatabase(
          currentWorkspace.id,
          values,
          databaseId,
          {
            local: true,
          },
        );
        if (!res.success) return { outcome: "error", error: res.error };
        return {
          outcome: "saved",
          verified: verify,
          data: res.data as { _id?: string } | undefined,
        };
      }

      // Cloud: the API verifies-before-save when verifyBeforeSave is true.
      setSavePhase(verify ? "testing" : "saving");
      const res = await saveDatabase(currentWorkspace.id, values, databaseId, {
        verifyBeforeSave: verify,
      });
      return interpretCloudSaveResponse(res);
    },
    [
      currentWorkspace,
      isEditingLocal,
      databaseId,
      checkAgent,
      agentOfflineMessage,
      testConnection,
      saveDatabase,
    ],
  );

  // Fire analytics after a successful save. `database_connection_created` means
  // "config saved"; `database_connection_verified` is the activation signal and
  // only fires when connectivity was actually confirmed. Updates fire neither.
  const emitConnectionEvents = (
    values: FormValues,
    verified: boolean,
    id?: string,
  ) => {
    if (databaseId) return;
    trackEvent("database_connection_created", {
      connection_type: values.type,
      connection_id: id,
    });
    if (verified) {
      trackEvent("database_connection_verified", {
        connection_type: values.type,
        connection_id: id,
      });
    }
  };

  const onSubmit = async (values: FormValues) => {
    if (!currentWorkspace) {
      setError("No workspace selected");
      return;
    }
    setLoading(true);
    setError(null);
    setTestResult(null);
    try {
      const result = await persistConnection(values, { verify: true });
      if (result.outcome === "test_failed") {
        setFailedTest({ open: true, values, error: result.error });
        return;
      }
      if (result.outcome === "error") {
        throw new Error(result.error || "Failed to save database");
      }
      emitConnectionEvents(values, result.verified, result.data?._id);
      onSuccess();
      handleClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unknown error occurred");
    } finally {
      setSavePhase("idle");
      setLoading(false);
    }
  };

  // "Edit connection string": dismiss the modal, keep the form values intact.
  const handleEditConnection = () => {
    setFailedTest(prev => ({ ...prev, open: false }));
  };

  // "Save anyways": persist the unverified connection. Never marks it verified,
  // so it does not count as activation.
  const handleSaveAnyways = async () => {
    const values = failedTest.values;
    if (!values) return;
    setFailedTest(prev => ({ ...prev, open: false }));
    setLoading(true);
    setError(null);
    try {
      const result = await persistConnection(values, { verify: false });
      if (result.outcome === "error") {
        throw new Error(result.error || "Failed to save database");
      }
      if (result.outcome === "saved") {
        emitConnectionEvents(values, false, result.data?._id);
        onSuccess();
        handleClose();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unknown error occurred");
    } finally {
      setSavePhase("idle");
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) {
      fetchTypes(true).catch(() => undefined);
    }
  }, [fetchTypes, open]);

  const selectedType = watch("type");
  const selectedTypeInfo = (dbTypes || []).find(t => t.type === selectedType);
  // Who may write lives with the saved connection; a local one is the
  // Mako Agent's, outside Mako Cloud.
  const showAccessTab = Boolean(databaseId) && !isEditingLocal;

  const handleTypeChange = async (newType: string) => {
    setValue("type", newType, { shouldValidate: true, shouldDirty: true });
    // Always fetch schema if not cached or if cached schema has no fields (failed previous request)
    const cachedSchema = schemas[newType];
    const schema =
      cachedSchema?.fields?.length > 0
        ? cachedSchema
        : await fetchSchema(newType, true);
    const defaults: Record<string, any> = {};
    if (schema?.fields) {
      schema.fields.forEach(f => {
        const val =
          f.default !== undefined
            ? f.default
            : f.type === "boolean"
              ? false
              : f.type === "headers"
                ? []
                : "";
        setNested(defaults, f.name, val);
      });
    }
    reset(prev => ({ ...prev, type: newType, connection: defaults }));
    setStep("configure");
  };

  const handleBack = () => {
    // If editing, back shouldn't go to type selection (usually)
    // But if we want to allow changing type (which is weird for editing), we could.
    // Typically changing type of an existing database is not supported easily.
    // So we might want to hide the back button in edit mode.
    if (databaseId) {
      handleClose(); // Or just close?
      return;
    }
    setStep("select");
    setError(null);
  };

  return (
    <>
      <Dialog open={open} onClose={handleClose} maxWidth="sm" fullWidth>
        {step === "select" ? (
          <>
            <DialogTitle sx={{ pb: 1 }}>New connection</DialogTitle>
            <DialogContent>
              <TextField
                autoFocus
                fullWidth
                size="small"
                placeholder="Search databases"
                value={typeSearch}
                onChange={e => setTypeSearch(e.target.value)}
                sx={{ mt: 0.5, mb: 2 }}
                slotProps={{
                  input: {
                    startAdornment: (
                      <InputAdornment position="start">
                        <SearchIcon fontSize="small" />
                      </InputAdornment>
                    ),
                  },
                }}
              />
              {groupTypes(dbTypes || [], typeSearch).map(([group, types]) => (
                <Box key={group} sx={{ mb: 2 }}>
                  <Typography
                    variant="caption"
                    sx={{ color: "text.secondary", display: "block", mb: 1 }}
                  >
                    {group}
                  </Typography>
                  <Box
                    sx={{
                      display: "grid",
                      gridTemplateColumns: {
                        xs: "repeat(2, 1fr)",
                        sm: "repeat(3, 1fr)",
                      },
                      gap: 1,
                    }}
                  >
                    {types.map(t => (
                      <Card
                        key={t.type}
                        variant="outlined"
                        sx={{
                          borderRadius: 1.5,
                          transition: "border-color 120ms",
                          "&:hover": { borderColor: "primary.main" },
                        }}
                      >
                        <CardActionArea
                          onClick={() => handleTypeChange(t.type)}
                          sx={{
                            px: 1.5,
                            py: 1.25,
                            display: "flex",
                            justifyContent: "flex-start",
                            gap: 1.25,
                          }}
                        >
                          <Avatar
                            src={t.iconUrl}
                            alt=""
                            variant="square"
                            sx={{
                              width: 24,
                              height: 24,
                              bgcolor: "transparent",
                              color: "text.secondary",
                              fontSize: 13,
                              "& .MuiAvatar-img": { objectFit: "contain" },
                            }}
                          >
                            {t.displayName?.[0]}
                          </Avatar>
                          <Typography variant="body2" noWrap>
                            {t.displayName || t.type}
                          </Typography>
                        </CardActionArea>
                      </Card>
                    ))}
                  </Box>
                </Box>
              ))}
              {groupTypes(dbTypes || [], typeSearch).length === 0 && (
                <Typography
                  variant="body2"
                  sx={{ color: "text.secondary", py: 3, textAlign: "center" }}
                >
                  No database matches "{typeSearch}".
                </Typography>
              )}
            </DialogContent>
            <DialogActions>
              <Button onClick={handleClose}>Cancel</Button>
            </DialogActions>
          </>
        ) : (
          <>
            <DialogTitle
              sx={{
                display: "flex",
                alignItems: "center",
                gap: 1,
                pb: showAccessTab ? 0.5 : 0,
              }}
            >
              {!databaseId && (
                <IconButton
                  aria-label="Back"
                  onClick={handleBack}
                  size="small"
                  edge="start"
                >
                  <ArrowBackIcon />
                </IconButton>
              )}
              {selectedTypeInfo?.iconUrl && (
                <Avatar
                  src={selectedTypeInfo.iconUrl}
                  alt=""
                  variant="square"
                  sx={{
                    width: 22,
                    height: 22,
                    bgcolor: "transparent",
                    "& .MuiAvatar-img": { objectFit: "contain" },
                  }}
                />
              )}
              <Box component="span" sx={{ flex: 1, minWidth: 0 }}>
                {databaseId
                  ? watch("name") || "Connection"
                  : `New ${selectedTypeInfo?.displayName ?? "connection"}`}
              </Box>
            </DialogTitle>
            {showAccessTab && (
              <Tabs
                value={tab}
                onChange={(_, value) => setTab(value)}
                sx={{
                  px: 3,
                  minHeight: 40,
                  borderBottom: 1,
                  borderColor: "divider",
                  "& .MuiTab-root": { minHeight: 40, textTransform: "none" },
                }}
              >
                <Tab value="connection" label="Connection" />
                <Tab value="access" label="Access" />
              </Tabs>
            )}
            {tab === "access" && databaseId ? (
              <>
                <DialogContent>
                  <ConnectionWritersPanel
                    connectionId={databaseId}
                    connectionName={watch("name") || "this connection"}
                  />
                </DialogContent>
                <DialogActions sx={{ px: 3, pb: 2 }}>
                  <Button onClick={handleClose}>Done</Button>
                </DialogActions>
              </>
            ) : (
              <>
                <DialogContent>
                  <Box
                    component="form"
                    autoComplete="off"
                    data-form-type="other"
                    data-lpignore="true"
                    data-1p-ignore
                    sx={{ pt: 1 }}
                    onSubmit={e => e.preventDefault()}
                  >
                    {error && (
                      <Alert severity="error" sx={{ mb: 2 }}>
                        {error}
                      </Alert>
                    )}

                    <TextField
                      fullWidth
                      label="Name"
                      {...register("name", { required: "Name is required" })}
                      margin="normal"
                      required
                      placeholder="My Database"
                      error={Boolean(errors.name)}
                      helperText={errors.name?.message as string}
                      autoComplete="off"
                    />

                    {/* Local-address banner: web only. Inside Mako Desktop the
                  agent is bundled and routing is automatic, so nothing is
                  shown. */}
                    {!isDesktop && looksLocal && (
                      <Alert
                        severity={
                          databaseId && !isEditingLocal
                            ? "warning"
                            : agentStatus === "online"
                              ? "info"
                              : "warning"
                        }
                        sx={{ mt: 2 }}
                      >
                        {databaseId && !isEditingLocal
                          ? "This address points at your local network, which Mako Cloud can't reach. Create a new connection instead — local addresses connect through the Mako Agent automatically."
                          : agentStatus === "online"
                            ? "Local database detected. It will connect through the Mako Agent on this machine — credentials stay local and are never sent to Mako Cloud."
                            : "Local database detected, which Mako Cloud can't reach. Install Mako Desktop or run the Mako Agent on this machine to connect."}
                      </Alert>
                    )}

                    {/* Hidden input to register 'type' as required for validation */}
                    <input
                      type="hidden"
                      {...register("type", {
                        required: "Database type is required",
                      })}
                    />

                    {/* Dynamic schema-driven form */}
                    {loading ? (
                      <Box
                        sx={{ display: "flex", justifyContent: "center", p: 4 }}
                      >
                        <CircularProgress />
                      </Box>
                    ) : (
                      selectedType &&
                      schemas[selectedType]?.fields &&
                      (() => {
                        const allFields = schemas[selectedType].fields;
                        const primaryFields = allFields.filter(
                          f => !f.advanced,
                        );
                        const advancedFields = allFields.filter(
                          f => f.advanced,
                        );

                        const advancedGroups = advancedFields.reduce<
                          Record<string, typeof advancedFields>
                        >((acc, f) => {
                          const g = f.group || "Advanced";
                          (acc[g] ||= []).push(f);
                          return acc;
                        }, {});

                        const isFieldVisible = (
                          field: (typeof allFields)[number],
                        ) => {
                          if (!field.visibleWhen) return true;
                          const val = getNested(
                            watchedConnection,
                            field.visibleWhen.field,
                          );
                          return val === field.visibleWhen.equals;
                        };

                        const renderField = (
                          field: (typeof allFields)[number],
                        ) => {
                          if (!isFieldVisible(field)) return null;

                          const fieldName =
                            `connection.${field.name}` as `connection.${string}`;
                          const requiredRule = field.required
                            ? { required: `${field.label} is required` }
                            : {};
                          const fieldError =
                            (getNested(errors, fieldName)?.message as string) ||
                            undefined;

                          switch (field.type) {
                            case "boolean":
                              return (
                                <FormControl
                                  key={field.name}
                                  fullWidth
                                  margin="normal"
                                >
                                  <Box
                                    sx={{
                                      display: "flex",
                                      alignItems: "center",
                                    }}
                                  >
                                    <Typography sx={{ mr: 2 }}>
                                      {field.label}
                                    </Typography>
                                    <Controller
                                      control={control}
                                      name={fieldName}
                                      rules={requiredRule}
                                      render={({
                                        field: ctrlField,
                                        fieldState,
                                      }) => (
                                        <input
                                          type="checkbox"
                                          checked={Boolean(ctrlField.value)}
                                          onChange={e =>
                                            ctrlField.onChange(e.target.checked)
                                          }
                                          aria-invalid={
                                            fieldState.error ? "true" : "false"
                                          }
                                        />
                                      )}
                                    />
                                  </Box>
                                  {fieldError ? (
                                    <Typography variant="caption" color="error">
                                      {fieldError}
                                    </Typography>
                                  ) : (
                                    field.helperText && (
                                      <Typography
                                        variant="caption"
                                        sx={{
                                          color: "text.secondary",
                                        }}
                                      >
                                        {field.helperText}
                                      </Typography>
                                    )
                                  )}
                                </FormControl>
                              );
                            case "textarea":
                              return (
                                <TextField
                                  key={field.name}
                                  fullWidth
                                  label={field.label}
                                  margin="normal"
                                  placeholder={field.placeholder}
                                  multiline
                                  rows={field.rows || 3}
                                  {...register(fieldName, requiredRule)}
                                  error={Boolean(fieldError)}
                                  helperText={fieldError ?? field.helperText}
                                  autoComplete="off"
                                />
                              );
                            case "password":
                              return (
                                <TextField
                                  key={field.name}
                                  fullWidth
                                  type={
                                    showPassword[field.name]
                                      ? "text"
                                      : "password"
                                  }
                                  label={field.label}
                                  margin="normal"
                                  placeholder={field.placeholder}
                                  {...register(fieldName, requiredRule)}
                                  error={Boolean(fieldError)}
                                  helperText={fieldError ?? field.helperText}
                                  autoComplete="off"
                                  slotProps={{
                                    input: {
                                      endAdornment: (
                                        <InputAdornment position="end">
                                          <IconButton
                                            aria-label={
                                              showPassword[field.name]
                                                ? "Hide password"
                                                : "Show password"
                                            }
                                            onClick={() =>
                                              togglePasswordVisibility(
                                                field.name,
                                              )
                                            }
                                            edge="end"
                                            size="small"
                                          >
                                            {showPassword[field.name] ? (
                                              <VisibilityOff fontSize="small" />
                                            ) : (
                                              <Visibility fontSize="small" />
                                            )}
                                          </IconButton>
                                        </InputAdornment>
                                      ),
                                    },
                                    htmlInput: {
                                      "data-1p-ignore": true,
                                      "data-lpignore": "true",
                                      "data-form-type": "other",
                                    },
                                  }}
                                />
                              );
                            case "number":
                              return (
                                <TextField
                                  key={field.name}
                                  fullWidth
                                  type="number"
                                  label={field.label}
                                  margin="normal"
                                  placeholder={field.placeholder}
                                  {...register(fieldName, {
                                    ...requiredRule,
                                    valueAsNumber: true,
                                  })}
                                  error={Boolean(fieldError)}
                                  helperText={fieldError ?? field.helperText}
                                  autoComplete="off"
                                />
                              );
                            case "select":
                              return (
                                <FormControl
                                  key={field.name}
                                  fullWidth
                                  margin="normal"
                                  required={field.required}
                                  error={Boolean(fieldError)}
                                >
                                  <InputLabel>{field.label}</InputLabel>
                                  <Controller
                                    control={control}
                                    name={fieldName}
                                    rules={requiredRule}
                                    render={({ field: ctrlField }) => (
                                      <Select
                                        label={field.label}
                                        value={ctrlField.value ?? ""}
                                        onChange={e =>
                                          ctrlField.onChange(
                                            String(e.target.value),
                                          )
                                        }
                                      >
                                        {(field.options || []).map(opt => (
                                          <MenuItem
                                            key={opt.value}
                                            value={opt.value}
                                          >
                                            {opt.label}
                                          </MenuItem>
                                        ))}
                                      </Select>
                                    )}
                                  />
                                  {fieldError ? (
                                    <Typography variant="caption" color="error">
                                      {fieldError}
                                    </Typography>
                                  ) : (
                                    field.helperText && (
                                      <Typography
                                        variant="caption"
                                        sx={{
                                          color: "text.secondary",
                                        }}
                                      >
                                        {field.helperText}
                                      </Typography>
                                    )
                                  )}
                                </FormControl>
                              );
                            case "headers":
                              return (
                                <Controller
                                  key={field.name}
                                  control={control}
                                  name={fieldName}
                                  rules={requiredRule}
                                  render={({ field: ctrlField }) => (
                                    <HeadersFieldEditor
                                      value={
                                        Array.isArray(ctrlField.value)
                                          ? (ctrlField.value as HttpHeaderEntry[])
                                          : []
                                      }
                                      onChange={ctrlField.onChange}
                                      label={field.label}
                                      helperText={field.helperText}
                                      error={fieldError}
                                    />
                                  )}
                                />
                              );
                            case "string":
                            default:
                              return (
                                <TextField
                                  key={field.name}
                                  fullWidth
                                  label={field.label}
                                  margin="normal"
                                  placeholder={field.placeholder}
                                  {...register(fieldName, requiredRule)}
                                  error={Boolean(fieldError)}
                                  helperText={fieldError ?? field.helperText}
                                  autoComplete="off"
                                  slotProps={
                                    field.name === "username"
                                      ? {
                                          htmlInput: {
                                            "data-1p-ignore": true,
                                            "data-lpignore": "true",
                                            "data-form-type": "other",
                                          },
                                        }
                                      : undefined
                                  }
                                />
                              );
                          }
                        };

                        return (
                          <>
                            {primaryFields.map(renderField)}
                            {Object.entries(advancedGroups).map(
                              ([group, fields]) => (
                                <Accordion
                                  key={group}
                                  disableGutters
                                  elevation={0}
                                  sx={{
                                    mt: 2,
                                    border: 1,
                                    borderColor: "divider",
                                    borderRadius: 1,
                                    "&::before": { display: "none" },
                                  }}
                                >
                                  <AccordionSummary
                                    expandIcon={<ExpandMoreIcon />}
                                  >
                                    <Typography variant="subtitle2">
                                      {group}
                                    </Typography>
                                  </AccordionSummary>
                                  <AccordionDetails sx={{ pt: 0 }}>
                                    {fields.map(renderField)}
                                  </AccordionDetails>
                                </Accordion>
                              ),
                            )}
                          </>
                        );
                      })()
                    )}
                  </Box>
                </DialogContent>
                <DialogActions
                  sx={{
                    flexDirection: "column",
                    alignItems: "stretch",
                    gap: 1,
                    px: 3,
                    pb: 2,
                  }}
                >
                  {/* Saving tested the connection and it failed: say so here,
                and let the user fix it or keep it unverified. */}
                  {failedTest.open && (
                    <Alert
                      severity="warning"
                      sx={{ width: "100%" }}
                      action={
                        <Box sx={{ display: "flex", gap: 1 }}>
                          <Button
                            size="small"
                            color="inherit"
                            onClick={handleEditConnection}
                          >
                            Edit
                          </Button>
                          <Button
                            size="small"
                            color="inherit"
                            disabled={loading}
                            onClick={() => void handleSaveAnyways()}
                          >
                            Save anyway
                          </Button>
                        </Box>
                      }
                    >
                      Mako couldn&apos;t connect, so it isn&apos;t saved yet.
                      {failedTest.error ? ` ${failedTest.error}` : ""}
                    </Alert>
                  )}

                  {/* Test connection result */}
                  {testResult && !failedTest.open && (
                    <Alert
                      severity={testResult.success ? "success" : "error"}
                      icon={
                        testResult.success ? (
                          <CheckCircleIcon fontSize="inherit" />
                        ) : (
                          <ErrorIcon fontSize="inherit" />
                        )
                      }
                      sx={{ width: "100%" }}
                    >
                      {testResult.success
                        ? "Connection successful!"
                        : testResult.error || "Connection failed"}
                    </Alert>
                  )}

                  {/* Action buttons */}
                  <Box
                    sx={{
                      display: "flex",
                      justifyContent: "flex-end",
                      gap: 1,
                      width: "100%",
                    }}
                  >
                    <Button onClick={handleClose} disabled={loading}>
                      Cancel
                    </Button>
                    <Button
                      onClick={handleTestConnection}
                      disabled={loading || testingConnection}
                      variant="outlined"
                      startIcon={
                        testingConnection ? (
                          <CircularProgress size={16} />
                        ) : null
                      }
                    >
                      {testingConnection ? "Testing…" : "Test connection"}
                    </Button>
                    <Button
                      onClick={handleSubmit(onSubmit)}
                      variant="contained"
                      disabled={loading}
                      startIcon={
                        loading ? <CircularProgress size={16} /> : null
                      }
                    >
                      {loading
                        ? savePhase === "testing"
                          ? "Testing connection…"
                          : "Saving…"
                        : databaseId
                          ? "Save"
                          : "Create connection"}
                    </Button>
                  </Box>
                </DialogActions>
              </>
            )}
          </>
        )}
      </Dialog>
    </>
  );
};

export default CreateDatabaseDialog;
