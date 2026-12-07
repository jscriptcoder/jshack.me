-- hireme contracts: a job wanted within hours.
--
-- Some jobs must be finished within hours of the accept. The deadline is stored, not
-- scheduled: the accept writes when the job is due and the client's word for a job let run
-- past it, and every door a handle comes through closes its overdue job first, in the same
-- transaction under the lock on its `email_accounts` row. Nothing runs on a timer, so a job
-- nobody looks at stays accepted past its time until its contractor next reads the board,
-- accepts, drops or mails a client, and then closes as it would have.
--
-- An overdue job closes as a drop: `abandoned`, counting against standing, its slot held for
-- a day. The day is counted from when it fell due, not from when it was noticed, so a
-- contractor back days later finds the slot already free. The client's word lands with it.
--
-- hireme_missions gains:
--   due_at        when the job is due, or NULL for a job without a deadline
--   late_sender   the client's word on a job let run past its time, composed by the server at
--   late_subject  the accept since the store cannot word a client's reply; NULL with no
--   late_body     deadline
--
-- hireme_close_overdue(handle) closes the handle's overdue jobs and lands their words,
-- answering the numbers it closed. It takes the handle's lock itself, so every caller holds it
-- from then on, and two reads at once close a job once.
--
-- hireme_post_offers, hireme_accept, hireme_drop and hireme_proof_open call it first.
-- hireme_post_offers answers the current job's `due_at` beside the rest; hireme_accept takes
-- the due time and the late word (empty strings for none, since it stays STRICT); and
-- hireme_proof_open answers `late`, the jobs it just closed, so the client's door says
-- nothing more about one.

ALTER TABLE hireme_missions
  ADD COLUMN due_at       TIMESTAMPTZ,
  ADD COLUMN late_sender  TEXT,
  ADD COLUMN late_subject TEXT,
  ADD COLUMN late_body    TEXT;

CREATE FUNCTION hireme_close_overdue(overdue_handle TEXT)
RETURNS INTEGER[]
LANGUAGE plpgsql
STRICT
SET search_path = public
AS $$
DECLARE
  overdue  hireme_missions%ROWTYPE;
  closed   INTEGER[] := '{}';
BEGIN
  PERFORM 1 FROM email_accounts WHERE handle = overdue_handle FOR UPDATE;
  IF NOT FOUND THEN
    RETURN closed;
  END IF;

  FOR overdue IN
    UPDATE hireme_missions SET state = 'abandoned', closed_at = due_at
    WHERE handle = overdue_handle AND state = 'accepted' AND due_at <= now()
    RETURNING *
  LOOP
    INSERT INTO email_messages (handle, number, sender, subject, body)
    SELECT overdue_handle, next_number, overdue.late_sender, overdue.late_subject, overdue.late_body
    FROM email_accounts
    WHERE handle = overdue_handle;
    UPDATE email_accounts SET next_number = next_number + 1 WHERE handle = overdue_handle;
    closed := closed || overdue.number;
  END LOOP;

  RETURN closed;
END;
$$;

REVOKE EXECUTE ON FUNCTION hireme_close_overdue(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION hireme_close_overdue(TEXT) TO service_role;

-- As 20261208000000_hireme_standing, closing an overdue job first and answering `due_at`.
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

  PERFORM hireme_close_overdue(post_handle);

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
    'due_at', (
      SELECT due_at FROM hireme_missions WHERE handle = post_handle AND state = 'accepted'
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

-- As 20261116000000_hireme_accept_attachment, closing an overdue job first and holding the new
-- one due when it has a deadline. An empty due time means none, and then no late word is kept.
DROP FUNCTION hireme_accept(TEXT, INTEGER, TEXT, TEXT, TEXT, TEXT, TEXT);

CREATE FUNCTION hireme_accept(
  accept_handle            TEXT,
  accept_number            INTEGER,
  mail_sender              TEXT,
  mail_subject             TEXT,
  mail_body                TEXT,
  mail_attachment_name     TEXT,
  mail_attachment_content  TEXT,
  accept_due_at            TEXT,
  late_mail_sender         TEXT,
  late_mail_subject        TEXT,
  late_mail_body           TEXT
)
RETURNS TEXT
LANGUAGE plpgsql
STRICT
SET search_path = public
AS $$
DECLARE
  contractor  email_accounts%ROWTYPE;
  carries     BOOLEAN := mail_attachment_name <> '';
  timed       BOOLEAN := accept_due_at <> '';
BEGIN
  SELECT * INTO contractor FROM email_accounts WHERE handle = accept_handle FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'gone';
  END IF;

  PERFORM hireme_close_overdue(accept_handle);
  -- A late word just landed takes a number, so the briefing is numbered after it.
  SELECT * INTO contractor FROM email_accounts WHERE handle = accept_handle;

  IF EXISTS (
    SELECT 1 FROM hireme_missions WHERE handle = accept_handle AND state = 'accepted'
  ) THEN
    RETURN 'busy';
  END IF;

  UPDATE hireme_missions SET
    state = 'accepted',
    accepted_at = now(),
    due_at = CASE WHEN timed THEN accept_due_at::timestamptz END,
    late_sender = CASE WHEN timed THEN late_mail_sender END,
    late_subject = CASE WHEN timed THEN late_mail_subject END,
    late_body = CASE WHEN timed THEN late_mail_body END
  WHERE number = accept_number
    AND handle = accept_handle
    AND state = 'offered'
    AND posted_at > now() - INTERVAL '24 hours';
  IF NOT FOUND THEN
    RETURN 'gone';
  END IF;

  INSERT INTO email_messages (
    handle, number, sender, subject, body, attachment_name, attachment_content
  )
  VALUES (
    accept_handle, contractor.next_number, mail_sender, mail_subject, mail_body,
    CASE WHEN carries THEN mail_attachment_name END,
    CASE WHEN carries THEN mail_attachment_content END
  );
  UPDATE email_accounts SET next_number = next_number + 1 WHERE handle = accept_handle;

  RETURN 'accepted';
END;
$$;

REVOKE EXECUTE ON FUNCTION hireme_accept(
  TEXT, INTEGER, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION hireme_accept(
  TEXT, INTEGER, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT
) TO service_role;

-- As 20261102000000_hireme_contracts, closing an overdue job first: a job that ran past its time
-- is no longer there to drop.
CREATE OR REPLACE FUNCTION hireme_drop(
  drop_handle   TEXT,
  drop_number   INTEGER,
  mail_sender   TEXT,
  mail_subject  TEXT,
  mail_body     TEXT
)
RETURNS TEXT
LANGUAGE plpgsql
STRICT
SET search_path = public
AS $$
DECLARE
  contractor  email_accounts%ROWTYPE;
BEGIN
  SELECT * INTO contractor FROM email_accounts WHERE handle = drop_handle FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'no_contract';
  END IF;

  PERFORM hireme_close_overdue(drop_handle);
  -- A late word just landed takes a number, so the client's line is numbered after it.
  SELECT * INTO contractor FROM email_accounts WHERE handle = drop_handle;

  UPDATE hireme_missions SET state = 'abandoned', closed_at = now()
  WHERE number = drop_number AND handle = drop_handle AND state = 'accepted';
  IF NOT FOUND THEN
    RETURN 'no_contract';
  END IF;

  INSERT INTO email_messages (handle, number, sender, subject, body)
  VALUES (drop_handle, contractor.next_number, mail_sender, mail_subject, mail_body);
  UPDATE email_accounts SET next_number = next_number + 1 WHERE handle = drop_handle;

  RETURN 'dropped';
END;
$$;

-- As 20261103000000_hireme_completion, closing an overdue job once the sender is known and the
-- send counted, and answering which jobs that closed.
CREATE OR REPLACE FUNCTION hireme_proof_open(
  open_handle        TEXT,
  open_password_md5  TEXT,
  open_player_key    TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
STRICT
SET search_path = public
AS $$
DECLARE
  checked  TEXT;
  late     INTEGER[];
BEGIN
  checked := email_check_password(open_handle, open_password_md5, open_player_key);
  IF checked <> 'ok' THEN
    RETURN jsonb_build_object('outcome', checked);
  END IF;

  IF NOT email_count_send(open_player_key) THEN
    RETURN jsonb_build_object('outcome', 'send_limited');
  END IF;

  late := hireme_close_overdue(open_handle);

  RETURN jsonb_build_object(
    'outcome', 'opened',
    'jobs', coalesce(
      (
        SELECT jsonb_agg(jsonb_build_object('number', number, 'state', state) ORDER BY number)
        FROM hireme_missions
        WHERE handle = open_handle AND state IN ('accepted', 'completed')
      ),
      '[]'::jsonb
    ),
    'late', to_jsonb(late)
  );
END;
$$;
