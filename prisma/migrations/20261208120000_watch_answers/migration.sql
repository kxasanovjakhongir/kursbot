-- «Videoni ko'rdingizmi?» so'rovi (watch_1, watch_2) va mijoz javoblari
ALTER TYPE "ReminderKind" ADD VALUE IF NOT EXISTS 'watch_1';
ALTER TYPE "ReminderKind" ADD VALUE IF NOT EXISTS 'watch_2';

CREATE TYPE "WatchAnswerValue" AS ENUM ('yes', 'partial', 'no');

CREATE TABLE "watch_answers" (
    "user_id" BIGINT NOT NULL,
    "product_id" INTEGER NOT NULL,
    "answer" "WatchAnswerValue" NOT NULL,
    "answered_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "watch_answers_pkey" PRIMARY KEY ("user_id","product_id")
);

CREATE INDEX "watch_answers_answer_idx" ON "watch_answers"("answer");

ALTER TABLE "watch_answers" ADD CONSTRAINT "watch_answers_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "watch_answers" ADD CONSTRAINT "watch_answers_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;
