-- Runs once, when the Postgres volume is first created. A separate database for load tests
-- (Phase 8): load/seed.ts wipes it before every run, so dev and test data are never touched.
-- Older volumes get it from load/seed.ts instead.
CREATE DATABASE seatlock_load OWNER seatlock;
