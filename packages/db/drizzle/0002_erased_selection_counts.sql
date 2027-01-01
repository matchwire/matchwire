CREATE TABLE "erased_selection_counts" (
	"organization_id" uuid NOT NULL,
	"requisition_id" uuid NOT NULL,
	"activity_count" integer NOT NULL,
	"funnel_count" integer NOT NULL,
	"deadlines" timestamp with time zone[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "erased_selection_counts_organization_id_requisition_id_pk" PRIMARY KEY("organization_id","requisition_id")
);
--> statement-breakpoint
ALTER TABLE "erased_selection_counts" ADD CONSTRAINT "erased_selection_counts_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "erased_selection_counts" ADD CONSTRAINT "erased_selection_counts_requisition_id_requisitions_id_fk" FOREIGN KEY ("requisition_id") REFERENCES "public"."requisitions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "erased_selection_counts_expiry_idx" ON "erased_selection_counts" USING btree (("deadlines"[1])) WHERE "erased_selection_counts"."deadlines"[1] is not null;