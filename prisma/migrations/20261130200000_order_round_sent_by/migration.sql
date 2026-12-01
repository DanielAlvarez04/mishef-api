-- AlterTable
ALTER TABLE "OrderRound" ADD COLUMN "sentById" TEXT;

-- CreateIndex
CREATE INDEX "OrderRound_sentById_idx" ON "OrderRound"("sentById");

-- AddForeignKey
ALTER TABLE "OrderRound" ADD CONSTRAINT "OrderRound_sentById_fkey" FOREIGN KEY ("sentById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
