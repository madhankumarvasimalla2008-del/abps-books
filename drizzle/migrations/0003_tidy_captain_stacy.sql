ALTER TABLE "orders" DROP CONSTRAINT "orders_branch_id_branches_id_fk";
--> statement-breakpoint
ALTER TABLE "orders" ALTER COLUMN "branch_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE set null ON UPDATE no action;