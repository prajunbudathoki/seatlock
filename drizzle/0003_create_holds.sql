CREATE TYPE "public"."hold_status" AS ENUM('active', 'payment_pending', 'converted', 'released', 'expired');--> statement-breakpoint
CREATE TABLE "hold_seats" (
	"hold_id" uuid NOT NULL,
	"event_seat_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	CONSTRAINT "hold_seats_hold_id_event_seat_id_pk" PRIMARY KEY("hold_id","event_seat_id")
);
--> statement-breakpoint
CREATE TABLE "holds" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"status" "hold_status" DEFAULT 'active' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "holds_id_event_id_unique" UNIQUE("id","event_id")
);
--> statement-breakpoint
-- Hand-edited: drizzle-kit emitted this unique constraint last, but the foreign key
-- hold_seats_seat_same_event_fk below references it, so it must exist first.
ALTER TABLE "event_seats" ADD CONSTRAINT "event_seats_id_event_id_unique" UNIQUE("id","event_id");--> statement-breakpoint
ALTER TABLE "hold_seats" ADD CONSTRAINT "hold_seats_hold_same_event_fk" FOREIGN KEY ("hold_id","event_id") REFERENCES "public"."holds"("id","event_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hold_seats" ADD CONSTRAINT "hold_seats_seat_same_event_fk" FOREIGN KEY ("event_seat_id","event_id") REFERENCES "public"."event_seats"("id","event_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "holds" ADD CONSTRAINT "holds_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "holds" ADD CONSTRAINT "holds_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "hold_seats_event_seat_id_idx" ON "hold_seats" USING btree ("event_seat_id");--> statement-breakpoint
CREATE UNIQUE INDEX "holds_one_open_per_user_event" ON "holds" USING btree ("user_id","event_id") WHERE "holds"."status" IN ('active', 'payment_pending');--> statement-breakpoint
CREATE INDEX "holds_event_id_idx" ON "holds" USING btree ("event_id");--> statement-breakpoint
ALTER TABLE "event_seats" ADD CONSTRAINT "event_seats_hold_same_event_fk" FOREIGN KEY ("hold_id","event_id") REFERENCES "public"."holds"("id","event_id") ON DELETE restrict ON UPDATE no action;
