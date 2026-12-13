-- Candidate additive recovery read model. Apply after search-consent-at-profile-v1.sql.
-- No new worker, lease, automatic scheduler, or disclosure permission.
BEGIN;
SET LOCAL ROLE papel_search_consent_owner;
CREATE INDEX at_profile_pending_recovery_idx ON papel_search_consent.at_profile(did)
  WHERE purge_pending;
CREATE FUNCTION papel_search_consent.list_pending_profiles(p_after text,p_limit integer)
RETURNS SETOF jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 OR
    (p_after IS NOT NULL AND (octet_length(p_after)>2048 OR p_after !~ '^did:[a-z]+:[A-Za-z0-9._:%-]+$')) THEN
    RAISE EXCEPTION 'Invalid withdrawal recovery page' USING ERRCODE='22023';
  END IF;
  RETURN QUERY SELECT papel_search_consent.state_json(t)
    FROM papel_search_consent.at_profile t
    WHERE t.purge_pending AND (p_after IS NULL OR t.did > p_after COLLATE "C")
    ORDER BY t.did LIMIT p_limit;
END
$$;
REVOKE ALL ON FUNCTION papel_search_consent.list_pending_profiles(text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION papel_search_consent.list_pending_profiles(text,integer) TO papel_search_consent_purger;
COMMIT;
