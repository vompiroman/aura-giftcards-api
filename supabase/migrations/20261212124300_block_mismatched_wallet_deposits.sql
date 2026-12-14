-- A partner top-up that SlickPay reports as paid with a different or missing
-- amount is blocked: it is never credited and never unlocks the tiers, even
-- if a later observation reports the expected amount. One administrator alert
-- is delivered per blocked deposit; the claim below serialises the webhook,
-- the partner's manual check and the reconciliation job.

alter table public.wallet_transactions
  drop constraint wallet_transactions_status_check;
alter table public.wallet_transactions
  add constraint wallet_transactions_status_check
    check (status in ('PENDING','CONFIRMED','FAILED','BLOCKED'));

alter table public.wallet_transactions
  add column provider_amount numeric(14,2),
  add column blocked_at timestamptz,
  add column amount_alert_claim uuid,
  add column amount_alert_claimed_until timestamptz,
  add column amount_alert_attempts integer not null default 0,
  add column amount_alert_sent_at timestamptz;

alter table public.wallet_transactions
  add constraint wallet_transactions_blocked_check
    check (status <> 'BLOCKED' or (kind = 'DEPOSIT' and blocked_at is not null));

create index wallet_blocked_alerts_pending on public.wallet_transactions(blocked_at)
  where status = 'BLOCKED' and amount_alert_sent_at is null;

create or replace function public.observe_wallet_deposit(p_id uuid, p_invoice text, p_provider_state text, p_amount numeric)
returns text language plpgsql security invoker set search_path = '' as $$
declare v_tx public.wallet_transactions%rowtype; v_balance numeric;
begin
  select * into v_tx from public.wallet_transactions where id=p_id and kind='DEPOSIT' for update;
  if not found or v_tx.provider_invoice_id is null or v_tx.provider_invoice_id is distinct from p_invoice then
    raise exception 'WALLET_INVOICE_MISMATCH';
  end if;
  -- A blocked deposit stays blocked: only a person may decide what to do with it.
  if v_tx.status in ('CONFIRMED','BLOCKED') then return v_tx.status; end if;
  update public.wallet_transactions set checked_at=now() where id=p_id;
  if p_provider_state='failed' then
    update public.wallet_transactions set status='FAILED' where id=p_id;
    return 'FAILED';
  end if;
  if p_provider_state is distinct from 'paid' then return v_tx.status; end if;
  if p_amount is null or p_amount is distinct from v_tx.amount then
    update public.wallet_transactions
      set status='BLOCKED', blocked_at=now(), provider_amount=p_amount
      where id=p_id;
    return 'BLOCKED';
  end if;
  -- The entire credit and the immutable unlock occur in this transaction.
  update public.partner_accounts
    set wallet_balance=wallet_balance+v_tx.amount,
        has_unlocked_tiers=has_unlocked_tiers or v_tx.amount >= public.partner_min_unlock_deposit(),
        partner_tier=public.partner_tier_for(has_unlocked_tiers or v_tx.amount >= public.partner_min_unlock_deposit(), total_spent)
    where user_id=v_tx.user_id returning wallet_balance into v_balance;
  update public.wallet_transactions set status='CONFIRMED', confirmed_at=now(), balance_after=v_balance where id=p_id;
  return 'CONFIRMED';
end $$;

-- Lease the alert of a blocked deposit to one sender. A lease that is not
-- completed (process stopped mid-send) expires and the alert is retried.
create function public.claim_wallet_amount_alert(p_id uuid)
returns jsonb language sql security invoker set search_path = '' as $$
  update public.wallet_transactions
     set amount_alert_claim = gen_random_uuid(),
         amount_alert_claimed_until = now() + interval '2 minutes',
         amount_alert_attempts = amount_alert_attempts + 1
   where id = p_id and kind = 'DEPOSIT' and status = 'BLOCKED' and amount_alert_sent_at is null
     and (amount_alert_claimed_until is null or amount_alert_claimed_until <= now())
  returning jsonb_build_object('id', id, 'claim', amount_alert_claim,
    'expected_amount', amount, 'received_amount', provider_amount);
$$;

-- Record the outcome of a leased alert. A failed delivery releases the lease
-- so the next webhook, manual check or reconciliation run retries it.
create function public.finish_wallet_amount_alert(p_id uuid, p_claim uuid, p_sent boolean)
returns boolean language sql security invoker set search_path = '' as $$
  with finished as (
    update public.wallet_transactions
       set amount_alert_sent_at = case when p_sent then now() end,
           amount_alert_claim = null,
           amount_alert_claimed_until = null
     where id = p_id and amount_alert_claim = p_claim and amount_alert_sent_at is null
    returning 1
  )
  select exists (select 1 from finished);
$$;

revoke all on function public.claim_wallet_amount_alert(uuid), public.finish_wallet_amount_alert(uuid,uuid,boolean)
  from public, anon, authenticated;
grant execute on function public.claim_wallet_amount_alert(uuid), public.finish_wallet_amount_alert(uuid,uuid,boolean)
  to service_role;
