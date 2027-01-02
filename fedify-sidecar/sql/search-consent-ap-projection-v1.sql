-- Inactive candidate, layered on the existing AP origin consent authority.
-- No live migration, auto-regrant, expiry or permission to use cached evidence.
BEGIN;
SET LOCAL ROLE papel_search_consent_owner;
ALTER TABLE papel_search_consent.ap_origin
  ADD COLUMN purge_epoch bigint NOT NULL DEFAULT 1 CHECK (purge_epoch>0),
  ADD COLUMN purge_pending boolean NOT NULL DEFAULT false,
  ADD CHECK (decision='deny' OR NOT purge_pending);
-- Existing denied objects may still have a projection from before this fence.
UPDATE papel_search_consent.ap_origin SET purge_pending=true WHERE decision='deny';

CREATE FUNCTION papel_search_consent.ap_mark_withdrawal()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF NEW.decision='deny' THEN
    IF TG_OP='INSERT' THEN
      NEW.purge_pending:=true;
    ELSIF OLD.decision<>'deny' THEN
      NEW.purge_pending:=true;
      NEW.purge_epoch:=OLD.purge_epoch+1;
    END IF;
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION papel_search_consent.ap_mark_withdrawal() FROM PUBLIC;
CREATE TRIGGER ap_mark_withdrawal BEFORE INSERT OR UPDATE OF decision
ON papel_search_consent.ap_origin FOR EACH ROW
EXECUTE FUNCTION papel_search_consent.ap_mark_withdrawal();

-- Durable outstanding operations, not a second consent decision store.
-- Source generation is distinct from purge_epoch (receipt invalidation).
CREATE TABLE papel_search_consent.ap_projection_write (
  object_uri text COLLATE "C" NOT NULL REFERENCES papel_search_consent.ap_origin(object_uri),
  write_id uuid NOT NULL,
  generation bigint NOT NULL CHECK (generation>0),
  digest text NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
  write_epoch bigint NOT NULL CHECK (write_epoch>0),
  PRIMARY KEY(object_uri,write_id)
);
REVOKE ALL ON papel_search_consent.ap_projection_write FROM PUBLIC;

CREATE FUNCTION papel_search_consent.reserve_ap_projection_write(
  p_actor text,p_object text,p_digest text,p_generation bigint,p_write_id uuid
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE s papel_search_consent.ap_origin;
BEGIN
  IF p_actor IS NULL OR p_object IS NULL OR p_digest IS NULL OR
    p_digest !~ '^[a-f0-9]{64}$' OR p_generation IS NULL OR p_generation<=0 OR p_write_id IS NULL THEN
    RAISE EXCEPTION 'Invalid AP projection reservation' USING ERRCODE='22023';
  END IF;
  SELECT * INTO s FROM papel_search_consent.ap_origin t WHERE t.object_uri=p_object FOR UPDATE;
  IF NOT FOUND OR s.actor_uri<>p_actor OR s.decision<>'allow' OR s.purge_pending OR
    s.digest<>p_digest OR s.generation<>p_generation THEN RETURN NULL; END IF;
  IF EXISTS(SELECT 1 FROM papel_search_consent.ap_projection_write w
      WHERE w.object_uri=p_object AND w.write_id=p_write_id) OR
    (SELECT count(*) FROM papel_search_consent.ap_projection_write w WHERE w.object_uri=p_object)>=32
    THEN RETURN NULL; END IF;
  -- Force parent version change for concurrent older snapshots as well.
  UPDATE papel_search_consent.ap_origin t SET purge_epoch=t.purge_epoch+1 WHERE t.object_uri=p_object
    RETURNING * INTO STRICT s;
  INSERT INTO papel_search_consent.ap_projection_write(object_uri,write_id,generation,digest,write_epoch)
    VALUES(p_object,p_write_id,p_generation,p_digest,s.purge_epoch);
  RETURN s.purge_epoch::text;
END
$$;
CREATE FUNCTION papel_search_consent.settle_ap_projection_write(
  p_actor text,p_object text,p_digest text,p_generation bigint,p_write_id uuid,p_write_epoch bigint
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  PERFORM 1 FROM papel_search_consent.ap_origin t
    WHERE t.object_uri=p_object AND t.actor_uri=p_actor FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  DELETE FROM papel_search_consent.ap_projection_write w
    WHERE w.object_uri=p_object AND w.write_id=p_write_id AND w.generation=p_generation AND w.digest=p_digest AND w.write_epoch=p_write_epoch;
  IF NOT FOUND THEN RETURN false; END IF;
  -- A deletion receipt from before even one late write settlement is stale.
  UPDATE papel_search_consent.ap_origin t SET purge_epoch=t.purge_epoch+1 WHERE t.object_uri=p_object;
  RETURN true;
END
$$;

-- A trusted purger gets a receipt epoch, not permission to delete an alias
-- or bypass exact canonical owner/object verification at the projection.
-- Concurrent duplicate deletes are safe only for this sticky-deny scope;
-- no regrant or other document binding is supported by this primitive.
CREATE FUNCTION papel_search_consent.read_ap_pending_purge(p_actor text,p_object text)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT t.purge_epoch::text FROM papel_search_consent.ap_origin t
  WHERE t.object_uri=p_object AND t.actor_uri=p_actor AND t.decision='deny' AND t.purge_pending
$$;
CREATE FUNCTION papel_search_consent.acknowledge_ap_purge(
  p_actor text,p_object text,p_epoch bigint
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE s papel_search_consent.ap_origin;
BEGIN
  SELECT * INTO s FROM papel_search_consent.ap_origin t
    WHERE t.object_uri=p_object AND t.actor_uri=p_actor FOR UPDATE;
  IF NOT FOUND OR s.decision<>'deny' OR NOT s.purge_pending OR s.purge_epoch IS DISTINCT FROM p_epoch
    THEN RETURN false; END IF;
  IF EXISTS(SELECT 1 FROM papel_search_consent.ap_projection_write w WHERE w.object_uri=p_object)
    THEN RETURN false; END IF;
  UPDATE papel_search_consent.ap_origin t SET purge_pending=false,purge_epoch=t.purge_epoch+1
    WHERE t.object_uri=p_object;
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION papel_search_consent.reserve_ap_projection_write(text,text,text,bigint,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION papel_search_consent.settle_ap_projection_write(text,text,text,bigint,uuid,bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION papel_search_consent.read_ap_pending_purge(text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION papel_search_consent.acknowledge_ap_purge(text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION papel_search_consent.reserve_ap_projection_write(text,text,text,bigint,uuid) TO papel_search_consent_writer;
GRANT EXECUTE ON FUNCTION papel_search_consent.settle_ap_projection_write(text,text,text,bigint,uuid,bigint) TO papel_search_consent_writer;
GRANT EXECUTE ON FUNCTION papel_search_consent.read_ap_pending_purge(text,text) TO papel_search_consent_purger;
GRANT EXECUTE ON FUNCTION papel_search_consent.acknowledge_ap_purge(text,text,bigint) TO papel_search_consent_purger;
COMMIT;
