-- Road distance and duration the on-demand fare was quoted on.
ALTER TABLE "Trip" ADD COLUMN "pricedDistanceKm" DOUBLE PRECISION;
ALTER TABLE "Trip" ADD COLUMN "pricedDurationMin" INTEGER;
