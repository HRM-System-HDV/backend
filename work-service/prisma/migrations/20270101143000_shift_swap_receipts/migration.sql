CREATE TABLE "shift_swap_receipts" (
    "id" UUID PRIMARY KEY,
    "requestId" UUID NOT NULL,
    "command" JSONB NOT NULL,
    "applied" BOOLEAN NOT NULL,
    "result" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX "shift_swap_applied_request_key"
    ON "shift_swap_receipts" ("requestId") WHERE "applied";
