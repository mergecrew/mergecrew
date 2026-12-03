-- GitHub App installation binding hardening (follow-up to
-- 20261126100000_org_github_installations).
--
-- 1. Bindings record how they were proven:
--      verified_at        set when the install flow proved (via a GitHub
--                         user-to-server token) that the installing user
--                         can access the installation. Rows the earlier
--                         backfill created from existing data have
--                         created_by_user_id NULL and stay unverified;
--                         the API, runner and orchestrator treat an
--                         unverified binding as unbound, so a backfill that
--                         bound an installation to the wrong org can't be
--                         used. The owner re-runs the install flow.
--      admin_verified_at  set when the binder was also proven to
--                         administer the installation's GitHub account.
--                         Bindings without it can be re-claimed by a
--                         verified admin (anti-squatting).
--      account_type       'User' | 'Organization'.
--
-- 2. connected_repos / tracker_targets / deploy_targets get
--    disabled_at + disabled_reason. Rows that point at an installation not
--    (verified-)bound to the row's own org are switched off here; the
--    runner ignores disabled rows and saving the row again clears it.
--    Only real installation ids (positive integers) are considered; the
--    dev placeholders ('manual', the demo seed's '0') never mint tokens.
--
-- RLS: no policy changes (same tenant_isolation policies). Runs as the
-- migrator, which bypasses RLS. Idempotent.

alter table "org_github_installations"
  add column if not exists "verified_at"       timestamptz(6),
  add column if not exists "admin_verified_at" timestamptz(6),
  add column if not exists "account_type"      text;

update "org_github_installations"
   set "verified_at" = "created_at"
 where "verified_at" is null
   and "created_by_user_id" is not null;

alter table "connected_repos"
  add column if not exists "disabled_at"     timestamptz(6),
  add column if not exists "disabled_reason" text;
alter table "tracker_targets"
  add column if not exists "disabled_at"     timestamptz(6),
  add column if not exists "disabled_reason" text;
alter table "deploy_targets"
  add column if not exists "disabled_at"     timestamptz(6),
  add column if not exists "disabled_reason" text;

-- Connected repos whose installation isn't verified-bound to the same org.
update "connected_repos" cr
   set "disabled_at" = now(),
       "disabled_reason" = 'installation_not_bound'
 where cr."disabled_at" is null
   and cr."vcs_provider" = 'github'
   and cr."installation_id" ~ '^[1-9][0-9]*$'
   and not exists (
     select 1 from "org_github_installations" g
      where g."installation_id" = cr."installation_id"
        and g."organization_id" = cr."organization_id"
        and g."verified_at" is not null
   );

-- GitHub Issues trackers must track the project's own, enabled,
-- connected repo.
update "tracker_targets" t
   set "disabled_at" = now(),
       "disabled_reason" = 'tracker_repo_not_connected_repo'
 where t."disabled_at" is null
   and t."adapter_id" = 'github-issues'
   and not exists (
     select 1 from "connected_repos" cr
      where cr."project_id" = t."project_id"
        and cr."organization_id" = t."organization_id"
        and cr."disabled_at" is null
        and lower(cr."repo_full_name") = lower(t."config"->>'repoFullName')
   );

-- GitHub Actions deploy targets carry their own installation id.
update "deploy_targets" d
   set "disabled_at" = now(),
       "disabled_reason" = 'installation_not_bound'
 where d."disabled_at" is null
   and d."adapter_id" = 'github-actions'
   and coalesce(d."config"->>'installationId', '') ~ '^[1-9][0-9]*$'
   and not exists (
     select 1 from "org_github_installations" g
      where g."installation_id" = d."config"->>'installationId'
        and g."organization_id" = d."organization_id"
        and g."verified_at" is not null
   );

do $$
declare
  n_repos int; n_trackers int; n_deploys int; n_unverified int;
begin
  select count(*) into n_repos    from "connected_repos" where "disabled_reason" = 'installation_not_bound';
  select count(*) into n_trackers from "tracker_targets" where "disabled_reason" = 'tracker_repo_not_connected_repo';
  select count(*) into n_deploys  from "deploy_targets"  where "disabled_reason" = 'installation_not_bound';
  select count(*) into n_unverified from "org_github_installations" where "verified_at" is null;
  raise notice 'installation binding hardening: disabled % connected repo(s), % tracker(s), % deploy target(s); % unverified binding(s)',
    n_repos, n_trackers, n_deploys, n_unverified;
end $$;
