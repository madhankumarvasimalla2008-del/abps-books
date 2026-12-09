ALTER TABLE "orders" ADD COLUMN "inventory_reserved" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Backfill: under the previous lifecycle, branch orders in Confirmed/Processing/Packed already hold a reservation.
UPDATE "orders" SET "inventory_reserved" = true WHERE "status" IN ('Confirmed', 'Processing', 'Packed') AND "branch_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "inventory" ADD CONSTRAINT "chk_inventory_on_hand_non_negative" CHECK ("inventory"."quantity_on_hand" >= 0);--> statement-breakpoint
ALTER TABLE "inventory" ADD CONSTRAINT "chk_inventory_reserved_non_negative" CHECK ("inventory"."reserved_quantity" >= 0);--> statement-breakpoint
ALTER TABLE "inventory" ADD CONSTRAINT "chk_inventory_reserved_within_on_hand" CHECK ("inventory"."reserved_quantity" <= "inventory"."quantity_on_hand");