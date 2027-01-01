ALTER TABLE "notifications" ALTER COLUMN "targetEmployeeId" DROP NOT NULL, ADD COLUMN "targetUserId" UUID;
CREATE INDEX "notifications_targetUserId_idx" ON "notifications"("targetUserId");
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_single_recipient" CHECK (num_nonnulls("targetEmployeeId", "targetUserId") = 1);
