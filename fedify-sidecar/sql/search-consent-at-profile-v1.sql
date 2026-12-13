-- Candidate projection metadata only. Apply to an isolated test database first.
-- Source signatures and current origin eligibility are verified outside this store.
BEGIN;
CREATE ROLE papel_search_consent_owner NOLOGIN;
CREATE ROLE papel_search_consent_observer NOLOGIN;
CREATE ROLE papel_search_consent_reader NOLOGIN;
CREATE ROLE papel_search_consent_purger NOLOGIN;
CREATE SCHEMA papel_search_consent AUTHORIZATION papel_search_consent_owner;
SET LOCAL ROLE papel_search_consent_owner;
REVOKE ALL ON SCHEMA papel_search_consent FROM PUBLIC;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

CREATE TABLE papel_search_consent.at_profile (
  did text COLLATE "C" PRIMARY KEY CHECK (octet_length(did) <= 2048 AND did ~ '^did:[a-z]+:[A-Za-z0-9._:%-]+$'),
  revision text COLLATE "C" NOT NULL CHECK (revision ~ '^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$'),
  decision text NOT NULL CHECK (decision IN ('allow','deny','conflict')),
  blocked_through text COLLATE "C" CHECK (blocked_through ~ '^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$'),
  purge_pending boolean NOT NULL,
  generation bigint NOT NULL CHECK (generation > 0),
  CHECK (blocked_through IS NULL OR blocked_through <= revision),
  CHECK (decision = 'allow' OR blocked_through = revision)
);
REVOKE ALL ON papel_search_consent.at_profile FROM PUBLIC;

CREATE FUNCTION papel_search_consent.state_json(s papel_search_consent.at_profile) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT to_jsonb(s) || jsonb_build_object('generation',s.generation::text)
$$;

CREATE FUNCTION papel_search_consent.observe_profile(p_did text, p_rev text, p_decision text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE s papel_search_consent.at_profile;
DECLARE next_decision text;
BEGIN
  IF p_did IS NULL OR p_rev IS NULL OR p_decision IS NULL OR
    octet_length(p_did) > 2048 OR p_did !~ '^did:[a-z]+:[A-Za-z0-9._:%-]+$' OR
    p_rev !~ '^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$' OR
    p_decision NOT IN ('allow','deny') THEN
    RAISE EXCEPTION 'Invalid verified profile decision' USING ERRCODE='22023';
  END IF;
  INSERT INTO papel_search_consent.at_profile(did,revision,decision,blocked_through,purge_pending,generation)
    VALUES(p_did,p_rev,p_decision,CASE WHEN p_decision='deny' THEN p_rev ELSE NULL END,p_decision='deny',1)
    ON CONFLICT(did) DO NOTHING;
  SELECT * INTO STRICT s FROM papel_search_consent.at_profile AS t WHERE t.did=p_did FOR UPDATE;
  -- TIDs are fixed-length sortable ASCII. Never order by receipt time.
  IF p_rev COLLATE "C" < s.revision THEN
    -- Historical withdrawals remain relevant to projection reconciliation.
    -- Preserve the latest profile decision, but retain the greatest observed
    -- withdrawal barrier and require a fresh deletion receipt when it advances.
    IF p_decision='deny' AND (s.blocked_through IS NULL OR p_rev COLLATE "C" > s.blocked_through) THEN
      UPDATE papel_search_consent.at_profile AS t SET
        blocked_through=p_rev, purge_pending=true, generation=s.generation+1
        WHERE t.did=p_did RETURNING * INTO STRICT s;
    END IF;
    RETURN papel_search_consent.state_json(s);
  END IF;
  IF p_rev=s.revision AND (p_decision=s.decision OR s.decision='conflict') THEN
    RETURN papel_search_consent.state_json(s);
  END IF;
  next_decision := CASE WHEN p_rev=s.revision THEN 'conflict' ELSE p_decision END;
  UPDATE papel_search_consent.at_profile AS t SET
    revision=p_rev,
    decision=next_decision,
    blocked_through=CASE WHEN next_decision IN ('deny','conflict') THEN p_rev ELSE s.blocked_through END,
    purge_pending=s.purge_pending OR next_decision IN ('deny','conflict'),
    generation=s.generation+1
    WHERE t.did=p_did RETURNING * INTO STRICT s;
  RETURN papel_search_consent.state_json(s);
END
$$;

CREATE FUNCTION papel_search_consent.read_profile(p_did text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT papel_search_consent.state_json(t) FROM papel_search_consent.at_profile t WHERE t.did=p_did
$$;

-- Acknowledgment is a CAS on the exact state generation and revision. The
-- caller still needs independently qualified deletion-receipt evidence.
CREATE FUNCTION papel_search_consent.acknowledge_purge(p_did text,p_rev text,p_generation bigint) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  UPDATE papel_search_consent.at_profile AS t SET purge_pending=false,generation=t.generation+1
    WHERE t.did=p_did AND t.revision=p_rev AND t.generation=p_generation AND t.purge_pending;
  RETURN FOUND;
END
$$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA papel_search_consent FROM PUBLIC;
GRANT USAGE ON SCHEMA papel_search_consent TO papel_search_consent_observer,papel_search_consent_reader,papel_search_consent_purger;
GRANT EXECUTE ON FUNCTION papel_search_consent.observe_profile(text,text,text) TO papel_search_consent_observer;
GRANT EXECUTE ON FUNCTION papel_search_consent.read_profile(text) TO papel_search_consent_reader,papel_search_consent_observer,papel_search_consent_purger;
GRANT EXECUTE ON FUNCTION papel_search_consent.acknowledge_purge(text,text,bigint) TO papel_search_consent_purger;
COMMIT;
