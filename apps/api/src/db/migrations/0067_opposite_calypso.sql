ALTER TABLE "mcp_oauth_browser_states" ADD COLUMN "reviewer_revision" varchar(64);--> statement-breakpoint
ALTER TABLE "mcp_oauth_records" ADD COLUMN "reviewer_revision" varchar(64);