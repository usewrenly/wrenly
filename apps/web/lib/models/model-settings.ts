"use client";
// Reads and persists per-user model execution preferences with bounded safe defaults.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import { z } from "zod";

export type ReasoningEffortChoice =
  | "default"
  | "low"
  | "medium"
  | "high"
  | "xhigh";
export type ServiceTierChoice = "default" | "fast";

export interface UserModelSettings {
  useDefaults: boolean;
  reasoningEffort: ReasoningEffortChoice;
  serviceTier: ServiceTierChoice;
  maxOutputTokens: number | null;
  timeoutSeconds: number | null;
}

export interface ModelSettingsState {
  settings: UserModelSettings;
  defaults: {
    timeoutSeconds: number;
  };
}

export const DEFAULT_MODEL_SETTINGS_STATE: ModelSettingsState = {
  settings: {
    useDefaults: true,
    reasoningEffort: "default",
    serviceTier: "default",
    maxOutputTokens: null,
    timeoutSeconds: null,
  },
  defaults: {
    timeoutSeconds: 300,
  },
};

const SettingsResponseSchema = z.object({
  settings: z.object({
    useDefaults: z.boolean(),
    reasoningEffort: z.enum(["default", "low", "medium", "high", "xhigh"]),
    serviceTier: z.enum(["default", "fast"]),
    maxOutputTokens: z.number().int().nullable(),
    timeoutSeconds: z.number().int().nullable(),
  }),
  defaults: z.object({
    timeoutSeconds: z.number().int().positive(),
  }),
});

export function useModelSettings() {
  return useQuery({
    queryKey: ["model-settings"],
    queryFn: async (): Promise<ModelSettingsState> => {
      const res = await apiFetch("/api/models/settings", {
        credentials: "include",
        cache: "no-store",
      });
      if (!res.ok) return DEFAULT_MODEL_SETTINGS_STATE;
      const parsed = SettingsResponseSchema.safeParse(await res.json());
      return parsed.success ? parsed.data : DEFAULT_MODEL_SETTINGS_STATE;
    },
    staleTime: 30_000,
    retry: false,
  });
}

export function useSaveModelSettings() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (next: UserModelSettings): Promise<ModelSettingsState> => {
      const res = await apiFetch("/api/models/settings", {
        method: "PUT",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(next),
      });
      const body = (await res.json().catch(() => null)) as {
        error?: unknown;
      } | null;
      if (!res.ok) {
        throw new Error(
          typeof body?.error === "string"
            ? body.error
            : "Could not save model settings.",
        );
      }
      const parsed = SettingsResponseSchema.safeParse(body);
      if (!parsed.success) {
        throw new Error("Saved model settings could not be confirmed.");
      }
      return parsed.data;
    },
    onSuccess: (data) => {
      client.setQueryData(["model-settings"], data);
    },
  });
}
