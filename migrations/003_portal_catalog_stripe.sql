-- Portal-managed catalog kept in step with Stripe Products and Prices.
--
-- The portal is the source of truth. Any change that matters to Stripe bumps products.revision
-- and marks the product 'pending'; src/lib/stripe-catalog.ts then pushes it (right away after an
-- admin edit, and from the 10-minute background job for retries). Triggers do the marking, so no
-- code path (admin pages, scripts, a future QuickBooks import) can forget it.

alter table products
  add column revision               integer not null default 1,
  add column stripe_product_id      text unique,
  add column stripe_price_id        text,         -- current default (list) Price
  add column stripe_price_cents     integer,      -- amount that Price was created with
  add column stripe_sync_status     text not null default 'pending'
                                    check (stripe_sync_status in ('pending', 'syncing', 'synced', 'failed')),
  add column stripe_sync_attempts   integer not null default 0,
  add column stripe_sync_error      text,
  add column stripe_synced_at       timestamptz,
  -- When pending: earliest next try. When syncing: the claim's lease expiry.
  add column stripe_next_attempt_at timestamptz default now();
create index products_stripe_sync_idx on products (stripe_next_attempt_at)
  where stripe_sync_status in ('pending', 'syncing');

-- Customer-specific ("contract") Stripe Prices.
alter table customer_prices
  add column stripe_price_id    text,
  add column stripe_price_cents integer;

-- Explicit assignment: the product shows in this customer's catalog (at the list price unless
-- customer_prices has a price for it).
create table customer_products (
  customer_id bigint not null references customers (id) on delete cascade,
  product_id  bigint not null references products (id) on delete cascade,
  assigned_by bigint references users (id) on delete set null,
  created_at  timestamptz not null default now(),
  primary key (customer_id, product_id)
);
create index customer_products_product_idx on customer_products (product_id);

-- Contract Prices whose customer_prices row was removed: the sync archives them in Stripe.
create table stripe_price_retirements (
  stripe_price_id text primary key,
  product_id      bigint not null,   -- no FK: the row must outlive a product delete
  created_at      timestamptz not null default now(),
  done_at         timestamptz
);
create index stripe_price_retirements_open_idx on stripe_price_retirements (product_id) where done_at is null;

-- Who changed what, for the product history panel.
create table product_changes (
  id         bigserial primary key,
  product_id bigint not null references products (id) on delete cascade,
  user_id    bigint references users (id) on delete set null,
  changes    jsonb not null,          -- {"List price": ["12.00", "13.50"], ...}
  created_at timestamptz not null default now()
);
create index product_changes_product_idx on product_changes (product_id, created_at desc);

-- A product edit that Stripe cares about: bump the revision and queue a sync. A sync that is
-- running keeps its claim; it sees the new revision when it finishes and queues itself again.
create function products_stripe_dirty() returns trigger language plpgsql as $$
begin
  if (new.name, new.description, new.sku, new.oem_equivalent, new.color, new.yield_pages, new.list_price, new.active)
     is distinct from
     (old.name, old.description, old.sku, old.oem_equivalent, old.color, old.yield_pages, old.list_price, old.active) then
    new.revision := old.revision + 1;
    if old.stripe_sync_status <> 'syncing' then
      new.stripe_sync_status := 'pending';
      new.stripe_sync_attempts := 0;
      new.stripe_sync_error := null;
      new.stripe_next_attempt_at := now();
    end if;
  end if;
  return new;
end $$;
create trigger products_stripe_dirty before update on products
  for each row execute function products_stripe_dirty();

-- A contract price added, changed or removed: queue its product, and remember removed Prices.
create function customer_prices_stripe_dirty() returns trigger language plpgsql as $$
declare
  pid bigint;
begin
  if tg_op = 'UPDATE' and new.unit_price is not distinct from old.unit_price then
    return null;  -- e.g. the sync saving stripe_price_id
  end if;
  if tg_op = 'DELETE' then
    pid := old.product_id;
    if old.stripe_price_id is not null then
      insert into stripe_price_retirements (stripe_price_id, product_id)
      values (old.stripe_price_id, old.product_id) on conflict do nothing;
    end if;
  else
    pid := new.product_id;
  end if;
  update products set
    revision = revision + 1,
    stripe_sync_status     = case when stripe_sync_status = 'syncing' then 'syncing' else 'pending' end,
    stripe_sync_attempts   = case when stripe_sync_status = 'syncing' then stripe_sync_attempts else 0 end,
    stripe_sync_error      = case when stripe_sync_status = 'syncing' then stripe_sync_error end,
    stripe_next_attempt_at = case when stripe_sync_status = 'syncing' then stripe_next_attempt_at else now() end
  where id = pid;
  return null;
end $$;
create trigger customer_prices_stripe_dirty after insert or update or delete on customer_prices
  for each row execute function customer_prices_stripe_dirty();

-- Products a customer already has a price for count as assigned.
insert into customer_products (customer_id, product_id, assigned_by)
select customer_id, product_id, updated_by from customer_prices
on conflict do nothing;

alter table customer_products        enable row level security;
alter table stripe_price_retirements enable row level security;
alter table product_changes          enable row level security;
