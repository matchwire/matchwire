CREATE TABLE "reply_assist_consents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"person_id" uuid NOT NULL,
	"notice_version" text NOT NULL,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"withdrawn_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "reply_assist_consents" ADD CONSTRAINT "reply_assist_consents_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "reply_assist_consents_active_unique" ON "reply_assist_consents" USING btree ("person_id") WHERE "reply_assist_consents"."withdrawn_at" IS NULL;--> statement-breakpoint
CREATE INDEX "reply_assist_consents_person_id_idx" ON "reply_assist_consents" USING btree ("person_id");