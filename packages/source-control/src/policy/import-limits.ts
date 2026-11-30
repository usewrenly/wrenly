/** Browser-safe count and byte limits; importing these settings never loads asset processing. */
import { DEFAULT_REVISION_LIMITS, REVISION_LIMITS } from "../revision/contracts";
export const SOURCE_LIMITS = {
  files: DEFAULT_REVISION_LIMITS.files,
  pathCharacters: 512,
  fileBytes: DEFAULT_REVISION_LIMITS.textFileBytes,
  totalBytes: DEFAULT_REVISION_LIMITS.textBytes,
} as const;
export interface SourceImportLimits {
  files: number;
  fileBytes: number;
  totalBytes: number;
  assetFileBytes: number;
  assetBytes: number;
}
export const DEFAULT_IMPORT_LIMITS: SourceImportLimits = {
  ...SOURCE_LIMITS,
  assetFileBytes: DEFAULT_REVISION_LIMITS.assetFileBytes,
  assetBytes: DEFAULT_REVISION_LIMITS.assetBytes,
};
export type ImportLimitPresetId = "default" | "medium" | "large" | "unlimited";
export const IMPORT_LIMIT_PRESETS: Record<
  ImportLimitPresetId,
  {
    id: ImportLimitPresetId;
    label: string;
    description: string;
    limits: SourceImportLimits;
  }
> = {
  default: {
    id: "default",
    label: "Standard (8 MB)",
    description: "1,000 files · 8 MB source · 12 MB assets (Recommended for 2 GB hosts)",
    limits: { ...DEFAULT_IMPORT_LIMITS },
  },
  medium: {
    id: "medium",
    label: "Expanded (32 MB)",
    description: "3,000 files · 32 MB source · 48 MB assets",
    limits: {
      files: 3000,
      fileBytes: 8 * 1024 * 1024,
      totalBytes: 32 * 1024 * 1024,
      assetFileBytes: 16 * 1024 * 1024,
      assetBytes: 48 * 1024 * 1024,
    },
  },
  large: {
    id: "large",
    label: "Large (128 MB)",
    description: "10,000 files · 128 MB source · 128 MB assets",
    limits: {
      files: 10000,
      fileBytes: 16 * 1024 * 1024,
      totalBytes: 128 * 1024 * 1024,
      assetFileBytes: 32 * 1024 * 1024,
      assetBytes: 128 * 1024 * 1024,
    },
  },
  unlimited: {
    id: "unlimited",
    label: "Unlimited",
    description: "Up to 100,000 files · 1 GB source · 1 GB assets (Bound only by host capacity)",
    limits: {
      files: REVISION_LIMITS.files,
      fileBytes: REVISION_LIMITS.textFileBytes,
      totalBytes: REVISION_LIMITS.textBytes,
      assetFileBytes: REVISION_LIMITS.assetFileBytes,
      assetBytes: REVISION_LIMITS.assetBytes,
    },
  },
};

export function resolveImportLimitsPreset(preset: ImportLimitPresetId): SourceImportLimits {
  return { ...IMPORT_LIMIT_PRESETS[preset].limits };
}

