CREATE TABLE "mcp_reviewer_metadata" (
	"id" varchar(32) PRIMARY KEY NOT NULL,
	"marker" varchar(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
