import React, { useState } from "react";
import {
  Box,
  Button,
  IconButton,
  InputAdornment,
  Stack,
  TextField,
  Tooltip,
  Typography,
} from "@mui/material";
import AddIcon from "@mui/icons-material/Add";
import DeleteOutlinedIcon from "@mui/icons-material/DeleteOutlined";
import LockIcon from "@mui/icons-material/Lock";
import LockOpenIcon from "@mui/icons-material/LockOpen";
import Visibility from "@mui/icons-material/Visibility";
import VisibilityOff from "@mui/icons-material/VisibilityOff";

export const SECRET_KEPT = "__mako_secret_kept__";

export interface HttpHeaderEntry {
  name: string;
  value: string;
  secret?: boolean;
}

export interface HeadersFieldEditorProps {
  value?: HttpHeaderEntry[];
  onChange: (value: HttpHeaderEntry[]) => void;
  label?: string;
  helperText?: string;
  error?: string;
}

const HeadersFieldEditor: React.FC<HeadersFieldEditorProps> = ({
  value,
  onChange,
  label,
  helperText,
  error,
}) => {
  const entries: HttpHeaderEntry[] = Array.isArray(value) ? value : [];
  const [revealed, setRevealed] = useState<Record<number, boolean>>({});

  const updateRow = (index: number, patch: Partial<HttpHeaderEntry>) => {
    const next = entries.map((entry, i) =>
      i === index ? { ...entry, ...patch } : entry,
    );
    onChange(next);
  };

  const removeRow = (index: number) => {
    onChange(entries.filter((_, i) => i !== index));
    setRevealed(prev => {
      const next: Record<number, boolean> = {};
      for (const [k, v] of Object.entries(prev)) {
        const idx = Number(k);
        if (idx < index) next[idx] = v;
        else if (idx > index) next[idx - 1] = v;
      }
      return next;
    });
  };

  const toggleReveal = (index: number) => {
    setRevealed(prev => ({ ...prev, [index]: !prev[index] }));
  };

  const appendPresets = (presets: HttpHeaderEntry[]) => {
    const existingLower = new Set(
      entries.map(e => e.name.trim().toLowerCase()).filter(Boolean),
    );
    const toAdd = presets.filter(
      p => !existingLower.has(p.name.trim().toLowerCase()),
    );
    if (toAdd.length === 0) return;
    onChange([...entries, ...toAdd]);
  };

  const handleAddCloudflareAccess = () => {
    appendPresets([
      { name: "CF-Access-Client-Id", value: "", secret: false },
      { name: "CF-Access-Client-Secret", value: "", secret: true },
    ]);
  };

  const handleAddBearerToken = () => {
    appendPresets([{ name: "Authorization", value: "", secret: true }]);
  };

  const handleAddHeader = () => {
    onChange([...entries, { name: "", value: "", secret: true }]);
  };

  return (
    <Box sx={{ mt: 2, mb: 1 }}>
      {label && (
        <Typography variant="body2" sx={{ fontWeight: 500, mb: 1 }}>
          {label}
        </Typography>
      )}

      <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1, mb: 1.5 }}>
        <Button
          size="small"
          variant="outlined"
          startIcon={<AddIcon fontSize="small" />}
          onClick={handleAddCloudflareAccess}
          sx={{ textTransform: "none" }}
        >
          Cloudflare Access
        </Button>
        <Button
          size="small"
          variant="outlined"
          startIcon={<AddIcon fontSize="small" />}
          onClick={handleAddBearerToken}
          sx={{ textTransform: "none" }}
        >
          Bearer Token
        </Button>
        <Button
          size="small"
          variant="text"
          startIcon={<AddIcon fontSize="small" />}
          onClick={handleAddHeader}
          sx={{ textTransform: "none" }}
        >
          Add header
        </Button>
      </Box>

      {entries.length > 0 && (
        <Stack spacing={1} sx={{ mb: 1 }}>
          {entries.map((entry, index) => {
            const isSecret = entry.secret !== false;
            const isKeptSecret = entry.value === SECRET_KEPT;
            const isVisible = Boolean(revealed[index]) && !isKeptSecret;
            const displayValue = isKeptSecret ? "" : entry.value;
            const isAuthorization =
              entry.name.trim().toLowerCase() === "authorization";
            const valuePlaceholder = isKeptSecret
              ? "Saved (leave blank to keep)"
              : isAuthorization
                ? "Bearer <token>"
                : "Header value";

            return (
              <Box
                key={index}
                sx={{
                  display: "flex",
                  alignItems: "center",
                  gap: 1,
                }}
              >
                <TextField
                  size="small"
                  label="Header name"
                  placeholder="CF-Access-Client-Id"
                  value={entry.name}
                  onChange={e => updateRow(index, { name: e.target.value })}
                  autoComplete="off"
                  sx={{ flex: "0 1 42%", minWidth: 140 }}
                  slotProps={{
                    htmlInput: {
                      "data-1p-ignore": true,
                      "data-lpignore": "true",
                      "data-form-type": "other",
                    },
                  }}
                />
                <TextField
                  size="small"
                  label="Value"
                  placeholder={valuePlaceholder}
                  type={isSecret && !isVisible ? "password" : "text"}
                  value={displayValue}
                  onChange={e => updateRow(index, { value: e.target.value })}
                  autoComplete="off"
                  sx={{ flex: 1, minWidth: 160 }}
                  slotProps={{
                    input: isSecret
                      ? {
                          endAdornment: (
                            <InputAdornment position="end">
                              <IconButton
                                aria-label={
                                  isVisible ? "Hide value" : "Show value"
                                }
                                onClick={() => toggleReveal(index)}
                                disabled={isKeptSecret}
                                edge="end"
                                size="small"
                              >
                                {isVisible ? (
                                  <VisibilityOff fontSize="small" />
                                ) : (
                                  <Visibility fontSize="small" />
                                )}
                              </IconButton>
                            </InputAdornment>
                          ),
                        }
                      : undefined,
                    htmlInput: {
                      "data-1p-ignore": true,
                      "data-lpignore": "true",
                      "data-form-type": "other",
                    },
                  }}
                />
                <Tooltip title="Mark as write-only secret">
                  <IconButton
                    size="small"
                    aria-label="Mark as write-only secret"
                    aria-pressed={isSecret}
                    color={isSecret ? "primary" : "default"}
                    onClick={() => updateRow(index, { secret: !isSecret })}
                  >
                    {isSecret ? (
                      <LockIcon fontSize="small" />
                    ) : (
                      <LockOpenIcon fontSize="small" />
                    )}
                  </IconButton>
                </Tooltip>
                <Tooltip title="Remove header">
                  <IconButton
                    size="small"
                    aria-label="Remove header"
                    onClick={() => removeRow(index)}
                  >
                    <DeleteOutlinedIcon fontSize="small" />
                  </IconButton>
                </Tooltip>
              </Box>
            );
          })}
        </Stack>
      )}

      {error ? (
        <Typography variant="caption" color="error" sx={{ display: "block" }}>
          {error}
        </Typography>
      ) : (
        helperText && (
          <Typography
            variant="caption"
            sx={{ color: "text.secondary", display: "block" }}
          >
            {helperText}
          </Typography>
        )
      )}
    </Box>
  );
};

export default HeadersFieldEditor;
