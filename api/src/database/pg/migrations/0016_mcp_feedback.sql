CREATE TABLE "mcp_feedback" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"category" text NOT NULL,
	"tool_name" text,
	"what_tried" text NOT NULL,
	"error_text" text,
	"suggestion" text,
	"client_name" text,
	"client_version" text,
	"request_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_feedback_category_check" CHECK ("mcp_feedback"."category" IN ('bug', 'missing_feature', 'confusing_answer', 'doc_gap', 'other')),
	CONSTRAINT "mcp_feedback_what_tried_len_check" CHECK (char_length("mcp_feedback"."what_tried") BETWEEN 1 AND 2000),
	CONSTRAINT "mcp_feedback_tool_name_len_check" CHECK ("mcp_feedback"."tool_name" IS NULL OR char_length("mcp_feedback"."tool_name") <= 128),
	CONSTRAINT "mcp_feedback_error_text_len_check" CHECK ("mcp_feedback"."error_text" IS NULL OR char_length("mcp_feedback"."error_text") <= 2000),
	CONSTRAINT "mcp_feedback_suggestion_len_check" CHECK ("mcp_feedback"."suggestion" IS NULL OR char_length("mcp_feedback"."suggestion") <= 1000)
);
--> statement-breakpoint
ALTER TABLE "mcp_feedback" ADD CONSTRAINT "mcp_feedback_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_feedback" ADD CONSTRAINT "mcp_feedback_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_mcp_feedback_ws_created" ON "mcp_feedback" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_mcp_feedback_user_created" ON "mcp_feedback" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_mcp_feedback_created" ON "mcp_feedback" USING btree ("created_at");