-- Baseline migration: establishes the migration history before any tables exist.
--
-- Sessions on this database default to UTC, so timestamps are rendered consistently no matter
-- where the server or a developer's psql session runs (PRD §7, ADR-003). timestamptz values are
-- stored as absolute instants either way; this only affects how they are displayed and how
-- timestamp-without-time-zone casts behave.
DO $$
BEGIN
  EXECUTE format('ALTER DATABASE %I SET timezone TO %L', current_database(), 'UTC');
END
$$;
