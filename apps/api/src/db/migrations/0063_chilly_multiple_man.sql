CREATE TABLE "mcp_write_proposals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor_id" uuid NOT NULL,
	"trip_id" uuid NOT NULL,
	"kind" varchar(32) NOT NULL,
	"payload" jsonb NOT NULL,
	"status" varchar(16) DEFAULT 'pending' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"decided_at" timestamp with time zone,
	"outcome" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_write_proposals_kind_check" CHECK ("mcp_write_proposals"."kind" IN ('cancel_trip', 'import_event', 'import_stay', 'import_travel', 'invite')),
	CONSTRAINT "mcp_write_proposals_status_check" CHECK ("mcp_write_proposals"."status" IN ('pending', 'approved', 'declined', 'completed', 'expired'))
);
--> statement-breakpoint
ALTER TABLE "mcp_write_proposals" ADD CONSTRAINT "mcp_write_proposals_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mcp_write_proposals_actor_idx" ON "mcp_write_proposals" USING btree ("actor_id","created_at");--> statement-breakpoint
CREATE INDEX "mcp_write_proposals_expiry_idx" ON "mcp_write_proposals" USING btree ("expires_at");