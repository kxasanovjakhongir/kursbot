-- BR-01 (bitta foydalanuvchida bitta mahsulotga bitta ochiq buyurtma) «Erkin to'lov» buyurtmalariga (source = 'free_pay')
-- tatbiq etilmaydi: mijoz kurs uchun ochiq buyurtmasi bo'lsa ham summaning bir qismini alohida to'lay oladi
DROP INDEX IF EXISTS "orders_one_open";
CREATE UNIQUE INDEX "orders_one_open" ON "orders"("user_id", "product_id")
  WHERE "status" IN ('new', 'receipt_sent', 'rejected') AND "source" IS DISTINCT FROM 'free_pay';
