"use client";
// COMPONENT: useProjectRename hook
// PURPOSE: Renames an owned project inline using the existing settings CAS endpoint and refreshes project caches.
// INPUTS: projectId, nextName (trimmed 1..100 characters)
// OUTPUTS: pendingId, error, clearError, renameProject() -> Promise<boolean>
// EDGE CASES:
//   - Trimmed name empty or > 100 chars -> returns false with validation message without calling API
//   - Trimmed name unchanged from current server name -> returns true without PATCH
//   - Concurrent rename attempt while pending -> ignored (returns false)
// ERROR STATES:
//   - 409 CAS conflict or HTTP/network error -> stores human-readable message and returns false

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  requestProjectSettings,
  SettingsRequestError,
} from "@/lib/projects/settings/project-settings";

const MAX_PROJECT_NAME_LENGTH = 100;

export interface ProjectRenameController {
  pendingId: string | null;
  error: string | null;
  clearError: () => void;
  renameProject: (projectId: string, nextName: string) => Promise<boolean>;
}

/**
 * Provides owner-authorized inline project renaming with CAS concurrency protection
 * and automatic TanStack Query cache invalidation across workspace and sidebar lists.
 */
export function useProjectRename(): ProjectRenameController {
  const client = useQueryClient();
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const renameProject = async (
    projectId: string,
    nextName: string,
  ): Promise<boolean> => {
    if (pendingId) return false;
    const trimmed = nextName.trim();
    if (!trimmed) {
      setError("Project title cannot be empty.");
      return false;
    }
    if (trimmed.length > MAX_PROJECT_NAME_LENGTH) {
      setError(
        `Project title must be ${MAX_PROJECT_NAME_LENGTH} characters or fewer.`,
      );
      return false;
    }

    setPendingId(projectId);
    setError(null);

    try {
      const current = await requestProjectSettings(projectId);
      if (current.name === trimmed) {
        await Promise.all([
          client.invalidateQueries({ queryKey: ["projects"] }),
          client.invalidateQueries({ queryKey: ["project", projectId] }),
        ]);
        return true;
      }

      await requestProjectSettings(projectId, {
        name: trimmed,
        description: current.description,
        expected: {
          name: current.name,
          description: current.description,
        },
      });

      await Promise.all([
        client.invalidateQueries({ queryKey: ["projects"] }),
        client.invalidateQueries({ queryKey: ["projects", "archived"] }),
        client.invalidateQueries({ queryKey: ["project", projectId] }),
        client.invalidateQueries({ queryKey: ["project-settings", projectId] }),
      ]);
      return true;
    } catch (failure) {
      if (failure instanceof SettingsRequestError && failure.status === 409) {
        setError(
          "This project was modified elsewhere. Refresh and try renaming again.",
        );
      } else {
        setError(
          failure instanceof Error
            ? failure.message
            : "Could not rename this project.",
        );
      }
      return false;
    } finally {
      setPendingId(null);
    }
  };

  return {
    pendingId,
    error,
    clearError: () => setError(null),
    renameProject,
  };
}
