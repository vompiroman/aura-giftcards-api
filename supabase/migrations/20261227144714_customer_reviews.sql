begin;

-- One review per customer, tied to a delivered order. Nothing is public until
-- an administrator approves it; the API is the only reader and writer.
create table public.customer_reviews (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references auth.users(id) on delete cascade,
  order_id text not null,
  service text not null check (service in ('netflix', 'spotify', 'crunchyroll', 'snapchat')),
  display_name text not null check (char_length(display_name) between 1 and 40),
  rating smallint not null check (rating between 1 and 5),
  comment text not null check (char_length(comment) between 3 and 500),
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  created_at timestamptz not null default now(),
  moderated_at timestamptz,
  moderated_by uuid
);

create index customer_reviews_status_created
  on public.customer_reviews (status, created_at desc);

alter table public.customer_reviews enable row level security;
revoke all on public.customer_reviews from public, anon, authenticated;
grant select, insert, update, delete on public.customer_reviews to service_role;

comment on table public.customer_reviews is 'Customer reviews, published only after administrator approval.';

commit;
