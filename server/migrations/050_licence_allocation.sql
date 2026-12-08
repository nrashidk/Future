-- 050: a licence is ALLOCATED to a student before it is used (owner, 2026-12-08).
--
-- Until now a school's licences were one shared pool, checked when an
-- assessment STARTED and spent when the report was made, so students who
-- started together near the end of a balance could finish with more reports
-- than the school had licences (races.mjs R-04, seen on real Postgres). Now a
-- school allocates a licence to a student; it is used when that student's
-- report is generated, and a school cannot allocate more than it has free.
--
-- BACKFILL, so nobody is stranded by the deploy: a student who already holds a
-- repeat permission, or has an assessment in progress (not completed, past
-- step 1, not already charged), is given an allocation -- most recently active
-- first, and never more than the school has free. Unlimited schools need none.
-- Everyone else starts unallocated and the school allocates.
--
-- IDEMPOTENT: an allocated student is skipped, and free capacity counts the
-- allocations already made.

ALTER TABLE organization_members ADD COLUMN IF NOT EXISTS licence_allocated_at timestamp;

WITH free AS (
  SELECT o.id AS organization_id,
         GREATEST(0,
           o.total_licenses + COALESCE(o.reward_credits, 0)
           - o.used_licenses - COALESCE(o.reward_credits_used, 0)
           - (SELECT COUNT(*) FROM organization_members a
               WHERE a.organization_id = o.id AND a.role = 'student'
                 AND a.licence_allocated_at IS NOT NULL)
         ) AS n
    FROM organizations o
   WHERE COALESCE(o.is_unlimited_licenses, false) = false
),
wanting AS (
  SELECT m.id, m.organization_id,
         COALESCE((SELECT MAX(x.updated_at) FROM assessments x
                    WHERE x.user_id = m.user_id AND x.is_completed = false AND x.current_step > 1),
                  m.updated_at) AS last_active
    FROM organization_members m
   WHERE m.role = 'student'
     AND m.licence_allocated_at IS NULL
     AND (
       m.repeat_allowed = true
       OR EXISTS (
         SELECT 1 FROM assessments x
          WHERE x.user_id = m.user_id
            AND x.is_completed = false
            AND x.current_step > 1
            AND NOT EXISTS (SELECT 1 FROM license_consumptions c WHERE c.assessment_id = x.id)
       )
     )
),
ranked AS (
  SELECT w.id, w.organization_id,
         ROW_NUMBER() OVER (PARTITION BY w.organization_id ORDER BY w.last_active DESC NULLS LAST, w.id) AS rn
    FROM wanting w
)
UPDATE organization_members m
   SET licence_allocated_at = NOW()
  FROM ranked r
  JOIN free f ON f.organization_id = r.organization_id
 WHERE m.id = r.id
   AND r.rn <= f.n;

-- DOWN (manual, not run by the runner):
-- ALTER TABLE organization_members DROP COLUMN IF EXISTS licence_allocated_at;
