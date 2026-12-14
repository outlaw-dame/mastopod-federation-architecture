-- Candidate only: no live indexer wiring or operator auto-expiry.
-- A reservation is durable until a definitive writer receipt has settled.
-- Unknown outcomes must be retained, not reclaimed on a clock or restart.
BEGIN;
CREATE ROLE papel_search_consent_writer NOLOGIN;
SET LOCAL ROLE papel_search_consent_owner;
CREATE TABLE papel_search_consent.at_projection_write (
  did text COLLATE "C" NOT NULL REFERENCES papel_search_consent.at_profile(did),
  write_id uuid NOT NULL,
  revision text COLLATE "C" NOT NULL CHECK (revision ~ '^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$'),
  generation bigint NOT NULL CHECK (generation > 0),
  PRIMARY KEY(did,write_id)
);
REVOKE ALL ON papel_search_consent.at_projection_write FROM PUBLIC;

CREATE FUNCTION papel_search_consent.reserve_projection_write(p_did text,p_rev text,p_write_id uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE s papel_search_consent.at_profile;
BEGIN
  IF p_did IS NULL OR p_rev IS NULL OR p_write_id IS NULL OR
    octet_length(p_did)>2048 OR p_did !~ '^did:[a-z]+:[A-Za-z0-9._:%-]+$' OR
    p_rev !~ '^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$' THEN
    RAISE EXCEPTION 'Invalid projection write reservation' USING ERRCODE='22023';
  END IF;
  SELECT * INTO s FROM papel_search_consent.at_profile t WHERE t.did=p_did FOR UPDATE;
  IF NOT FOUND OR s.decision<>'allow' OR s.purge_pending OR
    (s.blocked_through IS NOT NULL AND p_rev COLLATE "C"<=s.blocked_through) THEN
    RETURN NULL;
  END IF;
  -- No duplicate admission: a reservation does not grant a second writer a lease.
  IF EXISTS(SELECT 1 FROM papel_search_consent.at_projection_write w WHERE w.did=p_did AND w.write_id=p_write_id)
    OR (SELECT count(*) FROM papel_search_consent.at_projection_write w WHERE w.did=p_did)>=32 THEN
    RETURN NULL;
  END IF;
  -- Update the parent row version under the same lock for every reservation
  -- mutation, including when a concurrent transaction holds an older snapshot.
  UPDATE papel_search_consent.at_profile t SET generation=t.generation+1
    WHERE t.did=p_did RETURNING * INTO STRICT s;
  INSERT INTO papel_search_consent.at_projection_write(did,write_id,revision,generation)
    VALUES(p_did,p_write_id,p_rev,s.generation);
  RETURN s.generation::text;
END
$$;

CREATE FUNCTION papel_search_consent.settle_projection_write(p_did text,p_write_id uuid,p_generation bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF p_did IS NULL OR p_write_id IS NULL OR p_generation IS NULL OR p_generation<=0 OR
    octet_length(p_did)>2048 OR p_did !~ '^did:[a-z]+:[A-Za-z0-9._:%-]+$' THEN
    RAISE EXCEPTION 'Invalid projection write receipt' USING ERRCODE='22023';
  END IF;
  PERFORM 1 FROM papel_search_consent.at_profile t WHERE t.did=p_did FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  DELETE FROM papel_search_consent.at_projection_write w
    WHERE w.did=p_did AND w.write_id=p_write_id AND w.generation=p_generation;
  IF NOT FOUND THEN RETURN false; END IF;
  -- Even if a purge finished deleting immediately before this settlement,
  -- its old generation cannot acknowledge a potentially late write.
  UPDATE papel_search_consent.at_profile t SET generation=t.generation+1 WHERE t.did=p_did;
  RETURN true;
END
$$;

CREATE OR REPLACE FUNCTION papel_search_consent.acknowledge_purge(p_did text,p_rev text,p_generation bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE s papel_search_consent.at_profile;
BEGIN
  SELECT * INTO s FROM papel_search_consent.at_profile t WHERE t.did=p_did FOR UPDATE;
  IF NOT FOUND OR NOT s.purge_pending OR s.revision IS DISTINCT FROM p_rev OR
     s.generation IS DISTINCT FROM p_generation THEN RETURN false; END IF;
  IF EXISTS(SELECT 1 FROM papel_search_consent.at_projection_write w WHERE w.did=p_did) THEN
    RETURN false;
  END IF;
  UPDATE papel_search_consent.at_profile t SET purge_pending=false,generation=t.generation+1 WHERE t.did=p_did;
  RETURN FOUND;
END
$$;

REVOKE ALL ON FUNCTION papel_search_consent.reserve_projection_write(text,text,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION papel_search_consent.settle_projection_write(text,uuid,bigint) FROM PUBLIC;
GRANT USAGE ON SCHEMA papel_search_consent TO papel_search_consent_writer;
GRANT EXECUTE ON FUNCTION papel_search_consent.reserve_projection_write(text,text,uuid) TO papel_search_consent_writer;
GRANT EXECUTE ON FUNCTION papel_search_consent.settle_projection_write(text,uuid,bigint) TO papel_search_consent_writer;
COMMIT;
