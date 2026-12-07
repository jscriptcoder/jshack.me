-- hireme.io's roll of contractors: the handles with the most work behind them.
--
-- A handle's standing is the contracts it completed less the contracts it dropped, ever,
-- counted here and never stored, as hireme_post_offers counts it for the board. The roll is
-- every handle at standing 1 or more, highest standing first, then most completed, then by
-- handle, and only the first 20:
--   [ { "handle": h, "completed": c, "dropped": d }, ... ]
-- An empty roll is `[]`. The caller turns each standing into its rank's name.
--
-- One read, no lock: a fetch of the roll may miss a job closing as it reads, and the next
-- fetch has it.

CREATE OR REPLACE FUNCTION hireme_contractors()
RETURNS JSONB
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT coalesce(
    jsonb_agg(
      jsonb_build_object('handle', handle, 'completed', completed, 'dropped', dropped)
      ORDER BY completed - dropped DESC, completed DESC, handle
    ),
    '[]'::jsonb
  )
  FROM (
    SELECT handle, completed, dropped
    FROM (
      SELECT
        handle,
        count(*) FILTER (WHERE state = 'completed') AS completed,
        count(*) FILTER (WHERE state = 'abandoned') AS dropped
      FROM hireme_missions
      GROUP BY handle
    ) counted
    WHERE completed - dropped >= 1
    ORDER BY completed - dropped DESC, completed DESC, handle
    LIMIT 20
  ) roll;
$$;

REVOKE EXECUTE ON FUNCTION hireme_contractors() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION hireme_contractors() TO service_role;
