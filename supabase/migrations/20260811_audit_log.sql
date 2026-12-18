-- Facility Command — Audit trail
-- Run this once in the Supabase SQL Editor. Safe to re-run (IF NOT EXISTS).
--
-- Central log of compliance-relevant actions across the app: who did what,
-- to which record, when. Viewed from the admin-only Audit Trail tab.
-- Scope (by design, not exhaustive): user management changes, asset
-- create/edit/delete/status, work order creation + status changes,
-- maintenance log approvals/rejections, breakdown/issue approval chain,
-- ticket creation/closure, checklist completions, PM auto-generation/
-- auto-close, purchase order + stock adjustment approvals, and site
-- document uploads. Minor field-level edits (e.g. renaming a vendor's
-- phone number) are intentionally not logged — this covers what a quality
-- audit actually asks about, not every keystroke.

create table if not exists audit_log (
  id text primary key,
  entity_type text not null, -- 'user' | 'asset' | 'work_order' | 'maintenance_log' | 'breakdown' | 'issue' | 'ticket' | 'checklist_execution' | 'purchase_order' | 'stock_adjustment' | 'site_document'
  entity_id text,
  entity_label text,
  action text not null, -- 'created' | 'updated' | 'deleted' | 'status_changed' | 'approved' | 'rejected' | 'closed' | 'generated' | 'uploaded'
  performed_by text,
  performed_by_role text,
  details text,
  site text,
  created_at timestamptz not null default now()
);
create index if not exists idx_audit_log_entity on audit_log(entity_type, entity_id);
create index if not exists idx_audit_log_created on audit_log(created_at desc);
alter table audit_log enable row level security;
drop policy if exists "audit_log_all_authenticated" on audit_log;
create policy "audit_log_all_authenticated" on audit_log for all to authenticated using (true) with check (true);

notify pgrst, 'reload schema';
