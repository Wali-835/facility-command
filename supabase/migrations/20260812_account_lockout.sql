-- Facility Command — Account lockout after repeated failed sign-ins
-- Run this once in the Supabase SQL Editor. Safe to re-run (IF NOT EXISTS).
--
-- Tracked and enforced by the secure-login Edge Function (which uses the
-- service-role key to read/update these columns before and after every
-- sign-in attempt, since a not-yet-authenticated client can't do this
-- itself under the normal RLS policy). 3 wrong passwords in a row locks
-- the account; an admin unlocks it from User Management.

alter table user_roles add column if not exists failed_login_attempts int not null default 0;
alter table user_roles add column if not exists locked boolean not null default false;
alter table user_roles add column if not exists locked_at timestamptz;

notify pgrst, 'reload schema';
