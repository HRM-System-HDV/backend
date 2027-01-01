ALTER TABLE "requests" ADD COLUMN "swapIntent" TEXT,
    ADD CONSTRAINT "requests_swap_intent_check" CHECK (
        "swapIntent" IS NULL OR ("type" = 'shift_swap' AND "status" = 'pending')
    );
