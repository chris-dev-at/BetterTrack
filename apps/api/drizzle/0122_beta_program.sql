-- Beta program, and its first feature: phone-notification tracking
-- (development data collection, owner 2026-12-26).
--
--   users.beta_program          — per-account switch, OFF for everybody. An
--     admin turns individuals on; uploads are refused while it is off.
--   tracked_notifications       — what the Android app forwarded. `content` is
--     an encrypted envelope. A deleted record is ERASED down to a tombstone: the
--     CHECK makes "deleted, but the app or text is still there" unstorable.
--
-- Additive: a constant default adds the column without a table rewrite, and the
-- new table is empty. `lock_timeout` bounds the wait for the brief ACCESS
-- EXCLUSIVE lock on `users`; past it the batch rolls back and the updater
-- retries on its next tick.
SET LOCAL lock_timeout = '10s';--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "beta_program" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE TABLE "tracked_notifications" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"client_id" uuid NOT NULL,
	"package_name" varchar(255),
	"app_label" varchar(200),
	"content" text,
	"posted_at" timestamp with time zone,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "tracked_notifications_erased_when_deleted" CHECK (("tracked_notifications"."deleted_at" is null and "tracked_notifications"."package_name" is not null and "tracked_notifications"."app_label" is not null and "tracked_notifications"."content" is not null and "tracked_notifications"."posted_at" is not null)
        or ("tracked_notifications"."deleted_at" is not null and "tracked_notifications"."package_name" is null and "tracked_notifications"."app_label" is null and "tracked_notifications"."content" is null and "tracked_notifications"."posted_at" is null))
);
--> statement-breakpoint
ALTER TABLE "tracked_notifications" ADD CONSTRAINT "tracked_notifications_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "tracked_notifications_user_client_unique" ON "tracked_notifications" USING btree ("user_id","client_id");--> statement-breakpoint
CREATE INDEX "tracked_notifications_user_id_idx" ON "tracked_notifications" USING btree ("user_id","id");--> statement-breakpoint
CREATE INDEX "tracked_notifications_user_package_idx" ON "tracked_notifications" USING btree ("user_id","package_name","id");
