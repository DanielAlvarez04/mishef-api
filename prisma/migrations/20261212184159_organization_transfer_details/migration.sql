-- AlterTable
ALTER TABLE "Organization" ADD COLUMN     "transferAccountHolder" TEXT,
ADD COLUMN     "transferBank" TEXT,
ADD COLUMN     "transferClabe" TEXT,
ADD COLUMN     "transferEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "transferInstructions" TEXT;
