-- Candidate cutover only. Apply AFTER legacy workers are stopped and every
-- in-flight deletion is definitively drained. Do not deploy to a live store.
-- An ambiguous deletion claim stays durable; no automatic lease expiry.
BEGIN;
SET LOCAL ROLE papel_search_consent_owner;
CREATE TABLE papel_search_consent.at_purge_claim (
  did text COLLATE "C" PRIMARY KEY REFERENCES papel_search_consent.at_profile(did),
  claim_id uuid NOT NULL,
  generation bigint NOT NULL CHECK (generation > 0),
  content_confirmed boolean NOT NULL DEFAULT false,
  authors_confirmed boolean NOT NULL DEFAULT false,
  CHECK (NOT authors_confirmed OR content_confirmed)
);
REVOKE ALL ON papel_search_consent.at_purge_claim FROM PUBLIC;

CREATE FUNCTION papel_search_consent.claim_profile_purge(p_did text,p_claim_id uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE s papel_search_consent.at_profile;
BEGIN
  IF p_did IS NULL OR p_claim_id IS NULL OR octet_length(p_did)>2048 OR
     p_did !~ '^did:[a-z]+:[A-Za-z0-9._:%-]+$' THEN
    RAISE EXCEPTION 'Invalid purge claim' USING ERRCODE='22023';
  END IF;
  SELECT * INTO s FROM papel_search_consent.at_profile t WHERE t.did=p_did FOR UPDATE;
  IF NOT FOUND OR NOT s.purge_pending OR EXISTS(
    SELECT 1 FROM papel_search_consent.at_purge_claim c WHERE c.did=p_did
  ) THEN RETURN NULL; END IF;
  UPDATE papel_search_consent.at_profile t SET generation=t.generation+1
    WHERE t.did=p_did RETURNING * INTO STRICT s;
  INSERT INTO papel_search_consent.at_purge_claim(did,claim_id,generation)
    VALUES(p_did,p_claim_id,s.generation);
  RETURN s.generation::text;
END
$$;

-- Record only definitive completion from the existing trusted deletion
-- adapter. A lost receipt is not proof; no replay of unknown deletion work.
CREATE FUNCTION papel_search_consent.record_profile_purge_step(
  p_did text,p_claim_id uuid,p_generation bigint,p_step text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $receipt$
BEGIN
  IF p_did IS NULL OR p_claim_id IS NULL OR p_generation IS NULL OR p_generation<=0 OR
     octet_length(p_did)>2048 OR p_did !~ '^did:[a-z]+:[A-Za-z0-9._:%-]+
    RAISE EXCEPTION 'Invalid purge step receipt' USING ERRCODE='22023';
  END IF;
  PERFORM 1 FROM papel_search_consent.at_profile t WHERE t.did=p_did FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE papel_search_consent.at_purge_claim c SET
    content_confirmed=c.content_confirmed OR p_step='content',
    authors_confirmed=c.authors_confirmed OR p_step='authors'
    WHERE c.did=p_did AND c.claim_id=p_claim_id AND c.generation=p_generation
      AND (p_step='content' OR c.content_confirmed);
  RETURN FOUND;
END
$receipt$;

-- Restricted recovery inventory: bounded keyset page of fully recorded
-- completions only. Never return unknown work for automatic dispatch.
CREATE FUNCTION papel_search_consent.list_confirmed_profile_purges(p_after text,p_limit integer)
RETURNS TABLE(did text,claim_id text,generation text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $inventory$
BEGIN
  IF p_limit IS NULL OR p_limit<1 OR p_limit>100 OR
     (p_after IS NOT NULL AND (octet_length(p_after)>2048 OR p_after !~ '^did:[a-z]+:[A-Za-z0-9._:%-]+$')) THEN
    RAISE EXCEPTION 'Invalid confirmed purge page' USING ERRCODE='22023';
  END IF;
  RETURN QUERY SELECT c.did,c.claim_id::text,c.generation::text
    FROM papel_search_consent.at_purge_claim c
    WHERE c.content_confirmed AND c.authors_confirmed
      AND (p_after IS NULL OR c.did>p_after COLLATE "C")
    ORDER BY c.did LIMIT p_limit;
END
$inventory$;
CREATE INDEX at_purge_claim_confirmed_did ON papel_search_consent.at_purge_claim(did)
  WHERE content_confirmed AND authors_confirmed;

-- Trusted purger calls only after both deletion operations have definitive
-- completion receipts persisted against the exact claim.
-- Unknown or partial outcomes do not release the claim. A superseded
-- generation releases a confirmed claim but does NOT acknowledge withdrawal.
CREATE FUNCTION papel_search_consent.finish_profile_purge(
  p_did text,p_claim_id uuid,p_generation bigint,p_completed boolean
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE s papel_search_consent.at_profile;
DECLARE acknowledged boolean;
BEGIN
  IF p_did IS NULL OR p_claim_id IS NULL OR p_generation IS NULL OR p_generation<=0 OR
     p_completed IS NULL OR octet_length(p_did)>2048 OR
     p_did !~ '^did:[a-z]+:[A-Za-z0-9._:%-]+$' THEN
    RAISE EXCEPTION 'Invalid purge claim receipt' USING ERRCODE='22023';
  END IF;
  SELECT * INTO s FROM papel_search_consent.at_profile t WHERE t.did=p_did FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_claimed'; END IF;
  IF NOT EXISTS(SELECT 1 FROM papel_search_consent.at_purge_claim c
    WHERE c.did=p_did AND c.claim_id=p_claim_id AND c.generation=p_generation) THEN RETURN 'not_claimed'; END IF;
  -- A negative or incomplete receipt never releases a potentially active claim.
  IF NOT p_completed THEN RETURN 'pending'; END IF;
  DELETE FROM papel_search_consent.at_purge_claim c
    WHERE c.did=p_did AND c.claim_id=p_claim_id AND c.generation=p_generation
      AND c.content_confirmed AND c.authors_confirmed;
  IF NOT FOUND THEN RETURN 'pending'; END IF;
  acknowledged := p_completed AND s.purge_pending AND s.generation=p_generation
    AND NOT EXISTS(SELECT 1 FROM papel_search_consent.at_projection_write w WHERE w.did=p_did);
  UPDATE papel_search_consent.at_profile t SET
    purge_pending=CASE WHEN acknowledged THEN false ELSE t.purge_pending END,
    generation=t.generation+1 WHERE t.did=p_did;
  RETURN CASE WHEN acknowledged THEN 'acknowledged' ELSE 'pending' END;
END
$$;

-- Cut over the restricted role; a legacy worker must not bypass claims.
REVOKE EXECUTE ON FUNCTION papel_search_consent.acknowledge_purge(text,text,bigint)
  FROM papel_search_consent_purger;
REVOKE ALL ON FUNCTION papel_search_consent.claim_profile_purge(text,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION papel_search_consent.finish_profile_purge(text,uuid,bigint,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION papel_search_consent.claim_profile_purge(text,uuid) TO papel_search_consent_purger;
GRANT EXECUTE ON FUNCTION papel_search_consent.finish_profile_purge(text,uuid,bigint,boolean) TO papel_search_consent_purger;
REVOKE ALL ON FUNCTION papel_search_consent.record_profile_purge_step(text,uuid,bigint,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION papel_search_consent.list_confirmed_profile_purges(text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION papel_search_consent.record_profile_purge_step(text,uuid,bigint,text) TO papel_search_consent_purger;
GRANT EXECUTE ON FUNCTION papel_search_consent.list_confirmed_profile_purges(text,integer) TO papel_search_consent_purger;
COMMIT;
 OR
     p_step IS NULL OR p_step NOT IN ('content','authors') THEN
    RAISE EXCEPTION 'Invalid purge step receipt' USING ERRCODE='22023';
  END IF;
  PERFORM 1 FROM papel_search_consent.at_profile t WHERE t.did=p_did FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE papel_search_consent.at_purge_claim c SET
    content_confirmed=c.content_confirmed OR p_step='content',
    authors_confirmed=c.authors_confirmed OR p_step='authors'
    WHERE c.did=p_did AND c.claim_id=p_claim_id AND c.generation=p_generation
      AND (p_step='content' OR c.content_confirmed);
  RETURN FOUND;
END
$receipt$;

-- Restricted recovery inventory: bounded keyset page of fully recorded
-- completions only. Never return unknown work for automatic dispatch.
CREATE FUNCTION papel_search_consent.list_confirmed_profile_purges(p_after text,p_limit integer)
RETURNS TABLE(did text,claim_id text,generation text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $inventory$
BEGIN
  IF p_limit IS NULL OR p_limit<1 OR p_limit>100 OR
     (p_after IS NOT NULL AND (octet_length(p_after)>2048 OR p_after !~ '^did:[a-z]+:[A-Za-z0-9._:%-]+$')) THEN
    RAISE EXCEPTION 'Invalid confirmed purge page' USING ERRCODE='22023';
  END IF;
  RETURN QUERY SELECT c.did,c.claim_id::text,c.generation::text
    FROM papel_search_consent.at_purge_claim c
    WHERE c.content_confirmed AND c.authors_confirmed
      AND (p_after IS NULL OR c.did>p_after COLLATE "C")
    ORDER BY c.did LIMIT p_limit;
END
$inventory$;
CREATE INDEX at_purge_claim_confirmed_did ON papel_search_consent.at_purge_claim(did)
  WHERE content_confirmed AND authors_confirmed;

-- Trusted purger calls only after both deletion operations have definitive
-- completion receipts persisted against the exact claim.
-- Unknown or partial outcomes do not release the claim. A superseded
-- generation releases a confirmed claim but does NOT acknowledge withdrawal.
CREATE FUNCTION papel_search_consent.finish_profile_purge(
  p_did text,p_claim_id uuid,p_generation bigint,p_completed boolean
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE s papel_search_consent.at_profile;
DECLARE acknowledged boolean;
BEGIN
  IF p_did IS NULL OR p_claim_id IS NULL OR p_generation IS NULL OR p_generation<=0 OR
     p_completed IS NULL OR octet_length(p_did)>2048 OR
     p_did !~ '^did:[a-z]+:[A-Za-z0-9._:%-]+$' THEN
    RAISE EXCEPTION 'Invalid purge claim receipt' USING ERRCODE='22023';
  END IF;
  SELECT * INTO s FROM papel_search_consent.at_profile t WHERE t.did=p_did FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_claimed'; END IF;
  IF NOT EXISTS(SELECT 1 FROM papel_search_consent.at_purge_claim c
    WHERE c.did=p_did AND c.claim_id=p_claim_id AND c.generation=p_generation) THEN RETURN 'not_claimed'; END IF;
  -- A negative or incomplete receipt never releases a potentially active claim.
  IF NOT p_completed THEN RETURN 'pending'; END IF;
  DELETE FROM papel_search_consent.at_purge_claim c
    WHERE c.did=p_did AND c.claim_id=p_claim_id AND c.generation=p_generation
      AND c.content_confirmed AND c.authors_confirmed;
  IF NOT FOUND THEN RETURN 'pending'; END IF;
  acknowledged := p_completed AND s.purge_pending AND s.generation=p_generation
    AND NOT EXISTS(SELECT 1 FROM papel_search_consent.at_projection_write w WHERE w.did=p_did);
  UPDATE papel_search_consent.at_profile t SET
    purge_pending=CASE WHEN acknowledged THEN false ELSE t.purge_pending END,
    generation=t.generation+1 WHERE t.did=p_did;
  RETURN CASE WHEN acknowledged THEN 'acknowledged' ELSE 'pending' END;
END
$$;

-- Cut over the restricted role; a legacy worker must not bypass claims.
REVOKE EXECUTE ON FUNCTION papel_search_consent.acknowledge_purge(text,text,bigint)
  FROM papel_search_consent_purger;
REVOKE ALL ON FUNCTION papel_search_consent.claim_profile_purge(text,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION papel_search_consent.finish_profile_purge(text,uuid,bigint,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION papel_search_consent.claim_profile_purge(text,uuid) TO papel_search_consent_purger;
GRANT EXECUTE ON FUNCTION papel_search_consent.finish_profile_purge(text,uuid,bigint,boolean) TO papel_search_consent_purger;
REVOKE ALL ON FUNCTION papel_search_consent.record_profile_purge_step(text,uuid,bigint,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION papel_search_consent.list_confirmed_profile_purges(text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION papel_search_consent.record_profile_purge_step(text,uuid,bigint,text) TO papel_search_consent_purger;
GRANT EXECUTE ON FUNCTION papel_search_consent.list_confirmed_profile_purges(text,integer) TO papel_search_consent_purger;
COMMIT;
