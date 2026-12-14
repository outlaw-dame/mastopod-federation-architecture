-- Candidate bounded read interface for public-search consent metadata only.
-- Apply after search-consent-at-profile-v1.sql. No disclosure authority.
BEGIN;
SET LOCAL ROLE papel_search_consent_owner;
CREATE FUNCTION papel_search_consent.read_profiles(p_dids text[])
RETURNS TABLE(did text,state jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF p_dids IS NULL OR cardinality(p_dids)>100 OR
    (cardinality(p_dids)>0 AND array_ndims(p_dids)<>1) OR
    EXISTS(SELECT 1 FROM unnest(p_dids) AS x(id)
      WHERE x.id IS NULL OR octet_length(x.id)>2048 OR x.id !~ '^did:[a-z]+:[A-Za-z0-9._:%-]+$') OR
    cardinality(p_dids)<>(SELECT count(DISTINCT x.id COLLATE "C") FROM unnest(p_dids) AS x(id)) THEN
    RAISE EXCEPTION 'Invalid profile consent batch' USING ERRCODE='22023';
  END IF;
  RETURN QUERY SELECT x.id,
    CASE WHEN t.did IS NULL THEN NULL ELSE papel_search_consent.state_json(t) END
    FROM unnest(p_dids) WITH ORDINALITY AS x(id,ord)
    LEFT JOIN papel_search_consent.at_profile t ON t.did=x.id COLLATE "C"
    ORDER BY x.ord;
END
$$;
REVOKE ALL ON FUNCTION papel_search_consent.read_profiles(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION papel_search_consent.read_profiles(text[]) TO papel_search_consent_reader;
COMMIT;
