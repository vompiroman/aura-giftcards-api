-- Cancelling an order places its Netflix profiles in a cleanup queue. A
-- queued profile keeps is_used = true, so every assignment path, stock count
-- and automatic job (which all require is_used = false) ignores it until an
-- administrator confirms the cleanup. The payment is left untouched.

alter table public.inventory
  add column cleanup_order_id text,
  add column cleanup_requested_at timestamptz,
  add column restocked_at timestamptz,
  add column restocked_by uuid;

alter table public.inventory
  add constraint inventory_cleanup_state_check
    check (cleanup_requested_at is null
      or (is_used and assigned_order_id is null and cleanup_order_id is not null));

create index inventory_cleanup_queue on public.inventory(cleanup_requested_at)
  where cleanup_requested_at is not null;

-- Cancels an order and queues its Netflix profiles in one transaction. A paid
-- renewal of the same customer that is still pending or active keeps the
-- profiles it needs. A replayed cancellation changes nothing.
create function public.cancel_order_with_profile_cleanup(p_order_id text, p_revision integer)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  v_order public.orders%rowtype;
  v_renewal public.orders%rowtype;
  v_renewal_needed integer := 0;
  v_preserved uuid[] := '{}'::uuid[];
  v_cleanup uuid[] := '{}'::uuid[];
begin
  select * into v_order from public.orders where order_id = p_order_id for update;
  if not found then return jsonb_build_object('result', 'not_found'); end if;
  if v_order.status = 'cancelled' then
    return jsonb_build_object('result', 'already_cancelled', 'order_id', p_order_id,
      'cleanup_inventory_ids', '[]'::jsonb, 'preserved_inventory_ids', '[]'::jsonb);
  end if;
  if p_revision is not null and v_order.activation_revision is distinct from p_revision then
    return jsonb_build_object('result', 'revision_changed');
  end if;

  select r.* into v_renewal
    from public.orders r
   where r.renewal_order_id = p_order_id
     and r.payment_status = 'paid' and r.status in ('pending', 'active')
     and pg_catalog.lower(pg_catalog.btrim(coalesce(r.assigned_email, '')))
       = pg_catalog.lower(pg_catalog.btrim(coalesce(v_order.assigned_email, '')))
   order by r.created_at desc, r.order_id
   limit 1
   for update;
  if found then
    select coalesce(pg_catalog.sum(greatest(coalesce((elem->>'quantity')::int, 1), 1)), 0)::int
      into v_renewal_needed
      from pg_catalog.jsonb_array_elements(
        case when pg_catalog.jsonb_typeof(v_renewal.items) = 'array' then v_renewal.items else '[]'::jsonb end
      ) elem
     where pg_catalog.lower(coalesce(elem->>'name', elem->>'service', '')) like '%netflix%';
    v_renewal_needed := v_renewal_needed - (
      select count(*)::int from public.inventory i
       where i.assigned_order_id = v_renewal.order_id and i.is_used
         and pg_catalog.lower(pg_catalog.btrim(i.service)) = 'netflix');
    if v_renewal_needed > 0 then
      v_preserved := array(
        select i.id from public.inventory i
         where i.assigned_order_id = p_order_id and i.is_used
           and pg_catalog.lower(pg_catalog.btrim(i.service)) = 'netflix'
         order by i.created_at, i.id
         limit v_renewal_needed
         for update);
      update public.inventory
         set assigned_order_id = v_renewal.order_id,
             assigned_user_id = v_renewal.assigned_email,
             assigned_at = pg_catalog.now()
       where id = any(v_preserved);
    end if;
  end if;

  with queued as (
    update public.inventory
       set assigned_order_id = null,
           assigned_user_id = null,
           cleanup_order_id = p_order_id,
           cleanup_requested_at = pg_catalog.now(),
           restocked_at = null,
           restocked_by = null
     where assigned_order_id = p_order_id and is_used
       and pg_catalog.lower(pg_catalog.btrim(service)) = 'netflix'
    returning id
  )
  select coalesce(pg_catalog.array_agg(id), '{}'::uuid[]) into v_cleanup from queued;

  -- No code request may start or finish from the cancelled order.
  delete from public.netflix_login_requests where order_id = p_order_id;

  update public.orders
     set status = 'cancelled',
         payment_status = case when payment_status = 'paid' then 'paid' else 'failed' end
   where order_id = p_order_id;

  return jsonb_build_object(
    'result', 'cancelled',
    'order_id', p_order_id,
    'cleanup_inventory_ids', pg_catalog.to_jsonb(v_cleanup),
    'preserved_inventory_ids', pg_catalog.to_jsonb(v_preserved),
    'renewal_order_id', case when pg_catalog.cardinality(v_preserved) > 0 then v_renewal.order_id end
  );
end $$;

-- Returns a cleaned profile to the stock exactly once and records who did it.
create function public.restock_cleaned_netflix_profile(p_inventory_id uuid, p_admin uuid)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  v_item public.inventory%rowtype;
  v_live_order text;
begin
  if p_admin is null then raise exception 'ADMIN_REQUIRED'; end if;
  select * into v_item from public.inventory where id = p_inventory_id for update;
  if not found then return jsonb_build_object('result', 'not_found'); end if;
  if v_item.cleanup_requested_at is null then
    return jsonb_build_object('result',
      case when v_item.restocked_at is not null then 'already_restocked' else 'not_awaiting_cleanup' end);
  end if;

  -- A renewal of the cancelled order that was paid afterwards and still lacks
  -- a profile relies on this one: it cannot return to the stock while that
  -- order is live.
  select r.order_id into v_live_order
    from public.orders r
   where r.renewal_order_id = v_item.cleanup_order_id
     and r.payment_status = 'paid' and r.status in ('pending', 'active')
     and (
       select coalesce(pg_catalog.sum(greatest(coalesce((elem->>'quantity')::int, 1), 1)), 0)::int
         from pg_catalog.jsonb_array_elements(
           case when pg_catalog.jsonb_typeof(r.items) = 'array' then r.items else '[]'::jsonb end
         ) elem
        where pg_catalog.lower(coalesce(elem->>'name', elem->>'service', '')) like '%netflix%'
     ) > (
       select count(*)::int from public.inventory i
        where i.assigned_order_id = r.order_id and i.is_used
          and pg_catalog.lower(pg_catalog.btrim(i.service)) = 'netflix'
     )
   order by r.created_at desc
   limit 1;
  if found then
    return jsonb_build_object('result', 'in_use', 'order_id', v_live_order);
  end if;

  update public.inventory
     set is_used = false,
         assigned_at = null,
         cleanup_order_id = null,
         cleanup_requested_at = null,
         restocked_at = pg_catalog.now(),
         restocked_by = p_admin
   where id = p_inventory_id;

  return jsonb_build_object(
    'result', 'restocked',
    'inventory_id', v_item.id,
    'cancelled_order_id', v_item.cleanup_order_id,
    'cleanup_requested_at', v_item.cleanup_requested_at
  );
end $$;

revoke all on function public.cancel_order_with_profile_cleanup(text, integer),
  public.restock_cleaned_netflix_profile(uuid, uuid) from public, anon, authenticated;
grant execute on function public.cancel_order_with_profile_cleanup(text, integer),
  public.restock_cleaned_netflix_profile(uuid, uuid) to service_role;
