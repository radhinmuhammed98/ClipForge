-- ==============================================================================
-- ClipForge Phase E.2 Follow-Up: Authoritative Role Check in Project Guard Trigger
-- ==============================================================================
-- Ensures authenticated/anon client requests under PostgREST cannot bypass
-- trg_guard_project_client_mutations when request.jwt.claim.role is unset and
-- PostgreSQL CURRENT_USER is 'authenticated' / 'anon'.

CREATE OR REPLACE FUNCTION public.guard_project_client_mutations()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_db_role TEXT := CURRENT_USER::text;
  v_jwt_role TEXT := COALESCE(
    NULLIF(pg_catalog.current_setting('request.jwt.claim.role', true), ''),
    (NULLIF(pg_catalog.current_setting('request.jwt.claims', true), '')::jsonb ->> 'role'),
    ''
  );
BEGIN
  -- Trusted backend roles (service_role API or postgres SECURITY DEFINER / SQL owner)
  IF v_db_role IN ('service_role', 'postgres', 'supabase_admin')
     OR v_jwt_role = 'service_role' THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.storage_path IS NOT NULL THEN
      IF NEW.storage_path LIKE 'external-url://%'
         OR NEW.storage_path LIKE '%..%'
         OR NEW.storage_path NOT LIKE (NEW.user_id::text || '/%') THEN
        RAISE EXCEPTION 'Invalid or unauthorized project storage_path.' USING ERRCODE = '42501';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.storage_path IS DISTINCT FROM OLD.storage_path
       OR NEW.file_size IS DISTINCT FROM OLD.file_size
       OR NEW.source_type IS DISTINCT FROM OLD.source_type
       OR NEW.source_url IS DISTINCT FROM OLD.source_url
       OR NEW.clip_count IS DISTINCT FROM OLD.clip_count
       OR NEW.status IS DISTINCT FROM OLD.status THEN
      RAISE EXCEPTION 'Protected project processing fields cannot be modified directly by client.' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  RETURN NEW;
END;
$$;
