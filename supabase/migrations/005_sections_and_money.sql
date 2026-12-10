-- Sections (folders) for the list, and tracking what you paid and sold for.
--
-- section: which folder an item sits in on the page (Watches, Cameras ...).
--   High priority items show in "Urgent" and low priority ones in
--   "Low priority", whatever their section. This is separate from
--   "category", which is the eBay category used in the search link.
-- paid_price / paid_on: what you paid and when.
-- sold_price / sold_on: what you sold it for and when.

alter table public.buy_items
  add column section    text not null default 'other'
    check (section in ('watches', 'cameras', 'tech', 'clothing', 'home', 'other')),
  add column paid_price numeric(10, 2) check (paid_price >= 0),
  add column paid_on    date,
  add column sold_price numeric(10, 2) check (sold_price >= 0),
  add column sold_on    date;
