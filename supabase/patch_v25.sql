-- v25 patch. Run ONCE in the Supabase SQL editor (safe to re-run).
-- Watchdog: marks vita upload jobs stuck in "running" for over 15 minutes as failed,
-- so a dead upload can never look like it is still spinning for hours.

create or replace function public.mark_stale_vita_jobs() returns integer
language plpgsql security definer set search_path = public as $$
declare n integer;
begin
  update public.vita_jobs
     set status='failed',
         result='الطلب وقف في النص (بطء أو انقطاع أثناء الرفع). اضغط إعادة المحاولة.',
         updated_at=now()
   where status='running' and updated_at < now() - interval '15 minutes';
  get diagnostics n = row_count;
  return n;
end $$;

revoke all on function public.mark_stale_vita_jobs() from public;
grant execute on function public.mark_stale_vita_jobs() to authenticated;
