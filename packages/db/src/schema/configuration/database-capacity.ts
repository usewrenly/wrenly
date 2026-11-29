// The singleton controls new admission only; the audit preserves each exact owner decision.
import {
  pgTable,
  integer,
  uuid,
  text,
  jsonb,
  timestamp,
} from "drizzle-orm/pg-core";
import { user } from "../identity/auth";
import type { DatabaseCapacityLimits } from "../../application-databases/capacity-contract";
export const databaseCapacity = pgTable("database_capacity", {
  id: integer("id").primaryKey(),
  revision: uuid("revision").notNull(),
  limits: jsonb("limits").$type<DatabaseCapacityLimits>().notNull(),
});
export const databaseCapacityAudit = pgTable("database_capacity_audit", {
  requestId: uuid("request_id").primaryKey(),
  actorId: text("actor_id")
    .notNull()
    .references(() => user.id, { onDelete: "restrict" }),
  identity: text("identity").notNull(),
  revision: uuid("revision").notNull(),
  limits: jsonb("limits").$type<DatabaseCapacityLimits>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});
