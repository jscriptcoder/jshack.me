-- hireme contracts: a board knows its contractor's standing.
--
-- A contractor's standing is the contracts their handle completed less the contracts it
-- dropped, ever. The caller turns it into a rank, which decides the hardest job the board
-- offers and is shown on the board. It is counted here, never stored, so contracts completed
-- before this migration count from the first read after it.
--
-- hireme_post_offers answers with the board as before, plus the two counts:
--   { "offers": [...], "current": n | null, "waiting": w, "completed": c, "dropped": d }
-- Everything else it does is unchanged (see 20261205000000_hireme_drop_waits): one
-- transaction under the lock on the handle's `email_accounts` row, so the counts are the ones
-- the posting just saw.
--
-- CREATE OR REPLACE keeps the function's grants: EXECUTE for service_role alone.

CREATE OR REPLACE FUNCTION hireme_post_offers(
  post_handle        TEXT,
  candidate_numbers  INTEGER[],
  candidate_refs     TEXT[]
)
RETURNS JSONB
LANGUAGE plpgsql
STRICT
SET search_path = public
AS $$
DECLARE
  slots_waiting  INTEGER;
  slots_held     INTEGER;
  candidate      INTEGER;
BEGIN
  PERFORM 1 FROM email_accounts WHERE handle = post_handle FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  UPDATE hireme_missions SET state = 'burned'
  WHERE handle = post_handle
    AND state = 'offered'
    AND posted_at <= now() - INTERVAL '24 hours';

  SELECT count(*) INTO slots_waiting
  FROM hireme_missions
  WHERE handle = post_handle
    AND state = 'abandoned'
    AND closed_at > now() - INTERVAL '24 hours';

  SELECT count(*) + slots_waiting INTO slots_held
  FROM hireme_missions
  WHERE handle = post_handle AND state IN ('offered', 'accepted');

  FOR candidate IN 1 .. coalesce(array_length(candidate_numbers, 1), 0) LOOP
    EXIT WHEN slots_held >= 3;
    INSERT INTO hireme_missions (number, handle, state, ref)
    VALUES (candidate_numbers[candidate], post_handle, 'offered', candidate_refs[candidate])
    ON CONFLICT DO NOTHING;
    IF FOUND THEN
      slots_held := slots_held + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'offers', coalesce(
      (
        SELECT jsonb_agg(jsonb_build_object('number', number, 'ref', ref) ORDER BY posted_at, ref)
        FROM hireme_missions
        WHERE handle = post_handle AND state = 'offered'
      ),
      '[]'::jsonb
    ),
    'current', (
      SELECT number FROM hireme_missions WHERE handle = post_handle AND state = 'accepted'
    ),
    'waiting', slots_waiting,
    'completed', (
      SELECT count(*) FROM hireme_missions WHERE handle = post_handle AND state = 'completed'
    ),
    'dropped', (
      SELECT count(*) FROM hireme_missions WHERE handle = post_handle AND state = 'abandoned'
    )
  );
END;
$$;
