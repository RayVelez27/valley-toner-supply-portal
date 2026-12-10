-- Valley Toner Supply customer portal: initial schema.

create table customers (
  id                 bigserial primary key,
  qbo_customer_id    text unique,
  company_name       text not null,
  billing_email      text,
  ship_to            jsonb not null default '{}'::jsonb,
  stripe_customer_id text,
  active             boolean not null default true,   -- mirrors QuickBooks "Active"
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);

create table users (
  id            bigserial primary key,
  customer_id   bigint references customers (id) on delete cascade,
  email         text not null,
  name          text not null default '',
  role          text not null default 'customer' check (role in ('customer', 'admin')),
  active        boolean not null default true,
  last_login_at timestamptz,
  created_at    timestamptz not null default now(),
  check (role = 'admin' or customer_id is not null)
);
create unique index users_email_key on users (lower(email));

create table login_tokens (
  token_hash text primary key,
  user_id    bigint not null references users (id) on delete cascade,
  expires_at timestamptz not null,
  used_at    timestamptz,
  created_at timestamptz not null default now()
);

create table products (
  id             bigserial primary key,
  qbo_item_id    text unique,
  sku            text not null default '',
  name           text not null,
  description    text not null default '',
  list_price     numeric(10, 2) not null default 0,
  oem_equivalent text not null default '',
  color          text check (color in ('black', 'cyan', 'magenta', 'yellow')),
  yield_pages    integer,
  active         boolean not null default true,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

create table customer_prices (
  customer_id bigint not null references customers (id) on delete cascade,
  product_id  bigint not null references products (id) on delete cascade,
  unit_price  numeric(10, 2) not null check (unit_price >= 0),
  updated_by  bigint references users (id) on delete set null,
  updated_at  timestamptz not null default now(),
  primary key (customer_id, product_id)
);

-- Line items imported from QuickBooks Invoices and SalesReceipts.
create table purchase_history (
  id           bigserial primary key,
  customer_id  bigint not null references customers (id) on delete cascade,
  product_id   bigint not null references products (id) on delete cascade,
  qbo_txn_type text not null check (qbo_txn_type in ('Invoice', 'SalesReceipt')),
  qbo_txn_id   text not null,
  qbo_line_id  text not null,
  doc_number   text,
  txn_date     date not null,
  qty          numeric(10, 2) not null,
  unit_price   numeric(10, 2) not null,
  unique (qbo_txn_type, qbo_txn_id, qbo_line_id)
);
create index purchase_history_customer_idx on purchase_history (customer_id, txn_date desc);
create index purchase_history_txn_idx on purchase_history (qbo_txn_id);

create table orders (
  id                    bigserial primary key,
  customer_id           bigint not null references customers (id),
  user_id               bigint references users (id) on delete set null,
  status                text not null default 'pending_payment'
                        check (status in ('pending_payment', 'paid', 'fulfilled', 'expired', 'cancelled')),
  po_number             text not null default '',
  notes                 text not null default '',
  subtotal              numeric(10, 2) not null,
  shipping              numeric(10, 2) not null default 0,
  tax                   numeric(10, 2) not null default 0,
  total                 numeric(10, 2) not null,
  stripe_session_id     text unique,
  stripe_payment_intent text,
  qbo_sync_status       text not null default 'none'
                        check (qbo_sync_status in ('none', 'pending', 'syncing', 'synced', 'failed')),
  qbo_txn_id            text,
  qbo_sync_attempts     integer not null default 0,
  qbo_sync_error        text,
  qbo_next_attempt_at   timestamptz,
  paid_at               timestamptz,
  synced_at             timestamptz,
  fulfilled_at          timestamptz,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now()
);
create index orders_customer_idx on orders (customer_id, created_at desc);
create index orders_sync_idx on orders (qbo_next_attempt_at) where qbo_sync_status in ('pending', 'syncing');

create table order_lines (
  id         bigserial primary key,
  order_id   bigint not null references orders (id) on delete cascade,
  product_id bigint not null references products (id),
  sku        text not null,
  name       text not null,
  qty        integer not null check (qty > 0),
  unit_price numeric(10, 2) not null,
  line_total numeric(10, 2) generated always as (qty * unit_price) stored
);
create index order_lines_order_idx on order_lines (order_id);

create table settings (
  key        text primary key,
  value      text not null,
  updated_at timestamptz not null default now()
);

-- Everything a customer has bought: imported QuickBooks lines plus paid portal orders
-- that have not (yet) come back through the QuickBooks import.
create view customer_purchases as
  select ph.customer_id, ph.product_id, ph.txn_date, ph.qty, ph.unit_price
  from purchase_history ph
  union all
  select o.customer_id, l.product_id, (o.paid_at at time zone 'America/Los_Angeles')::date, l.qty, l.unit_price
  from orders o
  join order_lines l on l.order_id = o.id
  where o.status in ('paid', 'fulfilled')
    and not exists (
      select 1 from purchase_history ph2
      where ph2.qbo_txn_type = 'SalesReceipt' and ph2.qbo_txn_id = o.qbo_txn_id
    );

-- Backstop for Supabase: nothing is readable through the anon/authenticated API roles.
-- The app connects as the table owner, which bypasses RLS.
alter table customers        enable row level security;
alter table users            enable row level security;
alter table login_tokens     enable row level security;
alter table products         enable row level security;
alter table customer_prices  enable row level security;
alter table purchase_history enable row level security;
alter table orders           enable row level security;
alter table order_lines      enable row level security;
alter table settings         enable row level security;
