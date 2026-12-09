-- Hookyard schema.
--
-- An event is stored before the sender gets its 2xx, so nothing acknowledged is ever
-- lost. Each event becomes one delivery per destination; deliveries are the queue.
--
-- Tenancy works as in Openhour: the app runs as hookyard_app, which owns nothing, and
-- row-level security limits it to the workspace named in app.workspace_id. The worker,
-- which serves every workspace, only reaches the queue through claim_deliveries().

CREATE FUNCTION app_workspace_id() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT NULLIF(current_setting('app.workspace_id', true), '')::uuid $$;

CREATE TABLE workspaces (
  id          uuid PRIMARY KEY,
  -- sha256 of the API token. The token itself is shown once and never stored.
  token_hash  bytea NOT NULL UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz -- demo workspaces are deleted after this
);

CREATE TABLE sources (
  id            uuid PRIMARY KEY,
  workspace_id  uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
  -- The unguessable part of the public ingest address: /in/<ingest_key>
  ingest_key    text NOT NULL UNIQUE CHECK (ingest_key ~ '^[A-Za-z0-9_-]{20,64}$'),
  name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  provider      text NOT NULL CHECK (provider IN ('stripe', 'github', 'shopify', 'none')),
  -- The provider's signing secret, needed as is to check signatures.
  secret        text NOT NULL DEFAULT '',
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id)
);

CREATE TABLE destinations (
  id            uuid PRIMARY KEY,
  workspace_id  uuid NOT NULL,
  source_id     uuid NOT NULL,
  name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  -- 'http' posts to url; 'cli' waits for `hookyard listen` to pick it up.
  kind          text NOT NULL CHECK (kind IN ('http', 'cli')),
  url           text CHECK ((kind = 'http') = (url IS NOT NULL)),
  -- Hookyard signs what it forwards with this, so the receiver can check it came from here.
  signing_secret text NOT NULL,
  max_attempts  int NOT NULL DEFAULT 8 CHECK (max_attempts BETWEEN 1 AND 20),
  active        boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id, source_id) REFERENCES sources (workspace_id, id) ON DELETE CASCADE
);

CREATE TABLE events (
  id            uuid PRIMARY KEY,
  workspace_id  uuid NOT NULL,
  source_id     uuid NOT NULL,
  received_at   timestamptz NOT NULL DEFAULT now(),
  method        text NOT NULL,
  headers       jsonb NOT NULL,
  body          bytea NOT NULL,
  -- Whether the provider's signature checked out. Unverified events are kept to debug, never forwarded.
  verified      boolean NOT NULL,
  verify_error  text,
  -- The provider's own id for the event, so a retried send is stored once.
  dedupe_key    text,
  UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id, source_id) REFERENCES sources (workspace_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX events_dedupe ON events (source_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX events_recent ON events (workspace_id, received_at DESC);

CREATE TABLE deliveries (
  id              uuid PRIMARY KEY,
  workspace_id    uuid NOT NULL,
  event_id        uuid NOT NULL,
  destination_id  uuid NOT NULL,
  status          text NOT NULL CHECK (status IN ('pending', 'in_flight', 'succeeded', 'failed', 'dead')),
  attempts        int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  -- Who holds it, and until when. A worker that dies just lets the lease run out.
  lease_token     uuid,
  lease_until     timestamptz,
  last_status     int,
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  completed_at    timestamptz,
  CHECK ((status = 'in_flight') = (lease_token IS NOT NULL AND lease_until IS NOT NULL)),
  UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id, event_id) REFERENCES events (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, destination_id) REFERENCES destinations (workspace_id, id) ON DELETE CASCADE
);
-- The queue: what's due, oldest first.
CREATE INDEX deliveries_due ON deliveries (next_attempt_at) WHERE status = 'pending';
CREATE INDEX deliveries_leased ON deliveries (lease_until) WHERE status = 'in_flight';
CREATE INDEX deliveries_by_event ON deliveries (event_id);

CREATE TABLE attempts (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id  uuid NOT NULL,
  delivery_id   uuid NOT NULL,
  started_at    timestamptz NOT NULL,
  duration_ms   int NOT NULL,
  status_code   int,
  error         text,
  response      text NOT NULL DEFAULT '', -- the first 2 KB
  FOREIGN KEY (workspace_id, delivery_id) REFERENCES deliveries (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX attempts_by_delivery ON attempts (delivery_id);

/* ---------------- Row-level security ---------------- */

ALTER TABLE workspaces   ENABLE ROW LEVEL SECURITY;
ALTER TABLE sources      ENABLE ROW LEVEL SECURITY;
ALTER TABLE destinations ENABLE ROW LEVEL SECURITY;
ALTER TABLE events       ENABLE ROW LEVEL SECURITY;
ALTER TABLE deliveries   ENABLE ROW LEVEL SECURITY;
ALTER TABLE attempts     ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant ON workspaces   USING (id = app_workspace_id())           WITH CHECK (id = app_workspace_id());
CREATE POLICY tenant ON sources      USING (workspace_id = app_workspace_id()) WITH CHECK (workspace_id = app_workspace_id());
CREATE POLICY tenant ON destinations USING (workspace_id = app_workspace_id()) WITH CHECK (workspace_id = app_workspace_id());
CREATE POLICY tenant ON events       USING (workspace_id = app_workspace_id()) WITH CHECK (workspace_id = app_workspace_id());
CREATE POLICY tenant ON deliveries   USING (workspace_id = app_workspace_id()) WITH CHECK (workspace_id = app_workspace_id());
CREATE POLICY tenant ON attempts     USING (workspace_id = app_workspace_id()) WITH CHECK (workspace_id = app_workspace_id());

GRANT USAGE ON SCHEMA public TO hookyard_app;
GRANT SELECT, INSERT ON workspaces TO hookyard_app;
GRANT UPDATE (token_hash) ON workspaces TO hookyard_app; -- replacing the API token, nothing else
GRANT SELECT, INSERT, UPDATE, DELETE ON sources, destinations TO hookyard_app;
GRANT SELECT, INSERT ON events, attempts TO hookyard_app;
GRANT SELECT, INSERT, UPDATE ON deliveries TO hookyard_app;

/* ---------------- Lookups before the workspace is known ---------------- */

CREATE FUNCTION find_workspace_by_token(p_hash bytea) RETURNS uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
  AS $$ SELECT id FROM workspaces WHERE token_hash = p_hash AND (expires_at IS NULL OR expires_at > now()) $$;

CREATE FUNCTION find_source(p_key text) RETURNS TABLE (workspace_id uuid, source_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
  AS $$ SELECT s.workspace_id, s.id FROM sources s JOIN workspaces w ON w.id = s.workspace_id
        WHERE s.ingest_key = p_key AND (w.expires_at IS NULL OR w.expires_at > now()) $$;

/*
 * Hands out up to p_limit due deliveries across all workspaces, each leased to the
 * caller until the lease runs out. SKIP LOCKED lets many workers take turns without
 * waiting on each other or taking the same row; an expired lease is taken over.
 * Only what the worker needs to send comes back.
 */
CREATE FUNCTION claim_deliveries(p_limit int, p_lease interval, p_kind text DEFAULT 'http', p_workspace uuid DEFAULT NULL)
  RETURNS TABLE (id uuid, workspace_id uuid, lease_token uuid, attempts int)
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public
  AS $$
    WITH due AS (
      SELECT d.id FROM deliveries d JOIN destinations t ON t.id = d.destination_id
      WHERE t.kind = p_kind AND t.active
        AND (p_workspace IS NULL OR d.workspace_id = p_workspace)
        AND ((d.status = 'pending' AND d.next_attempt_at <= now())
             OR (d.status = 'in_flight' AND d.lease_until < now()))
      ORDER BY d.next_attempt_at
      LIMIT p_limit
      FOR UPDATE OF d SKIP LOCKED
    )
    UPDATE deliveries d
       SET status = 'in_flight', lease_token = gen_random_uuid(), lease_until = now() + p_lease, attempts = d.attempts + 1
      FROM due WHERE d.id = due.id
    RETURNING d.id, d.workspace_id, d.lease_token, d.attempts
  $$;

-- Queue size for the metrics endpoint. Counts only, nothing from inside a workspace.
CREATE FUNCTION queue_stats() RETURNS TABLE (status text, n bigint)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
  AS $$ SELECT status, count(*) FROM deliveries WHERE status IN ('pending', 'in_flight', 'dead') GROUP BY status $$;

CREATE FUNCTION workspaces_created_since(p_since timestamptz) RETURNS int
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
  AS $$ SELECT count(*)::int FROM workspaces WHERE expires_at IS NOT NULL AND created_at >= p_since $$;

CREATE FUNCTION purge_expired() RETURNS int
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
  AS $$
  DECLARE n int;
  BEGIN
    DELETE FROM workspaces WHERE expires_at < now();
    GET DIAGNOSTICS n = ROW_COUNT;
    RETURN n;
  END $$;

REVOKE EXECUTE ON FUNCTION find_workspace_by_token(bytea), find_source(text), claim_deliveries(int, interval, text, uuid),
  queue_stats(), workspaces_created_since(timestamptz), purge_expired() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION find_workspace_by_token(bytea), find_source(text), claim_deliveries(int, interval, text, uuid),
  queue_stats(), workspaces_created_since(timestamptz), purge_expired() TO hookyard_app;
