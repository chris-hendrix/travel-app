ALTER TABLE "mcp_oauth_browser_states" ADD COLUMN "return_path" varchar(512);--> statement-breakpoint
ALTER TABLE "mcp_write_proposals" ADD COLUMN "oauth_grant_id" text;--> statement-breakpoint
ALTER TABLE "mcp_write_proposals" ADD COLUMN "reviewer_revision" varchar(64);