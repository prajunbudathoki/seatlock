-- Runs once, when the Postgres volume is first created (docker-entrypoint-initdb.d).
-- A separate database for automated tests, so tests can wipe data without touching dev data.
CREATE DATABASE seatlock_test OWNER seatlock;
