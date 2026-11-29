/** Count limits protect the instance; they are not a disk or memory guarantee. */
import { z } from "zod";
export const DatabaseCapacityLimits = z
  .object({
    resources: z.number().int().min(1).max(128),
    pending: z.number().int().min(1).max(32),
    backups: z.number().int().min(1).max(128),
  })
  .strict();
export type DatabaseCapacityLimits = z.infer<typeof DatabaseCapacityLimits>;
export const DEFAULT_DATABASE_CAPACITY: DatabaseCapacityLimits = {
  resources: 8,
  pending: 8,
  backups: 16,
};
export const DatabaseCapacityChange = z
  .object({
    requestId: z.string().uuid(),
    expectedRevision: z.string().uuid().nullable(),
    limits: DatabaseCapacityLimits,
  })
  .strict();
export type DatabaseCapacityChange = z.infer<typeof DatabaseCapacityChange>;
export const DatabaseCapacityStatus = z
  .object({
    revision: z.string().uuid().nullable(),
    limits: DatabaseCapacityLimits,
    usage: z
      .object({
        resources: z.number().int().nonnegative(),
        pending: z.number().int().nonnegative(),
        backups: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict();
export type DatabaseCapacityStatus = z.infer<typeof DatabaseCapacityStatus>;
