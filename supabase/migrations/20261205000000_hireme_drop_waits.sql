-- hireme contracts: a dropped job holds its slot on the board for 24 hours.
--
-- Dropping a contract used to free its slot at once, so the next read posted a fresh offer
-- in its place, and a contractor could drop their way through the board for better pay.
-- Now a job abandoned less than 24 hours ago counts as a slot held, as an offer and the
-- accepted job do: three drops in a day leave the board empty until the first one's day is
-- up. A completed job frees its slot at once, and an offer that turns over is replaced at
-- once, as before.
--
-- hireme_post_offers answers with the board as before, plus how many slots are waiting:
--   { "offers": [{ "number": n, "ref": r }, ...], "current": n | null, "waiting": w }
-- so the caller, which tops a short board up with fresh draws, stops drawing for slots no
-- draw can fill. Everything else it does is unchanged (see 20261102000000_hireme_contracts):
-- one transaction under the lock on the handle's `email_accounts` row; offers posted 24
-- hours ago or more burned first; a candidate whose number or ref is taken skipped.
--
-- `closed_at` is set by hireme_drop when the job is abandoned, so it is when the slot's day
-- began.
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
    'waiting', slots_waiting
  );
END;
$$;
