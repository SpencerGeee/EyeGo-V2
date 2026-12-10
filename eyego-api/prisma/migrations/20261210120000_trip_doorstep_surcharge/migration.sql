-- Doorstep surcharge as its own receipt line (run 48448317364 #17).
ALTER TABLE "Trip" ADD COLUMN "doorstepSurchargePesewas" INTEGER NOT NULL DEFAULT 0;
