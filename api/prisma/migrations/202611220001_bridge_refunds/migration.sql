ALTER TABLE "bridge_relayer_states" ADD COLUMN "saved_refund_sequence" BIGINT NOT NULL DEFAULT 0;

CREATE TABLE "bridge_refunds" (
    "program" VARCHAR(44) NOT NULL,
    "sequence" BIGINT NOT NULL,
    "cblock" BIGINT NOT NULL,
    "epoch" BIGINT NOT NULL,
    "proof" JSONB NOT NULL,
    "skip_reason" TEXT NOT NULL,
    "reason" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL,
    "signature" VARCHAR(88),
    "signature_search_before" VARCHAR(88),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "bridge_refunds_pkey" PRIMARY KEY ("program", "sequence")
);
CREATE INDEX "bridge_refunds_program_signature_next_attempt_at_idx" ON "bridge_refunds"("program", "signature", "next_attempt_at");
