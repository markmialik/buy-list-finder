# Tests

Two sets. Neither touches the real database, the real eBay or the real Facebook.

## 1. The link tests (`tests/links.test.js`)

58 checks on `js/links.js` — the one file that knows eBay's and Facebook's URL codes. They
cover the search words (including `-word` being left out on eBay and dropped on Facebook),
price, condition, category, sort order, distance, and the short link the Facebook **app** gets
on an iPhone.

```sh
sh tests/run.sh
```

On a Mac that runs them on JavaScriptCore, the way they were written. Anywhere else (Linux, a
cloud session) `run.sh` runs the same file under Node.js through `tests/node-shim.js`, which
stands in for the three macOS things the test file uses. Exit status 0 means every test passed.

## 2. The browser tests (`tests/browser`)

Opens the real page in a real browser at **iPhone SE, iPhone 13 and iPad (gen 7)** sizes, with
a stand-in for Supabase, and walks through what the app is for.

```sh
node tests/browser/run.js            # from the repo root
node tests/browser/run.js . mylabel  # screenshots land in tests/browser/out/mylabel
```

Needs Node.js and Playwright with Chromium. Screenshots of every screen are written out, so
you can look at the result as well as read the pass list.

- `fake-supabase.js` answers the requests supabase-js makes, the way the real server would:
  sign in and out, read and write `items` and `settings`, and the `set_item_order` function.
  It is **strict on purpose** — it refuses a column that does not exist, a write to one of the
  research columns an agent owns, and any request without a signed-in session, so a test
  cannot pass against something the real database would turn down.
- `run.js` checks three things on every screen: that the page never scrolls sideways, that no
  text is cut off, and that nothing you have to tap is under 36px (a checkbox is measured by
  the label around it, which is what you actually tap).

What the flows check: a wrong password is refused, the right one opens the list, the list
arrives in the order the database gives, a new item goes to the top and pushes the rest down,
the eBay link carries that item's own words / price / category, a Facebook-only item has no
eBay link and the other way round, an edit saves only the owner's own fields, the research an
agent wrote is shown but never overwritten, **Top** while arranging saves the new order
through `set_item_order`, the chips and the search narrow the list, deleting asks first, and
signing out goes back to the sign-in screen.

### What was checked on 2026-12-04

58 link tests and 12 flows, all passing. No sideways scrolling, no cut-off text and no tap
target under 36px on any of the three sizes. The only console error is the 400 from the wrong
password a test types on purpose.

Added at the same time: a **Content-Security-Policy** in `index.html`. The page may now load
scripts only from itself and from the pinned supabase-js on jsDelivr, and may talk only to the
Supabase project. The browser tests were re-run with it in place and nothing broke. If you
ever add a script, a stylesheet, a web font or another API from somewhere else, that policy is
the place that has to say so, or the browser will silently refuse to load it.

### Known, on purpose

- The database lets any signed-in app user write **every** item column, including the research
  columns (`suggested_target`, `usual_price`, `sold_*`, `sales_found`, `confidence`,
  `research_*`). It is only `js/db.js` that keeps the page off them. With one owner that is
  fine. If a second person or another agent ever gets an account, give the rule teeth in the
  database with column-level grants:
  `grant update (name, search_on, status, priority, category, condition, min_price, max_price,
  distance_mi, what_counts, ebay_alert, fb_alert, my_target, my_notes) on public.items to
  authenticated;` after revoking the plain `update`.
