-- Isolated candidate. Same PostgreSQL consent authority, AP-specific
-- observation semantics. No deployment, automatic regrant or live admission.
BEGIN;
SET LOCAL ROLE papel_search_consent_owner;
CREATE TABLE papel_search_consent.ap_origin (
  object_uri text COLLATE "C" PRIMARY KEY CHECK (octet_length(object_uri)<=2048 AND object_uri LIKE 'https://%'),
  actor_uri text COLLATE "C" NOT NULL CHECK (octet_length(actor_uri)<=2048 AND actor_uri LIKE 'https://%'),
  decision text NOT NULL CHECK (decision IN ('allow','deny')),
  digest text NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
  generation bigint NOT NULL CHECK (generation>0),
  CHECK (actor_uri<>object_uri)
);
REVOKE ALL ON papel_search_consent.ap_origin FROM PUBLIC;
CREATE FUNCTION papel_search_consent.observe_ap_origin(
  p_actor text,p_object text,p_decision text,p_digest text,p_expected bigint
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE s papel_search_consent.ap_origin;
BEGIN
  IF p_actor IS NULL OR p_object IS NULL OR p_actor=p_object OR
     octet_length(p_actor)>2048 OR octet_length(p_object)>2048 OR
     p_actor NOT LIKE 'https://%' OR p_object NOT LIKE 'https://%' OR
     p_decision IS NULL OR p_decision NOT IN ('allow','deny') OR
     p_digest IS NULL OR p_digest !~ '^[a-f0-9]{64}$' OR
     (p_expected IS NOT NULL AND p_expected<=0) THEN
    RAISE EXCEPTION 'Invalid AP origin observation' USING ERRCODE='22023';
  END IF;
  IF p_expected IS NULL OR p_decision='deny' THEN
    INSERT INTO papel_search_consent.ap_origin(object_uri,actor_uri,decision,digest,generation)
      VALUES(p_object,p_actor,p_decision,p_digest,1) ON CONFLICT(object_uri) DO NOTHING;
  END IF;
  SELECT * INTO s FROM papel_search_consent.ap_origin t WHERE t.object_uri=p_object FOR UPDATE;
  IF NOT FOUND OR s.actor_uri<>p_actor THEN RETURN NULL; END IF;
  -- Denials are sticky; no arrival timestamp, remote timestamp or automatic
  -- allow can erase them. Historical positive observations cannot regrant.
  IF s.decision='allow' AND p_decision='deny' THEN
    UPDATE papel_search_consent.ap_origin t SET decision='deny',digest=p_digest,generation=t.generation+1
      WHERE t.object_uri=p_object RETURNING * INTO STRICT s;
  ELSIF s.decision='allow' AND p_decision='allow' AND s.digest<>p_digest THEN
    IF s.generation IS DISTINCT FROM p_expected THEN RETURN NULL; END IF;
    UPDATE papel_search_consent.ap_origin t SET digest=p_digest,generation=t.generation+1
      WHERE t.object_uri=p_object RETURNING * INTO STRICT s;
  END IF;
  RETURN jsonb_build_object('actorUri',s.actor_uri,'objectUri',s.object_uri,
    'decision',s.decision,'digest',s.digest,'generation',s.generation::text);
END
$$;
REVOKE ALL ON FUNCTION papel_search_consent.observe_ap_origin(text,text,text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION papel_search_consent.observe_ap_origin(text,text,text,text,bigint)
  TO papel_search_consent_observer;
CREATE FUNCTION papel_search_consent.read_ap_origin(p_actor text,p_object text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $ap_read$
  SELECT jsonb_build_object('actorUri',t.actor_uri,'objectUri',t.object_uri,
    'decision',t.decision,'digest',t.digest,'generation',t.generation::text)
  FROM papel_search_consent.ap_origin t
  WHERE t.object_uri=p_object AND t.actor_uri=p_actor
$ap_read$;
REVOKE ALL ON FUNCTION papel_search_consent.read_ap_origin(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION papel_search_consent.read_ap_origin(text,text)
  TO papel_search_consent_reader;
COMMIT;
