-- Forward qilingan / yuborilgan xabarning nusxasi (copyMessage): manba chat va xabar raqami
ALTER TABLE "broadcasts" ADD COLUMN "copy_chat_id" BIGINT, ADD COLUMN "copy_message_id" INTEGER;
