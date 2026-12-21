DROP INDEX "payments_unresolved_idx";--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "next_reconcile_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "reconcile_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "payments_reconcile_due_idx" ON "payments" USING btree ("next_reconcile_at") WHERE "payments"."status" IN ('initiated', 'unknown', 'refund_pending');