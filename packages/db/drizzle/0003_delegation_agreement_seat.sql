ALTER TABLE "delegation_consumptions" ALTER COLUMN "job_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "delegation_consumptions" ADD COLUMN "agreement_id" uuid;--> statement-breakpoint
ALTER TABLE "delegation_consumptions" ADD CONSTRAINT "delegation_consumptions_seat_check" CHECK (num_nonnulls("delegation_consumptions"."job_id", "delegation_consumptions"."agreement_id") = 1) NOT VALID;