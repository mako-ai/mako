CREATE TABLE "mcp_oauth_access_tokens" (
	"token_hash" text PRIMARY KEY NOT NULL,
	"grant_id" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "mcp_oauth_access_tokens" ADD CONSTRAINT "mcp_oauth_access_tokens_grant_id_mcp_oauth_tokens_id_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."mcp_oauth_tokens"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_mcp_oauth_access_tokens_grant_id" ON "mcp_oauth_access_tokens" USING btree ("grant_id");--> statement-breakpoint
CREATE INDEX "idx_mcp_oauth_access_tokens_expires_at" ON "mcp_oauth_access_tokens" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "idx_mcp_oauth_clients_name" ON "mcp_oauth_clients" USING btree ("client_name");