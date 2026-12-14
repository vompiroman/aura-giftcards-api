-- Blocked partner top-ups: space out and share the retries of the
-- administrator alert. The deposit status, its amounts and the wallet are not
-- touched; only the alert bookkeeping changes.
--
-- Before: a failed delivery released the lease at once and the retry job read
-- the 12 oldest undelivered alerts. A Discord outage or a message Discord kept
-- refusing made those 12 fail on every run, and the alerts behind them waited.

-- After a failed delivery the end of the lease becomes the earliest next
-- attempt: 1, 2, 4, 8, 16, 32 minutes, then every hour. The claim and the
-- operations wake-up already wait for amount_alert_claimed_until <= now().
create or replace function public.finish_wallet_amount_alert(p_id uuid, p_claim uuid, p_sent boolean)
returns boolean language sql security invoker set search_path = '' as $$
  with finished as (
    update public.wallet_transactions
       set amount_alert_sent_at = case when p_sent then now() end,
           amount_alert_claim = null,
           amount_alert_claimed_until = case
             when p_sent then null
             else now() + least(
               interval '1 minute' * power(2, least(greatest(amount_alert_attempts, 1) - 1, 6)),
               interval '1 hour')
           end
     where id = p_id and amount_alert_claim = p_claim and amount_alert_sent_at is null
    returning 1
  )
  select exists (select 1 from finished);
$$;

-- The alerts that are due, least attempted first, so that alerts Discord keeps
-- refusing cannot hold back the others.
create function public.due_wallet_amount_alerts(p_limit integer)
returns uuid[] language sql stable security invoker set search_path = '' as $$
  select coalesce(array_agg(due.id order by due.amount_alert_attempts, due.blocked_at, due.id), '{}'::uuid[])
  from (
    select id, amount_alert_attempts, blocked_at
      from public.wallet_transactions
     where kind = 'DEPOSIT' and status = 'BLOCKED' and amount_alert_sent_at is null
       and (amount_alert_claimed_until is null or amount_alert_claimed_until <= now())
     order by amount_alert_attempts, blocked_at, id
     limit least(greatest(coalesce(p_limit, 12), 1), 100)
  ) due;
$$;

revoke all on function public.finish_wallet_amount_alert(uuid,uuid,boolean), public.due_wallet_amount_alerts(integer)
  from public, anon, authenticated;
grant execute on function public.finish_wallet_amount_alert(uuid,uuid,boolean), public.due_wallet_amount_alerts(integer)
  to service_role;
