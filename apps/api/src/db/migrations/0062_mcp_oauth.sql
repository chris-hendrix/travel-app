CREATE TABLE "mcp_oauth_browser_states" (
	"uid" text PRIMARY KEY NOT NULL,
	"csrf" text NOT NULL,
	"phone_number" varchar(20),
	"user_id" uuid,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mcp_oauth_records" (
	"issuer" text NOT NULL,
	"model" text NOT NULL,
	"key" text NOT NULL,
	"payload" jsonb NOT NULL,
	"uid" text,
	"user_code" text,
	"grant_id" text,
	"user_id" uuid,
	"expires_at" timestamp with time zone,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "mcp_oauth_records_issuer_model_key_pk" PRIMARY KEY("issuer","model","key")
);
--> statement-breakpoint
CREATE TABLE "mcp_pilot_enrollments" (
	"phone_number" varchar(20) PRIMARY KEY NOT NULL,
	"user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_pilot_enrollments_user_id_unique" UNIQUE("user_id")
);
--> statement-breakpoint
ALTER TABLE "mcp_oauth_browser_states" ADD CONSTRAINT "mcp_oauth_browser_states_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_oauth_records" ADD CONSTRAINT "mcp_oauth_records_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_pilot_enrollments" ADD CONSTRAINT "mcp_pilot_enrollments_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mcp_oauth_browser_states_expires_at_idx" ON "mcp_oauth_browser_states" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "mcp_oauth_records_uid_idx" ON "mcp_oauth_records" USING btree ("issuer","model","uid");--> statement-breakpoint
CREATE INDEX "mcp_oauth_records_user_code_idx" ON "mcp_oauth_records" USING btree ("issuer","model","user_code");--> statement-breakpoint
CREATE INDEX "mcp_oauth_records_grant_id_idx" ON "mcp_oauth_records" USING btree ("issuer","grant_id");--> statement-breakpoint
CREATE INDEX "mcp_oauth_records_user_id_idx" ON "mcp_oauth_records" USING btree ("issuer","user_id");--> statement-breakpoint
CREATE INDEX "mcp_oauth_records_expires_at_idx" ON "mcp_oauth_records" USING btree ("expires_at");