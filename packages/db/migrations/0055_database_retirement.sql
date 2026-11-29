DROP INDEX "app_databases_project_environment_unique";--> statement-breakpoint
ALTER TABLE "app_databases" ADD COLUMN "retired_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "app_databases_project_environment_unique" ON "app_databases" USING btree ("project_id","environment") WHERE "app_databases"."retired_at" is null;