/*
 * app.js - Buy List Finder main page.
 *
 * Security rule for this file: every value that comes from the database (or
 * from the localStorage copy of it) is untrusted, because AI agents write
 * some of it from web content. So:
 *   - No innerHTML / insertAdjacentHTML / document.write anywhere.
 *   - DOM is built with createElement + textContent (see h()).
 *   - The only href values ever set are straight from the BuyLinks builders
 *     (see linkEl()).
 *   - Values used as class names go through oneOf() whitelists.
 *   - No script navigation to eBay / Facebook: iOS only hands a link to the
 *     eBay / Facebook app when you really tap it, so Quick check always asks
 *     for a tap (see "Open next").
 */
(function () {
  'use strict';

  var DB = window.BuyDB;
  var Links = window.BuyLinks;

  var CACHE_KEY = 'blf_cache_v1';
  var LEGACY_MODE_KEY = 'blf_open_mode';   // old App/Safari toggle, now removed
  var NO_CATEGORY = '__none__';

  var SEARCH_ON = ['both', 'ebay', 'facebook'];
  var STATUSES = ['hunting', 'paused', 'bought'];
  var PRIORITIES = ['high', 'normal', 'low'];
  var CONDITIONS = ['any', 'new', 'used', 'for_parts'];
  var CONFIDENCES = ['high', 'medium', 'low'];
  var CONDITION_LABEL = { any: 'Any', 'new': 'New', used: 'Used', for_parts: 'For parts' };
  var TOGGLES = ['highOnly', 'fbOnly', 'noAlert'];

  // Sections (folders) on the page, in the order they appear.
  // High priority items always sit in Urgent, low priority ones in Low priority.
  var SECTIONS = ['tech', 'home', 'clothing', 'cameras', 'watches', 'other'];
  var GROUPS = ['urgent'].concat(SECTIONS, ['low']);
  var GROUP_LABEL = {
    urgent: 'Urgent', tech: 'Tech', home: 'Home', clothing: 'Clothing & gear',
    cameras: 'Cameras', watches: 'Watches', other: 'Other', low: 'Low priority'
  };
  var COLLAPSED_KEY = 'blf_collapsed_v1';  // which folders are closed, kept on this device
  var THEME_KEY = 'blf_theme';             // Dark / Match device / Light, kept on this device
  var REFRESH_AFTER_MS = 60 * 1000;
  var ORDER_SAVE_DELAY_MS = 500;           // quick taps in Arrange mode make one save
  var SWEEP_KEY = 'blf_sweep_v1';          // Quick check progress
  var SWEEP_MAX_AGE_MS = 12 * 60 * 60 * 1000;
  var TODO_KEY = 'blf_todo_v1';            // to-dos on this device still waiting to be shared
  var TODO_CACHE_KEY = 'blf_todo_cache_v1';   // copy of the shared to-do list, so it shows at once
  var TODO_MAX = 200;
  var TODO_TEXT_MAX = 200;

  var state = {
    items: [],
    settings: null,
    loaded: false,          // we have items on screen (cache or server)
    loadError: '',          // shown only when nothing is loaded
    userId: null,
    email: '',
    status: 'hunting',      // hunting | paused | bought | all
    highOnly: false,
    fbOnly: false,
    noAlert: false,
    category: '',
    query: '',
    expandedId: null,       // string id
    arrange: false,         // Arrange mode (move items up and down)
    collapsed: loadCollapsed(),   // { low: true, ... } folders that are closed
    lastRefresh: 0
  };
  var refreshing = false;

  // ---------------------------------------------------------------------------
  // Small DOM helpers (no innerHTML)
  // ---------------------------------------------------------------------------
  function $(id) { return document.getElementById(id); }

  function appendKids(el, kid) {
    if (kid === null || kid === undefined || kid === false) { return; }
    if (Array.isArray(kid)) { for (var i = 0; i < kid.length; i++) { appendKids(el, kid[i]); } return; }
    if (kid.nodeType) { el.appendChild(kid); return; }
    el.appendChild(document.createTextNode(String(kid)));
  }

  // h('div', {class: 'x', 'data-id': 3}, child, 'text', [more])
  // href / src / style / on* are refused on purpose: links go through linkEl().
  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) {
      for (var k in attrs) {
        if (!Object.prototype.hasOwnProperty.call(attrs, k)) { continue; }
        var v = attrs[k];
        if (v === null || v === undefined || v === false) { continue; }
        if (k === 'href' || k === 'src' || k === 'srcdoc' || k === 'style' || k.indexOf('on') === 0) {
          throw new Error('h(): attribute not allowed: ' + k);
        }
        if (k === 'class') { el.className = v; }
        else if (k === 'text') { el.textContent = v; }
        else { el.setAttribute(k, v === true ? '' : String(v)); }
      }
    }
    for (var i = 2; i < arguments.length; i++) { appendKids(el, arguments[i]); }
    return el;
  }

  function clear(el) { while (el.firstChild) { el.removeChild(el.firstChild); } }

  // ---------------------------------------------------------------------------
  // Value helpers
  // ---------------------------------------------------------------------------
  function str(v) { return (v === null || v === undefined) ? '' : String(v); }
  function nonEmpty(v) { return str(v).trim() !== ''; }
  function oneOf(v, allowed, fallback) { return allowed.indexOf(v) !== -1 ? v : fallback; }

  function num(v) {
    if (v === null || v === undefined || v === '') { return null; }
    var n = Number(v);
    return isFinite(n) ? n : null;
  }

  function money(n) {
    var cents = Math.round(n * 100);
    var whole = cents % 100 === 0;
    return '$' + (cents / 100).toLocaleString('en-US', {
      minimumFractionDigits: whole ? 0 : 2,
      maximumFractionDigits: whole ? 0 : 2
    });
  }

  function fmtDate(iso) {
    if (!iso) { return ''; }
    var d = new Date(iso);
    if (isNaN(d.getTime())) { return ''; }
    return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  }

  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

  function cap(s) { return s ? s.charAt(0).toUpperCase() + s.slice(1) : s; }

  // ---------------------------------------------------------------------------
  // Link opening - the ONE place that decides how a link is opened.
  // Every button is a plain <a href> straight to the BuyLinks URL (never JS
  // navigation: iOS only hands real link taps to the eBay / Facebook apps).
  //   Desktop: new tab (target=_blank rel=noopener).
  //   iPhone/iPad: plain same-tab link, no target.
  // ---------------------------------------------------------------------------
  var IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  function linkTargetAttrs() {
    return IS_IOS ? null : { target: '_blank', rel: 'noopener' };
  }

  // The Facebook link for this device. iPhone/iPad hand it to the Facebook
  // app, which shows nothing when the link carries a location ID, so it gets
  // the search words only. A computer gets the full link with every filter.
  function facebookUrl(item, settings) {
    return IS_IOS ? Links.buildFacebookAppUrl(item) : Links.buildFacebookUrl(item, settings);
  }

  // The only function that sets an href. `url` must come from a BuyLinks builder.
  function linkEl(url, className, kids) {
    var a = h('a', { 'class': className }, kids);
    a.setAttribute('href', url);
    var extra = linkTargetAttrs();
    if (extra) {
      a.setAttribute('target', extra.target);
      a.setAttribute('rel', extra.rel);
    }
    return a;
  }

  // ---------------------------------------------------------------------------
  // Cache (localStorage)
  // ---------------------------------------------------------------------------
  function loadCache() {
    try {
      var raw = localStorage.getItem(CACHE_KEY);
      if (!raw) { return null; }
      var c = JSON.parse(raw);
      if (!c || !Array.isArray(c.items)) { return null; }
      return c;
    } catch (e) { return null; }
  }
  function saveCache() {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify({ items: state.items, settings: state.settings, savedAt: Date.now() }));
    } catch (e) { /* private mode / quota: not fatal */ }
  }
  function clearCache() {
    try {
      localStorage.removeItem(CACHE_KEY);
      localStorage.removeItem(TODO_CACHE_KEY);
    } catch (e) { /* ignore */ }
  }

  // ---------------------------------------------------------------------------
  // Toast + banner
  // ---------------------------------------------------------------------------
  var toastTimer = null;
  function toast(message, isError) {
    var t = $('toast');
    t.textContent = message;
    t.className = 'toast' + (isError ? ' is-error' : '');
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, isError ? 6000 : 3000);
  }

  function setBanner(message) {
    $('banner').hidden = !message;
    $('banner-text').textContent = message || '';
  }

  // ---------------------------------------------------------------------------
  // Screens
  // ---------------------------------------------------------------------------
  function showScreen(name) {
    $('boot').hidden = name !== 'boot';
    $('screen-login').hidden = name !== 'login';
    $('screen-app').hidden = name !== 'app';
    if (name === 'app') { measureHeader(); }
  }

  function bootError(message) {
    showScreen('boot');
    $('boot-msg').textContent = message;
    $('boot-reload').hidden = false;
  }

  function measureHeader() {
    var tb = $('topbar');
    if (tb && tb.offsetHeight) { document.documentElement.style.setProperty('--hdr-h', tb.offsetHeight + 'px'); }
  }

  function closeAllDialogs() {
    ['editor', 'settings', 'confirm', 'check-sheet', 'move-dialog', 'todo-sheet', 'bought-dialog'].forEach(function (id) {
      var d = $(id);
      if (d.open) { d.close(); }
    });
  }

  function syncModalClass() {
    var any = $('editor').open || $('settings').open || $('confirm').open ||
      $('check-sheet').open || $('move-dialog').open || $('todo-sheet').open ||
      $('bought-dialog').open;
    document.body.classList.toggle('modal-open', any);
  }

  // Back to the sign-in screen, forgetting everything on this device.
  function leaveApp(message) {
    state.items = [];
    state.settings = null;
    state.loaded = false;
    state.loadError = '';
    state.userId = null;
    state.email = '';
    state.expandedId = null;
    state.arrange = false;
    resetOrderSave();
    clearSweepStorage();
    clearCache();
    closeAllDialogs();
    forgetSharedTodos();
    setBanner('');
    clear($('list'));
    renderToolbar();
    renderCheckPanel();
    showScreen('login');
    var err = $('login-error');
    err.hidden = !message;
    err.textContent = message || '';
    $('login-password').value = '';
    $('login-submit').disabled = false;
    $('login-submit').textContent = 'Sign in';
  }

  function handleError(e, fallback) {
    if (e && e.kind === 'auth') {
      leaveApp('Your session expired. Please sign in again.');
      return true;
    }
    toast((e && e.message) || fallback || 'Something went wrong.', true);
    return false;
  }

  // ---------------------------------------------------------------------------
  // Items: merge, filter
  // ---------------------------------------------------------------------------
  function mergeItem(row) {
    var found = false;
    for (var i = 0; i < state.items.length; i++) {
      if (String(state.items[i].id) === String(row.id)) {
        // An order save is still on its way: keep the position shown on screen.
        if (orderPending()) { row.list_order = state.items[i].list_order; }
        state.items[i] = row;
        found = true;
        break;
      }
    }
    if (!found) {
      // A new item. The database gave it its place (the top, place 1) and moved
      // every other item down one. Do the same here so the screen matches.
      var at = Number(row.list_order);
      if (row.list_order !== null && row.list_order !== undefined && isFinite(at) && at > 0) {
        state.items.forEach(function (it) {
          var n = Number(it.list_order);
          if (it.list_order !== null && it.list_order !== undefined && isFinite(n) && n >= at) { it.list_order = n + 1; }
        });
      }
      state.items.push(row);
    }
    state.items = DB.sortItems(state.items);
  }

  function removeItem(id) {
    state.items = state.items.filter(function (it) { return String(it.id) !== String(id); });
    if (state.expandedId === String(id)) { state.expandedId = null; }
  }

  function searchedSites(item) {
    var s = oneOf(item.search_on, SEARCH_ON, 'both');
    return s === 'both' ? ['ebay', 'facebook'] : [s];
  }

  // High priority and at least one searched site has no alert on yet.
  function needsAlert(item) {
    if (item.priority !== 'high') { return false; }
    return searchedSites(item).some(function (site) {
      return !(site === 'ebay' ? item.ebay_alert : item.fb_alert);
    });
  }

  function hasAnyAlert(item) { return !!(item.ebay_alert || item.fb_alert); }

  function catKey(c) { return str(c).trim().toLowerCase(); }

  // Which folder an item shows in.
  function groupOf(item) {
    if (item.priority === 'high') { return 'urgent'; }
    if (item.priority === 'low') { return 'low'; }
    return oneOf(item.section, SECTIONS, 'other');
  }

  function isBoughtView() { return state.status === 'bought'; }

  // The items that pass the filters, in the order they are drawn: folder by
  // folder, and inside a folder in your list order. The Bought view is
  // newest purchase first instead.
  function orderedItems() {
    var shown = state.items.filter(matchesFilters).map(function (it, i) { return { it: it, i: i }; });
    if (isBoughtView()) {
      shown.sort(function (a, b) {
        var da = str(a.it.paid_on), db = str(b.it.paid_on);
        if (da !== db) { return da < db ? 1 : -1; }   // newest first, no date last
        return a.i - b.i;
      });
    } else {
      shown.sort(function (a, b) {
        var ga = GROUPS.indexOf(groupOf(a.it)), gb = GROUPS.indexOf(groupOf(b.it));
        return ga !== gb ? ga - gb : a.i - b.i;
      });
    }
    return shown.map(function (x) { return x.it; });
  }

  // A folder stays open, even if you closed it, while you search, while you
  // arrange, and when you picked it in the "show one section" menu. Otherwise
  // a closed folder would hide the very items you asked for.
  function forcedOpen(g) {
    return state.arrange || state.query.trim() !== '' || state.category === g;
  }
  function isClosed(g) { return !forcedOpen(g) && !!state.collapsed[g]; }

  // Same, without the items in closed folders. Quick check uses this: it goes
  // through what you can see.
  function visibleItems() {
    if (isBoughtView()) { return orderedItems(); }
    return orderedItems().filter(function (it) { return !isClosed(groupOf(it)); });
  }

  // Why an item you just saved is not on screen, or '' when it is.
  function whyHidden(item) {
    if (!matchesFilters(item)) { return 'the current filters hide it'; }
    if (!isBoughtView() && isClosed(groupOf(item))) { return 'the ' + GROUP_LABEL[groupOf(item)] + ' folder is closed'; }
    return '';
  }

  // Ids of the shown items in the same folder as `id`, in order.
  function groupIds(id) {
    var it = itemById(id);
    if (!it) { return []; }
    var g = groupOf(it);
    return idsOf(orderedItems().filter(function (x) { return groupOf(x) === g; }));
  }

  function loadCollapsed() {
    try {
      var v = JSON.parse(localStorage.getItem(COLLAPSED_KEY) || 'null');
      if (v && typeof v === 'object') { return v; }
    } catch (e) { /* ignore */ }
    return { low: true };   // Low priority starts closed
  }
  function saveCollapsed() {
    try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify(state.collapsed)); } catch (e) { /* ignore */ }
  }

  // A plain date ("2026-12-03") as "Dec 3, 2026", read as a local date.
  function fmtDay(ymd) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str(ymd));
    if (!m) { return ''; }
    var d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  }
  function todayYmd() {
    var d = new Date();
    function two(n) { return (n < 10 ? '0' : '') + n; }
    return d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate());
  }

  function matchesFilters(item) {
    if (state.status !== 'all' && item.status !== state.status) { return false; }
    if (state.highOnly && item.priority !== 'high') { return false; }
    if (state.fbOnly && item.search_on !== 'facebook') { return false; }
    if (state.noAlert && !needsAlert(item)) { return false; }
    if (state.category && groupOf(item) !== state.category) { return false; }   // "show one section" menu
    var q = state.query.trim().toLowerCase();
    if (q) {
      var hay = [item.name, item.what_counts, item.my_notes, item.research_notes].map(str).join('\n').toLowerCase();
      var words = q.split(/\s+/);
      for (var i = 0; i < words.length; i++) {
        if (hay.indexOf(words[i]) === -1) { return false; }
      }
    }
    return true;
  }

  // The price to aim for: your own target, otherwise the suggested one.
  // Your max price always wins: a target above it is ignored (null), and the
  // page shows your max instead.
  function effectiveTarget(item) {
    var max = num(item.max_price);
    var mine = num(item.my_target);
    var t = mine !== null ? { value: mine, label: 'yours' } : null;
    if (!t && num(item.suggested_target) !== null) { t = { value: num(item.suggested_target), label: 'suggested' }; }
    return t && (max === null || t.value <= max) ? t : null;
  }

  // Says so when the suggested price was ignored because it is over your max.
  function overMaxText(item) {
    var max = num(item.max_price);
    var sug = num(item.suggested_target);
    if (num(item.my_target) !== null || max === null || sug === null || sug <= max) { return ''; }
    return 'Suggested ' + money(sug) + ' is over your max';
  }

  function categoriesInUse() {
    var seen = {};
    var out = [];
    state.items.forEach(function (it) {
      var c = str(it.category).trim();
      if (c && !seen[catKey(c)]) { seen[catKey(c)] = true; out.push(c); }
    });
    out.sort(function (a, b) { return a.localeCompare(b, undefined, { sensitivity: 'base' }); });
    return out;
  }

  // ---------------------------------------------------------------------------
  // List order + Arrange mode
  //
  // state.items is always in the owner's exact order (list_order). A move works
  // on the whole list, but is described in terms of the items on screen:
  // hidden items never jump over each other. After a move we redraw at once,
  // then save the whole order with one setOrder() call (debounced).
  // ---------------------------------------------------------------------------
  var orderSave = { timer: null, dirty: false, running: null };
  var orderEpoch = 0;          // counts local moves, so refresh() can tell its answer is out of date
  var serverOrderIds = null;   // ids in the order the server last confirmed

  function idsOf(items) { return items.map(function (it) { return String(it.id); }); }

  function orderPending() { return orderSave.dirty || !!orderSave.running; }

  // allIds: every id in list order. visibleIds: the ids on screen, in the same
  // relative order. kind: 'up' | 'down' | 'top' | 'to' (n = visible position,
  // counted from 1). Returns the new full order, or null when nothing moves.
  //   up    just before the previous visible item
  //   down  just after the next visible item
  //   top   just before the first visible item
  //   to    so the item ends up at visible position n: before the item now at
  //         n when moving up, after it when moving down (so n = the visible
  //         count puts it after the last visible item)
  function reorder(allIds, visibleIds, id, kind, n) {
    var vi = visibleIds.indexOf(id);
    if (vi === -1 || allIds.indexOf(id) === -1) { return null; }
    var last = visibleIds.length - 1;
    var anchor;
    var after;
    if (kind === 'up') {
      if (vi === 0) { return null; }
      anchor = visibleIds[vi - 1]; after = false;
    } else if (kind === 'down') {
      if (vi === last) { return null; }
      anchor = visibleIds[vi + 1]; after = true;
    } else if (kind === 'top') {
      if (vi === 0) { return null; }
      anchor = visibleIds[0]; after = false;
    } else if (kind === 'to') {
      var target = n - 1;
      if (Math.floor(target) !== target || target < 0 || target > last || target === vi) { return null; }
      anchor = visibleIds[target]; after = target > vi;
    } else {
      return null;
    }
    var rest = allIds.filter(function (x) { return x !== id; });
    var at = rest.indexOf(anchor);
    if (at === -1) { return null; }
    rest.splice(after ? at + 1 : at, 0, id);
    return rest;
  }

  // Put state.items in the order of `ids` and renumber list_order 1..N.
  // Items missing from `ids` (added meanwhile) keep their relative order at the end.
  function applyOrder(ids) {
    var byId = {};
    state.items.forEach(function (it) { byId[String(it.id)] = it; });
    var out = [];
    ids.forEach(function (id) {
      if (byId[id]) { out.push(byId[id]); delete byId[id]; }
    });
    state.items.forEach(function (it) { if (byId[String(it.id)]) { out.push(it); } });
    out.forEach(function (it, i) { it.list_order = i + 1; });
    state.items = out;
  }

  function resetOrderSave() {
    clearTimeout(orderSave.timer);
    orderSave.timer = null;
    orderSave.dirty = false;
    serverOrderIds = null;
  }

  function scheduleOrderSave() {
    orderSave.dirty = true;
    clearTimeout(orderSave.timer);
    orderSave.timer = setTimeout(function () { flushOrderSave(); }, ORDER_SAVE_DELAY_MS);
  }

  // Sends the order now if a save is waiting. Never rejects. Resolves when
  // nothing is left to save (or the save failed and was handled).
  function flushOrderSave() {
    clearTimeout(orderSave.timer);
    orderSave.timer = null;
    if (orderSave.running) { return orderSave.running; }
    if (!orderSave.dirty) { return Promise.resolve(); }
    orderSave.running = saveOrderLoop().then(function (err) {
      orderSave.running = null;
      if (err) { orderSaveFailed(err); }
    });
    return orderSave.running;
  }

  // Repeats while more moves arrive during a save. Returns the error, or null.
  async function saveOrderLoop() {
    while (orderSave.dirty) {
      orderSave.dirty = false;
      var ids = idsOf(state.items);
      try {
        await DB.setOrder(ids);
        serverOrderIds = ids;
      } catch (e) {
        orderSave.dirty = false;
        return e;
      }
    }
    return null;
  }

  function orderSaveFailed(e) {
    if (e && e.kind === 'auth') { leaveApp('Your session expired. Please sign in again.'); return; }
    toast('Order not saved. ' + ((e && e.message) || "Couldn't save the new order."), true);
    if (serverOrderIds) {   // show the order the server really has, then re-fetch it
      applyOrder(serverOrderIds);
      saveCache();
      renderAll();
    }
    refresh();
  }

  // The moved item's controls are rebuilt on every move; this puts keyboard
  // focus back. A disabled button (first/last row) hands focus to its neighbour.
  var FOCUS_FALLBACK = { up: ['down', 'pos'], down: ['up', 'pos'], top: ['down', 'up', 'pos'] };

  function focusByKey(fk) {
    var m = /^([a-z]+):(.*)$/.exec(fk || '');
    var keys = [fk];
    if (m && Object.prototype.hasOwnProperty.call(FOCUS_FALLBACK, m[1])) {
      FOCUS_FALLBACK[m[1]].forEach(function (k) { keys.push(k + ':' + m[2]); });
    }
    for (var i = 0; i < keys.length; i++) {
      var el = $('list').querySelector('[data-fk="' + String(keys[i]).replace(/"/g, '') + '"]');
      if (el && !el.disabled) { el.focus({ preventScroll: true }); return el; }
    }
    return null;
  }

  // kind: 'up' | 'down' | 'top' | 'to'. Moves relative to the visible items.
  //   Up / Down: the page follows the item (it only moves one place).
  //   Top / a typed place: the page stays where you are, so you can go on
  //   arranging the items around you. A short message says where it went.
  function moveItem(id, kind, n, focusKey) {
    id = String(id);
    var next = reorder(idsOf(state.items), groupIds(id), id, kind, n);   // moves stay inside the folder
    if (!next) { return false; }
    var stay = kind === 'top' || kind === 'to';
    var scrollY = window.scrollY;            // where you are, before the list is rebuilt
    applyOrder(next);
    orderEpoch += 1;
    saveCache();
    renderList(focusKey);
    if (stay) {
      window.scrollTo(0, scrollY);           // put the page back exactly where it was
      var place = groupIds(id).indexOf(id) + 1;
      var moved = itemById(id);
      var name = (moved && str(moved.name)) || '(no name)';
      var where = moved ? GROUP_LABEL[groupOf(moved)] : '';
      toast(place === 1 ? 'Moved to the top of ' + where + ': ' + name : 'Moved to place ' + place + ' in ' + where + ': ' + name);
    } else {
      var li = $('list').querySelector('[data-id="' + id.replace(/"/g, '') + '"]');
      if (li && li.scrollIntoView) { li.scrollIntoView({ block: 'nearest' }); }
    }
    scheduleOrderSave();
    return true;
  }

  function setArrange(on) {
    on = !!on && !sweepActive();
    if (state.arrange === on) { return; }
    state.arrange = on;
    if (on) { state.expandedId = null; }
    renderToolbar();
    renderList();
    if (!on) { flushOrderSave(); }
  }

  function renderToolbar() {
    var active = sweepActive();
    var arr = $('btn-arrange');
    document.body.classList.toggle('is-arranging', state.arrange);
    arr.textContent = state.arrange ? 'Done' : 'Arrange';
    arr.classList.toggle('btn-primary', state.arrange);
    arr.disabled = active;
    if (active) { arr.setAttribute('title', 'Stop the Quick check first'); } else { arr.removeAttribute('title'); }
    var chk = $('btn-check');
    chk.disabled = active || state.arrange;
    if (active) { chk.setAttribute('title', 'A Quick check is already running'); }
    else if (state.arrange) { chk.setAttribute('title', 'Tap Done first'); }
    else { chk.removeAttribute('title'); }
  }

  // --- "Move to position" prompt -------------------------------------------
  var movingId = null;

  function openMoveDialog(id) {
    var ids = groupIds(id);
    var idx = ids.indexOf(String(id));
    if (idx === -1) { return; }
    movingId = String(id);
    var it = itemById(id);
    $('move-text').textContent = '“' + (str(it.name) || '(no name)') + '” is at ' + (idx + 1) + ' of ' +
      ids.length + ' in ' + GROUP_LABEL[groupOf(it)] + '. Enter a position from 1 to ' + ids.length + '.';
    $('move-input').value = String(idx + 1);
    $('move-err').textContent = '';
    $('move-input').removeAttribute('aria-invalid');
    $('move-dialog').showModal();
    syncModalClass();
    $('move-input').focus();
    $('move-input').select();
  }

  function submitMove(ev) {
    ev.preventDefault();
    var count = groupIds(movingId).length;
    var raw = $('move-input').value.trim();
    if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > count) {
      $('move-err').textContent = 'Enter a whole number from 1 to ' + count + '.';
      $('move-input').setAttribute('aria-invalid', 'true');
      $('move-input').focus();
      return;
    }
    var id = movingId;
    $('move-dialog').close();
    movingId = null;
    moveItem(id, 'to', Number(raw), 'pos:' + id);
    var again = $('list').querySelector('[data-fk="pos:' + String(id).replace(/"/g, '') + '"]');
    if (again) { again.focus({ preventScroll: true }); }
  }

  function wireArrange() {
    $('btn-arrange').addEventListener('click', function () { setArrange(!state.arrange); });
    $('move-form').addEventListener('submit', submitMove);
    $('move-cancel').addEventListener('click', function () { $('move-dialog').close(); });
    $('move-dialog').addEventListener('close', syncModalClass);
    $('move-input').addEventListener('input', function () {
      $('move-err').textContent = '';
      $('move-input').removeAttribute('aria-invalid');
    });
  }

  // ---------------------------------------------------------------------------
  // Rendering: top-level
  // ---------------------------------------------------------------------------
  function renderAll() {
    renderChips();
    renderCategorySelect();
    renderList();
    renderToolbar();
    renderCheckPanel();
  }

  function renderChips() {
    var chips = $('chips').querySelectorAll('.chip');
    for (var i = 0; i < chips.length; i++) {
      var c = chips[i];
      var on = c.dataset.status ? state.status === c.dataset.status : !!state[c.dataset.toggle];
      c.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }

  // The "show one section" menu above the list.
  function renderCategorySelect() {
    var sel = $('category-filter');
    var present = {};
    state.items.forEach(function (it) { present[groupOf(it)] = true; });
    if (state.category && !present[state.category]) { state.category = ''; }
    clear(sel);
    sel.appendChild(h('option', { value: '' }, 'All sections'));
    GROUPS.forEach(function (g) {
      if (present[g]) { sel.appendChild(h('option', { value: g }, GROUP_LABEL[g])); }
    });
    sel.value = state.category;
  }

  // Keep keyboard focus on the "same" control after the list is rebuilt.
  // `focusKey` overrides it (used when the focused control is not in the list).
  function renderList(focusKey) {
    var active = document.activeElement;
    var fk = focusKey || (active && active.dataset ? active.dataset.fk : null);

    var list = $('list');
    clear(list);
    list.classList.toggle('is-bought-view', isBoughtView());
    var shown = orderedItems();
    var frag = document.createDocumentFragment();
    if (isBoughtView()) {
      // Bought: totals at the top, then everything you bought, newest first.
      if (shown.length) {
        frag.appendChild(buildMoneySummary(shown));
        var ul = h('ul', { 'class': 'list' });
        shown.forEach(function (item) { ul.appendChild(buildItem(item, null)); });
        frag.appendChild(ul);
      }
    } else {
      // One block per folder: a header you can tap to open or close it,
      // then its items numbered 1, 2, 3...
      GROUPS.forEach(function (g) {
        var items = shown.filter(function (it) { return groupOf(it) === g; });
        if (!items.length) { return; }
        var closed = isClosed(g);
        frag.appendChild(buildGroupHead(g, items.length, closed));
        if (closed) { return; }
        var gul = h('ul', { 'class': 'list', id: 'group-' + g });
        items.forEach(function (item, i) {
          gul.appendChild(state.arrange ? buildArrangeItem(item, i + 1, items.length) : buildItem(item, i + 1));
        });
        frag.appendChild(gul);
      });
    }
    list.appendChild(frag);
    renderArrangeHint(shown.length, state.items.length);

    var total = state.items.length;
    $('count').textContent = !state.loaded ? '' :
      (shown.length === total ? plural(total, 'item', 'items') : shown.length + ' of ' + plural(total, 'item', 'items'));

    renderEmpty(shown.length, total);

    if (fk) { focusByKey(fk); }
  }

  function renderArrangeHint(shownCount, total) {
    var hint = $('arrange-hint');
    hint.hidden = !state.arrange;
    if (!state.arrange) { hint.textContent = ''; return; }
    hint.textContent = 'Use \u25B2 \u25BC and Top, or tap a number to type a position. Items move within their section. ' +
      'To move one to Urgent or Low priority, change its priority.';
  }

  function renderEmpty(shownCount, total) {
    var box = $('empty');
    var text = $('empty-text');
    var action = $('empty-action');
    action.hidden = true;
    action.onclick = null;

    if (shownCount > 0) { box.hidden = true; return; }
    box.hidden = false;

    if (!state.loaded) {
      if (state.loadError) {
        text.textContent = state.loadError;
        action.textContent = 'Try again';
        action.hidden = false;
        action.onclick = function () { refresh(); };
      } else {
        text.textContent = 'Loading your list…';
      }
    } else if (total === 0) {
      text.textContent = 'Nothing on your list yet.';
      action.textContent = 'Add your first item';
      action.hidden = false;
      action.onclick = function () { openEditor(null); };
    } else {
      text.textContent = 'No items match these filters.';
      action.textContent = 'Show all items';
      action.hidden = false;
      action.onclick = function () {
        state.status = 'all'; state.highOnly = false; state.fbOnly = false; state.noAlert = false;
        state.category = ''; state.query = '';
        $('search').value = '';
        renderAll();
      };
    }
  }

  // ---------------------------------------------------------------------------
  // Rendering: one list item
  // ---------------------------------------------------------------------------
  // What it usually sells for, in a few words. Nothing when there's no data
  // (the row stays clean instead of saying "No price data").
  function priceText(item) {
    var usual = num(item.usual_price);
    var low = num(item.sold_low);
    var high = num(item.sold_high);
    if (usual !== null) { return 'Usually ' + money(usual); }
    if (low !== null && high !== null) { return 'Sold ' + (low === high ? money(low) : money(low) + '–' + money(high)); }
    if (low !== null) { return 'Sold from ' + money(low); }
    if (high !== null) { return 'Sold up to ' + money(high); }
    return '';
  }
  function priceLine(item) {
    var text = priceText(item);
    return text ? h('span', { 'class': 'price' }, text) : null;
  }

  // Folder header: name and count. Tap to open or close, unless it has to stay open.
  function buildGroupHead(g, count, closed) {
    var label = [h('span', { 'class': 'group-name' }, GROUP_LABEL[g]), h('span', { 'class': 'group-count' }, String(count))];
    if (forcedOpen(g)) { return h('h2', { 'class': 'group-head group-' + g }, label); }
    return h('h2', { 'class': 'group-head group-' + g },
      h('button', {
        type: 'button', 'class': 'group-btn', 'data-group': g, 'data-fk': 'grp:' + g,
        'aria-expanded': closed ? 'false' : 'true'
      }, label, h('span', { 'class': 'chev', 'aria-hidden': 'true' }, '›')));
  }

  function toggleGroup(g) {
    if (GROUPS.indexOf(g) === -1) { return; }
    state.collapsed[g] = !state.collapsed[g];
    saveCollapsed();
    renderList('grp:' + g);
  }

  function signedMoney(n) { return (n < 0 ? '−' : '+') + money(Math.abs(n)); }

  // Bought items: the date you bought it, what you sold it for, and the profit.
  function moneyLine(item) {
    var paid = num(item.paid_price), sold = num(item.sold_price);
    var parts = [];
    if (nonEmpty(item.paid_on)) { parts.push('Bought ' + fmtDay(item.paid_on)); }
    if (sold !== null) { parts.push('Sold for ' + money(sold) + (nonEmpty(item.sold_on) ? ' on ' + fmtDay(item.sold_on) : '')); }
    if (paid === null && sold === null) { parts.push('Tap Edit to add what you paid'); }
    var out = [h('span', { 'class': 'price' }, parts.join('. '))];
    if (paid !== null && sold !== null) {
      out.push(h('span', { 'class': 'profit ' + (sold - paid >= 0 ? 'is-up' : 'is-down') }, signedMoney(sold - paid)));
    }
    return out;
  }

  // Bought items: the tag shows what you paid.
  function paidTag(item) {
    var paid = num(item.paid_price);
    if (paid === null) { return null; }
    return h('span', { 'class': 'pricetag is-paid' },
      h('span', { 'aria-hidden': 'true' }, money(paid)),
      h('span', { 'class': 'sr-only' }, 'Paid ' + money(paid)));
  }

  // Totals at the top of the Bought view.
  function buildMoneySummary(items) {
    var spent = 0, nPaid = 0, got = 0, nSold = 0, profit = 0, nBoth = 0;
    items.forEach(function (it) {
      var paid = num(it.paid_price), sold = num(it.sold_price);
      if (paid !== null) { spent += paid; nPaid += 1; }
      if (sold !== null) { got += sold; nSold += 1; }
      if (paid !== null && sold !== null) { profit += sold - paid; nBoth += 1; }
    });
    function stat(label, value, sub, cls) {
      return h('div', { 'class': 'stat' + (cls ? ' ' + cls : '') },
        h('span', { 'class': 'stat-label' }, label),
        h('span', { 'class': 'stat-value' }, value),
        h('span', { 'class': 'stat-sub' }, sub));
    }
    return h('div', { 'class': 'money-summary' },
      stat('Spent', money(spent), plural(nPaid, 'item', 'items')),
      stat('Sold', money(got), plural(nSold, 'item', 'items')),
      stat('Profit', nBoth ? signedMoney(profit) : '$0', nBoth ? 'on ' + plural(nBoth, 'sale', 'sales') : 'nothing sold yet',
        nBoth ? (profit >= 0 ? 'is-up' : 'is-down') : ''));
  }

  // The price tag on the right of each row: your target price (solid tag),
  // or, with no target, your max price (outlined tag). Nothing if neither is set.
  function priceTag(item) {
    var t = effectiveTarget(item);
    if (t) {
      return h('span', { 'class': 'pricetag' + (t.label === 'yours' ? ' is-mine' : '') },
        h('span', { 'aria-hidden': 'true' }, money(t.value)),
        h('span', { 'class': 'sr-only' }, 'Target ' + money(t.value) + ', ' + t.label));
    }
    var max = num(item.max_price);
    if (max !== null) {
      return h('span', { 'class': 'pricetag is-cap' },
        h('span', { 'aria-hidden': 'true' }, '≤ ' + money(max)),
        h('span', { 'class': 'sr-only' }, 'Max price ' + money(max)));
    }
    return null;
  }

  // `spoken` replaces the visible symbol for screen readers.
  function badge(text, spoken) {
    if (!spoken) { return h('span', { 'class': 'badge' }, text); }
    return h('span', { 'class': 'badge' },
      h('span', { 'aria-hidden': 'true' }, text),
      h('span', { 'class': 'sr-only' }, spoken));
  }

  function badgesFor(item) {
    var out = [];
    var cond = oneOf(item.condition, CONDITIONS, 'any');
    if (cond !== 'any') { out.push(badge(CONDITION_LABEL[cond])); }
    // Max price shows here only when the price tag is busy showing a target.
    var max = num(item.max_price);
    if (max !== null && effectiveTarget(item)) { out.push(badge('≤ ' + money(max), 'Max price ' + money(max))); }
    if (hasAnyAlert(item)) {
      var which = [];
      if (item.ebay_alert) { which.push('eBay'); }
      if (item.fb_alert) { which.push('Facebook'); }
      out.push(badge('🔔', 'Alert on: ' + which.join(' and ')));
    }
    if (item.search_on === 'facebook') { out.push(badge('FB only')); }
    if (item.status === 'paused') { out.push(badge('Paused')); }
    if (item.status === 'bought' && !isBoughtView()) { out.push(badge('Bought')); }
    if (num(item.sold_price) !== null) { out.push(badge('Sold')); }
    return out;
  }

  // One row in Arrange mode: big position, name, and the move buttons.
  // `pos` counts the items on screen (1..total), which is what "move to" uses.
  function buildArrangeItem(item, pos, total) {
    var id = String(item.id);
    var status = oneOf(item.status, STATUSES, 'hunting');
    var name = str(item.name) || '(no name)';

    function moveBtn(act, label, text, disabled) {
      return h('button', {
        type: 'button', 'class': 'arr-btn' + (act === 'top' ? ' arr-top' : ''),
        'data-act': act, 'data-fk': act + ':' + id,
        'aria-label': label, disabled: disabled
      }, text);
    }

    return h('li', { 'class': 'item arrange is-' + status, 'data-id': id },
      h('div', { 'class': 'arr-row' },
        h('button', {
          type: 'button', 'class': 'arr-pos', 'data-act': 'pos', 'data-fk': 'pos:' + id,
          'aria-label': 'Position ' + pos + ' of ' + total + ': ' + name + '. Tap to move to a position.'
        }, String(pos)),
        h('span', { 'class': 'arr-name' },
          h('span', { 'class': 'name' }, name),
          ' ',
          h('span', { 'class': 'id' }, '#' + id)),
        h('span', { 'class': 'arr-btns' },
          moveBtn('up', 'Move up: ' + name, '\u25B2', pos === 1),
          moveBtn('down', 'Move down: ' + name, '\u25BC', pos === total),
          moveBtn('top', 'Move to top: ' + name, 'Top', pos === 1))));
  }

  function buildItem(item, pos) {
    var id = String(item.id);
    var status = oneOf(item.status, STATUSES, 'hunting');
    var expanded = state.expandedId === id;

    var li = h('li', { 'class': 'item is-' + status, 'data-id': id });
    var row = h('button', {
      type: 'button', 'class': 'row',
      'aria-expanded': expanded ? 'true' : 'false',
      'aria-controls': 'detail-' + id,
      'data-fk': 'row:' + id
    },
      h('span', { 'class': 'pos' }, pos ? String(pos) : ''),
      h('span', { 'class': 'row-main' },
        h('span', { 'class': 'row-title' },
          // High priority: a star in front of the name
          item.priority === 'high'
            ? h('span', { 'class': 'star' }, h('span', { 'aria-hidden': 'true' }, '★'), h('span', { 'class': 'sr-only' }, 'High priority. '))
            : null,
          h('span', { 'class': 'name' }, str(item.name) || '(no name)'),
          h('span', { 'class': 'id' }, '#' + id)),
        // One small line under the name: usual price (or, once bought, what
        // you paid and sold for), then the badges
        h('span', { 'class': 'meta' }, status === 'bought' ? moneyLine(item) : priceLine(item), badgesFor(item))),
      status === 'bought' ? paidTag(item) : priceTag(item),
      h('span', { 'class': 'chev', 'aria-hidden': 'true' }, '›'));
    li.appendChild(row);
    if (expanded) { li.appendChild(buildDetail(item)); }
    return li;
  }

  // ---------------------------------------------------------------------------
  // Rendering: expanded card
  // ---------------------------------------------------------------------------
  function priceRangeText(item) {
    var lo = num(item.min_price);
    var hi = num(item.max_price);
    if (lo !== null && hi !== null) { return money(lo) + '–' + money(hi); }
    if (lo !== null) { return 'from ' + money(lo); }
    if (hi !== null) { return 'up to ' + money(hi); }
    return 'any price';
  }

  // Distance only applies to Facebook (eBay always searches nationwide).
  function distanceText(item, settings) {
    var miles = num(item.distance_mi);
    if (miles === null || miles <= 0) { miles = num(settings && settings.default_fb_radius_mi); }
    return 'Facebook: ' + (miles !== null && miles > 0 ? 'within ' + miles + ' mi' : 'default radius');
  }

  function facts(rows) {
    var dl = h('dl', { 'class': 'facts' });
    rows.forEach(function (r) {
      dl.appendChild(h('dt', null, r[0]));
      dl.appendChild(h('dd', null, r[1]));
    });
    return dl;
  }

  function section(title, body) {
    return h('section', null, h('h3', { 'class': 'section-title' }, title), body);
  }

  function filtersSection(item, settings) {
    var rows = [
      ['Category', nonEmpty(item.category) ? str(item.category).trim() : 'any'],
      ['Condition', CONDITION_LABEL[oneOf(item.condition, CONDITIONS, 'any')].toLowerCase()],
      ['Price', priceRangeText(item)]
    ];
    if (searchedSites(item).indexOf('facebook') !== -1) {
      rows.push(['Distance', distanceText(item, settings)]);
    }
    return section('Filters', h('div', null, facts(rows)));
  }

  function researchSection(item) {
    var low = num(item.sold_low);
    var high = num(item.sold_high);
    var sales = num(item.sales_found);
    var conf = oneOf(item.confidence, CONFIDENCES, '');
    var rows = [];

    if (low !== null || high !== null) {
      var range = (low !== null && high !== null) ? money(low) + '–' + money(high) :
        (low !== null ? 'from ' + money(low) : 'up to ' + money(high));
      rows.push(['Sold range', range]);
    }
    if (sales !== null || conf) {
      var bits = [];
      if (sales !== null) { bits.push(plural(sales, 'sale', 'sales') + ' found'); }
      if (conf) { bits.push(conf + ' confidence'); }
      rows.push(['Evidence', bits.join(' · ')]);
    }
    if (overMaxText(item)) { rows.push(['Suggested', money(num(item.suggested_target)) + ', over your max so not used']); }

    var body = h('div', null);
    if (rows.length) { body.appendChild(facts(rows)); }
    if (nonEmpty(item.research_notes)) {
      body.appendChild(h('p', { 'class': 'note-text' + (rows.length ? ' note-gap' : '') }, str(item.research_notes)));
    }
    if (nonEmpty(item.researched_by) || nonEmpty(item.researched_at)) {
      var when = fmtDate(item.researched_at);
      var who = nonEmpty(item.researched_by) ? ' by ' + str(item.researched_by).trim() : '';
      body.appendChild(h('p', { 'class': 'hint' }, 'Researched' + who + (when ? ' on ' + when : '')));
    }
    if (!rows.length && !nonEmpty(item.research_notes) && !nonEmpty(item.researched_by) && !nonEmpty(item.researched_at)) {
      body.appendChild(h('p', { 'class': 'muted' }, 'No research yet.'));
    }

    var out = [section('Research', body)];
    if (nonEmpty(item.my_notes)) {
      out.push(section('My notes', h('p', { 'class': 'note-text' }, str(item.my_notes))));
    }
    return out;
  }

  var NO_SEARCH_REASON = 'Add a search word to the name first';

  function linkButton(url, label, sub, kind) {
    var cls = 'linkbtn ' + kind;
    if (!url) {
      return h('a', { 'class': cls + ' is-disabled', 'aria-disabled': 'true', role: 'link' },
        h('span', null, label), h('span', { 'class': 'sub' }, NO_SEARCH_REASON));
    }
    return linkEl(url, cls, [h('span', null, label), sub ? h('span', { 'class': 'sub' }, sub) : null]);
  }

  // iPhone only: the Facebook app keeps the words but drops the filters, so
  // spell out what to set by hand.
  function fbAppHint(item, settings) {
    var parts = ['Newest first'];
    var lo = num(item.min_price);
    var hi = num(item.max_price);
    if (lo !== null && hi !== null) { parts.push(money(lo) + '\u2013' + money(hi)); }
    else if (lo !== null) { parts.push('from ' + money(lo)); }
    else if (hi !== null) { parts.push('up to ' + money(hi)); }
    var cond = oneOf(item.condition, CONDITIONS, 'any');
    if (cond !== 'any') { parts.push(CONDITION_LABEL[cond]); }
    var miles = num(item.distance_mi);
    if (miles === null || miles <= 0) { miles = num(settings && settings.default_fb_radius_mi); }
    if (miles !== null && miles > 0) { parts.push('within ' + miles + ' mi'); }
    return 'In the app, set: ' + parts.join(' \u00b7 ');
  }

  function linksSection(item, settings) {
    var sites = searchedSites(item);
    var wrap = h('div', { 'class': 'links' });
    var deal = dealFor(item);

    if (sites.indexOf('ebay') !== -1) {
      wrap.appendChild(linkButton(Links.buildEbayNewUrl(item, settings), 'eBay New', 'Buy It Now, newest first', 'ebay'));
      wrap.appendChild(linkButton(Links.buildEbayEndingUrl(item, settings), 'eBay Ending soon',
        deal ? 'Max bid ' + money(deal.value) : 'Auctions, ending soonest', 'ending'));
    }
    if (sites.indexOf('facebook') !== -1) {
      var fbUrl = facebookUrl(item, settings);
      var fbBtn = linkButton(fbUrl, 'Facebook', 'Marketplace, newest first', 'fb');
      if (IS_IOS && fbUrl) {
        wrap.appendChild(h('div', { 'class': 'link-group' }, fbBtn,
          h('p', { 'class': 'hint fb-hint' }, fbAppHint(item, settings))));
      } else {
        wrap.appendChild(fbBtn);
      }
    }
    // For every item, also the Facebook-only ones: it helps you judge any price.
    var soldUrl = Links.buildEbaySoldUrl(item);
    if (soldUrl) { wrap.appendChild(linkButton(soldUrl, 'eBay sold prices', 'What it really sold for, newest first', 'sold')); }
    return wrap;
  }

  var ALERT_HINT = {
    ebay: 'In the eBay app tap Save search, then turn on notifications.',
    facebook: 'In the Facebook app, save the search or turn on notifications if offered.'
  };

  function alertRow(item, site, url) {
    var field = site === 'ebay' ? 'ebay_alert' : 'fb_alert';
    var siteName = site === 'ebay' ? 'eBay' : 'Facebook';
    var label = site === 'ebay' ? 'Set up eBay alert' : 'Set up FB alert';

    var link = url ?
      linkEl(url, 'alert-link', label) :
      h('a', { 'class': 'alert-link is-disabled', 'aria-disabled': 'true', role: 'link' }, label);

    var cb = h('input', { type: 'checkbox', 'data-fk': 'alert:' + item.id + ':' + field });
    cb.checked = !!item[field];
    cb.addEventListener('change', function () { saveAlert(item, field, cb); });

    return h('div', { 'class': 'alert-block' },
      h('div', { 'class': 'alert-row' },
        link,
        h('label', { 'class': 'check' }, cb, h('span', null, siteName + ' alert on'))),
      h('p', { 'class': 'hint' }, ALERT_HINT[site]));
  }

  function alertsSection(item, settings) {
    var sites = searchedSites(item);
    var box = h('div', { 'class': 'alerts' });
    if (sites.indexOf('ebay') !== -1) { box.appendChild(alertRow(item, 'ebay', Links.buildEbayNewUrl(item, settings))); }
    if (sites.indexOf('facebook') !== -1) { box.appendChild(alertRow(item, 'facebook', facebookUrl(item, settings))); }
    return section('Alerts', box);
  }

  function buildDetail(item) {
    var settings = state.settings || {};
    var d = h('div', { 'class': 'detail', id: 'detail-' + item.id });

    if (nonEmpty(item.what_counts)) {
      d.appendChild(h('div', { 'class': 'what-counts' },
        h('span', { 'class': 'label' }, 'What counts'),
        h('span', { 'class': 'text' }, str(item.what_counts))));
    }
    d.appendChild(filtersSection(item, settings));
    researchSection(item).forEach(function (s) { d.appendChild(s); });
    d.appendChild(linksSection(item, settings));
    d.appendChild(alertsSection(item, settings));

    var edit = h('button', { type: 'button', 'class': 'btn btn-block', 'data-fk': 'edit:' + item.id }, 'Edit');
    edit.addEventListener('click', function () { openEditor(item); });
    var bought = null;
    if (item.status !== 'bought') {
      bought = h('button', { type: 'button', 'class': 'btn btn-block', 'data-fk': 'bought:' + item.id }, 'Bought it');
      bought.addEventListener('click', function () { openBought(item); });
    }
    d.appendChild(h('div', { 'class': 'detail-actions' }, bought, edit));
    return d;
  }

  // ---------------------------------------------------------------------------
  // Expand / collapse (touches only the two affected rows)
  // ---------------------------------------------------------------------------
  function itemById(id) {
    for (var i = 0; i < state.items.length; i++) {
      if (String(state.items[i].id) === String(id)) { return state.items[i]; }
    }
    return null;
  }

  function toggleExpand(id) {
    id = String(id);
    state.expandedId = state.expandedId === id ? null : id;
    var lis = $('list').querySelectorAll('li.item');
    var openLi = null;
    for (var i = 0; i < lis.length; i++) {
      var li = lis[i];
      var open = li.dataset.id === state.expandedId;
      var row = li.firstElementChild;
      row.setAttribute('aria-expanded', open ? 'true' : 'false');
      var existing = li.querySelector('.detail');
      if (open && !existing) {
        var item = itemById(li.dataset.id);
        if (item) { li.appendChild(buildDetail(item)); }
        openLi = li;
      } else if (!open && existing) {
        li.removeChild(existing);
      }
    }
    if (openLi && openLi.scrollIntoView) { openLi.scrollIntoView({ block: 'nearest' }); }
  }

  // ---------------------------------------------------------------------------
  // Quick check: go through the shown items one by one
  //
  // Progress lives in localStorage (SWEEP_KEY), not in memory, because the
  // page is put to sleep (or reloaded) while eBay / Facebook is in front.
  //   phase 'away'  we sent you to a search; waiting for you to come back.
  //                 The panel stays up, so Stop is always there.
  //   phase 'ready' the panel shows the next item; tap "Open next"
  //   phase 'done'  every item has been visited
  // Coming back (visible again, pageshow, or app start) while 'away' moves on
  // to the next item. Those events can fire together, so every step is driven
  // by the stored phase: the second event sees 'ready' and does nothing.
  //
  // On an iPad the search can open NEXT TO this page (Split View). Then this
  // page never goes away, so there is no "came back" moment. If the page is
  // still on screen a moment after your tap, we move on to the next item.
  //
  // There is deliberately no auto-open. iOS only hands a link to the eBay /
  // Facebook app when you tap it; a link opened by a timer (script) lands in a
  // browser where you are not signed in. So each item is one tap on a real link.
  // ---------------------------------------------------------------------------
  var SWEEP_SITES = ['ebay', 'facebook'];
  var SWEEP_PHASES = ['away', 'ready', 'done'];
  var SWEEP_MAX_IDS = 5000;
  var lastPanelSig = null;

  function isInt(v) { return typeof v === 'number' && isFinite(v) && Math.floor(v) === v; }

  function clearSweepStorage() {
    try { localStorage.removeItem(SWEEP_KEY); } catch (e) { /* ignore */ }
  }

  function writeSweep(sw) {
    try { localStorage.setItem(SWEEP_KEY, JSON.stringify(sw)); } catch (e) { /* not fatal */ }
  }

  // The saved check, checked field by field, or null. Junk and anything older
  // than 12 hours is thrown away.
  function readSweep() {
    var raw;
    try { raw = localStorage.getItem(SWEEP_KEY); } catch (e) { return null; }
    if (!raw) { return null; }
    var sw = null;
    try { sw = JSON.parse(raw); } catch (e) { sw = null; }
    // An older version also saved 'countdown' and 'paused': both mean "ready" now.
    if (sw && (sw.phase === 'countdown' || sw.phase === 'paused')) { sw.phase = 'ready'; }
    var ok = !!sw && typeof sw === 'object' &&
      SWEEP_SITES.indexOf(sw.site) !== -1 &&
      SWEEP_PHASES.indexOf(sw.phase) !== -1 &&
      Array.isArray(sw.ids) && sw.ids.length <= SWEEP_MAX_IDS &&
      sw.ids.every(function (v) { return typeof v === 'number' || typeof v === 'string'; }) &&
      isInt(sw.index) && sw.index >= 0 && sw.index <= sw.ids.length &&
      typeof sw.startedAt === 'number' && isFinite(sw.startedAt) &&
      Date.now() - sw.startedAt <= SWEEP_MAX_AGE_MS;
    if (!ok) { clearSweepStorage(); return null; }
    // How many searches were really opened (skips don't count).
    if (!isInt(sw.opened) || sw.opened < 0) { sw.opened = sw.phase === 'away' ? sw.index + 1 : sw.index; }
    // The item you looked at last (for its priority buttons). Anything odd is dropped.
    if (sw.lastId !== undefined && typeof sw.lastId !== 'number' && typeof sw.lastId !== 'string') { delete sw.lastId; }
    return sw;
  }

  function sweepActive() {
    var sw = readSweep();
    return !!sw && sw.phase !== 'done';
  }

  // The search address for one item on one site, or null if it can't be searched there.
  function sweepUrl(site, item) {
    if (!item || searchedSites(item).indexOf(site) === -1 || !Links.canSearch(item)) { return null; }
    var settings = state.settings || {};
    var url = site === 'ebay' ? Links.buildEbayNewUrl(item, settings) : facebookUrl(item, settings);
    return url || null;
  }

  // Items in the current view that can be searched on this site, in list order.
  function sweepEligible(site) {
    return visibleItems().filter(function (it) { return !!sweepUrl(site, it); });
  }

  function stepUrl(sw, i) { return sweepUrl(sw.site, itemById(sw.ids[i])); }

  // --- moving through the list ---------------------------------------------
  // Skip over ids that no longer exist or can't be searched; then either show
  // the next item or finish.
  function settleSweep(sw) {
    while (sw.index < sw.ids.length && !stepUrl(sw, sw.index)) { sw.index += 1; }
    sw.phase = sw.index >= sw.ids.length ? 'done' : 'ready';
    writeSweep(sw);
    renderToolbar();
    renderCheckPanel();
  }

  // Called when the page is visible again or just started.
  function resumeSweep() {
    if (!state.loaded || document.visibilityState !== 'visible') { return; }
    var sw = readSweep();
    if (sw && sw.phase === 'away') {
      sw.lastId = sw.ids[sw.index];   // the item you just looked at
      sw.index += 1;           // the item we sent you to is done; on to the next
      settleSweep(sw);
      return;
    }
    renderToolbar();
    renderCheckPanel();
  }

  // There may never be a "came back" moment:
  //   Computer: the search opened in its own tab. Move on to the next item now
  //   (deferred so the link's own click finishes first).
  //   iPhone / iPad: wait a moment. If this page is still on screen, the search
  //   opened next to it (Split View), so move on. If it went away, coming back
  //   moves on instead (resumeSweep). Only one of the two can happen, because
  //   both act only on the phase 'away'.
  var STILL_HERE_MS = 1200;
  var stillHereTimer = null;
  function advanceIfStillHere() {
    clearTimeout(stillHereTimer);
    stillHereTimer = setTimeout(function () {
      if (IS_IOS && document.visibilityState !== 'visible') { return; }
      var sw = readSweep();
      if (sw && sw.phase === 'away') {
        sw.lastId = sw.ids[sw.index];
        sw.index += 1;
        settleSweep(sw);
      }
    }, IS_IOS ? STILL_HERE_MS : 0);
  }

  // Redraw after a link click, one tick later: the link's own navigation (the
  // hand-off to the app) must start before anything on the page changes.
  function afterLinkClick(fn) { setTimeout(fn, 0); }

  function startSweep(site, ids) {
    var now = Date.now();
    writeSweep({ site: site, ids: ids.slice(), index: 0, phase: 'away', startedAt: now, opened: 1 });
    afterLinkClick(function () {
      closeCheckSheet();
      renderToolbar();
      renderCheckPanel();
    });
    advanceIfStillHere();
  }

  function stopSweep() {
    var sw = readSweep();
    clearSweepStorage();
    renderToolbar();
    renderCheckPanel();
    if (sw && sw.phase !== 'done') {
      var seen = sw.phase === 'away' ? sw.index + 1 : sw.index;   // the one that is open now counts
      toast('Stopped after ' + seen + ' of ' + sw.ids.length);
    }
  }

  function skipSweep() {
    var sw = readSweep();
    if (!sw || sw.phase !== 'ready') { return; }
    sw.index += 1;
    settleSweep(sw);
  }

  // Click on "Open next". This is a real link, so this must not preventDefault:
  // it only records that we are going away.
  function markOpened() {
    var sw = readSweep();
    if (!sw || sw.phase !== 'ready') { return; }
    sw.phase = 'away';
    sw.opened += 1;
    writeSweep(sw);
    afterLinkClick(function () {
      renderToolbar();
      renderCheckPanel();
    });
    advanceIfStillHere();
  }

  // --- start sheet ----------------------------------------------------------
  function closeCheckSheet() {
    var d = $('check-sheet');
    if (d.open) { d.close(); }
  }

  function openCheckSheet() {
    if (!state.loaded || state.arrange || sweepActive()) { return; }
    var box = $('check-options');
    clear(box);
    SWEEP_SITES.forEach(function (site) {
      var items = sweepEligible(site);
      var label = (site === 'ebay' ? 'eBay newest' : 'Facebook') + ' (' + plural(items.length, 'item', 'items') + ')';
      var sub = site === 'ebay' ? 'Buy It Now, newest first' : 'Marketplace, newest first';
      if (items.length === 0) {
        box.appendChild(h('button', {
          type: 'button', 'class': 'linkbtn check-option is-disabled', disabled: true, 'aria-disabled': 'true'
        }, h('span', null, label), h('span', { 'class': 'sub' }, 'Nothing to check here')));
        return;
      }
      var ids = items.map(function (it) { return it.id; });
      // A real link to the first search. The click saves the progress, closes
      // the sheet and lets the browser follow the link as usual.
      var a = linkEl(sweepUrl(site, items[0]), 'linkbtn check-option ' + (site === 'ebay' ? 'ebay' : 'fb'),
        [h('span', null, label), h('span', { 'class': 'sub' }, sub)]);
      a.addEventListener('click', function () { startSweep(site, ids); });
      box.appendChild(a);
    });
    $('check-sheet').showModal();
    syncModalClass();
  }

  // --- the panel -------------------------------------------------------------
  // What the panel should show right now, or null to hide it.
  function checkView() {
    var sw = readSweep();
    if (!sw) { return null; }

    // You were just sent to this item's search.
    if (sw.phase === 'away') {
      var open = itemById(sw.ids[sw.index]);
      return {
        mode: 'away', site: sw.site, n: sw.index + 1, total: sw.ids.length,
        name: (open && str(open.name)) || '(no name)', id: String(sw.ids[sw.index])
      };
    }

    // The item you just looked at, so you can set its priority.
    var lastItem = sw.lastId !== undefined ? itemById(sw.lastId) : null;
    var last = lastItem ? {
      id: String(lastItem.id),
      name: str(lastItem.name) || '(no name)',
      priority: oneOf(lastItem.priority, PRIORITIES, 'normal')
    } : null;

    if (sw.phase === 'done') { return { mode: 'done', count: sw.opened, last: last }; }

    var item = itemById(sw.ids[sw.index]);
    if (!item) { return null; }
    return {
      mode: 'ready',
      last: last,
      site: sw.site,
      n: sw.index + 1,
      total: sw.ids.length,
      name: str(item.name) || '(no name)',
      id: String(item.id),
      deal: dealFor(item),
      usual: [priceText(item), overMaxText(item)].filter(Boolean).join('. '),
      hint: (sw.site === 'facebook' && IS_IOS) ? fbAppHint(item, state.settings || {}) : '',
      url: stepUrl(sw, sw.index)
    };
  }

  // The "good deal" price for Quick check: your own target if you set one,
  // otherwise the suggested target from research, otherwise your max price.
  function dealFor(item) {
    var t = effectiveTarget(item);
    if (t) { return { kind: 'target', mine: t.label === 'yours', value: t.value }; }
    var max = num(item.max_price);
    if (max !== null) { return { kind: 'cap', value: max }; }
    return null;
  }

  // Big price tag + what it means, shown before you tap Open next.
  function buildDeal(v) {
    if (!v.deal) {
      return h('p', { 'class': 'check-target' }, 'No price info yet' + (v.usual ? '. ' + v.usual : '') + '.');
    }
    var cap = v.deal.kind === 'cap';
    return h('div', { 'class': 'check-deal' },
      h('span', { 'class': 'pricetag big' + (cap ? ' is-cap' : '') + (v.deal.mine ? ' is-mine' : '') }, money(v.deal.value)),
      h('span', { 'class': 'check-deal-text' },
        h('span', { 'class': 'check-deal-label' },
          cap ? 'Your max price' : (v.deal.mine ? 'Good deal: your target or less' : 'Good deal: this or less')),
        h('span', { 'class': 'check-deal-usual' }, v.usual || (cap ? 'No research yet' : ''))));
  }

  function checkButton(label, fk, cls, onClick) {
    var b = h('button', { type: 'button', 'class': 'btn ' + cls, 'data-fk': fk }, label);
    b.addEventListener('click', onClick);
    return b;
  }

  function checkLink(url, label, fk, cls) {
    var a = linkEl(url, 'btn ' + cls, label);
    a.setAttribute('data-fk', fk);
    a.addEventListener('click', markOpened);
    return a;
  }

  // "Just checked" row: High / Normal / Low buttons for the item you just
  // looked at. The one it has now is filled in.
  function lastCheckedRow(last) {
    var wrap = h('div', { 'class': 'check-last' },
      h('p', { 'class': 'check-last-name' }, 'Just checked: ', h('strong', null, last.name)));
    var group = h('div', { 'class': 'check-prio', role: 'group', 'aria-label': 'Priority for ' + last.name });
    PRIORITIES.forEach(function (p) {
      var on = last.priority === p;
      var b = h('button', {
        type: 'button', 'class': 'check-prio-btn is-' + p + (on ? ' is-on' : ''),
        'aria-pressed': on ? 'true' : 'false', 'data-fk': 'chk:prio:' + p
      }, cap(p));
      b.addEventListener('click', function () { setLastPriority(last.id, p); });
      group.appendChild(b);
    });
    wrap.appendChild(group);
    return wrap;
  }

  // Saves the priority picked on the panel.
  var prioBusy = false;
  async function setLastPriority(id, priority) {
    if (prioBusy) { return; }
    var item = itemById(id);
    if (!item) { return; }
    var name = str(item.name) || '(no name)';
    if (item.priority === priority) { toast(name + ' is already ' + priority + ' priority'); return; }
    prioBusy = true;
    var btns = $('check-panel').querySelectorAll('.check-prio-btn');
    for (var i = 0; i < btns.length; i++) { btns[i].disabled = true; }
    try {
      var row = await DB.updateItem(item.id, { priority: priority });
      mergeItem(row);
      saveCache();
      renderAll();             // also redraws the panel with the new priority filled in
      toast(name + ': ' + cap(priority) + ' priority');
    } catch (e) {
      handleError(e, "Couldn't save the priority.");
    } finally {
      prioBusy = false;
      renderCheckPanel(true);  // buttons back on, even after an error
    }
  }

  function buildCheckPanel(v) {
    var inner = h('div', { 'class': 'check-inner' });

    if (v.mode === 'done') {
      inner.appendChild(h('p', { 'class': 'check-done' }, 'Done. Checked ' + plural(v.count, 'item', 'items') + '.'));
      if (v.last) { inner.appendChild(lastCheckedRow(v.last)); }
      inner.appendChild(h('div', { 'class': 'check-actions' },
        checkButton('Close', 'chk:close', 'btn-primary', stopSweep)));
      return inner;
    }

    inner.appendChild(h('div', { 'class': 'check-top' },
      h('span', { 'class': 'check-step' }, v.n + ' of ' + v.total),
      h('span', { 'class': 'check-site' }, v.site === 'ebay' ? 'eBay newest' : 'Facebook')));
    inner.appendChild(h('progress', { 'class': 'check-bar', max: v.total, value: v.n, 'aria-label': 'Progress' }));
    if (v.mode === 'away') {
      inner.appendChild(h('p', { 'class': 'check-next-label' }, 'Opened'));
      inner.appendChild(h('p', { 'class': 'check-name' },
        v.name, ' ', h('span', { 'class': 'id' }, '#' + v.id)));
      inner.appendChild(h('div', { 'class': 'check-actions is-single' },
        checkButton('Stop', 'chk:stop', '', stopSweep)));
      return inner;
    }

    if (v.last) { inner.appendChild(lastCheckedRow(v.last)); }
    // The next item's name, big so it is easy to read at a glance.
    inner.appendChild(h('p', { 'class': 'check-next-label' }, 'Next'));
    inner.appendChild(h('p', { 'class': 'check-name' },
      v.name, ' ', h('span', { 'class': 'id' }, '#' + v.id)));
    inner.appendChild(buildDeal(v));
    if (v.hint) { inner.appendChild(h('p', { 'class': 'check-hint' }, v.hint)); }

    // The main button comes first: one tap per item.
    inner.appendChild(h('div', { 'class': 'check-actions' },
      checkLink(v.url, 'Open next', 'chk:open', 'btn-primary'),
      checkButton('Skip', 'chk:skip', '', skipSweep),
      checkButton('Stop', 'chk:stop', '', stopSweep)));
    return inner;
  }

  function measureCheckPanel() {
    var p = $('check-panel');
    var root = document.documentElement;
    if (p.hidden) { root.style.removeProperty('--check-h'); return; }
    if (p.offsetHeight) { root.style.setProperty('--check-h', p.offsetHeight + 'px'); }
  }

  // The item the panel is showing may have been deleted or edited since (a
  // refresh, or the editor): move on to the next one that can be searched.
  function fixShownStep() {
    var sw = readSweep();
    if (!sw || sw.phase !== 'ready') { return; }
    if (sw.index >= sw.ids.length || stepUrl(sw, sw.index)) { return; }
    sw.index += 1;
    settleSweep(sw);
  }

  // Rebuilds the panel only when what it shows has changed.
  function renderCheckPanel(force) {
    var panel = $('check-panel');
    if (state.loaded) { fixShownStep(); }
    var v = state.loaded ? checkView() : null;
    if (!v) {
      lastPanelSig = null;
      panel.hidden = true;
      document.body.classList.remove('has-check-panel');
      measureCheckPanel();
      return;
    }
    // You just tapped a link in this panel. Leave it exactly as it is, so
    // nothing gets in the way of that tap. It changes when we move on.
    if (v.mode === 'away' && !panel.hidden) { return; }
    var sig = JSON.stringify(v);
    if (!force && !panel.hidden && sig === lastPanelSig) { return; }
    lastPanelSig = sig;

    var active = document.activeElement;
    var fk = active && panel.contains(active) && active.dataset ? active.dataset.fk : null;
    clear(panel);
    panel.appendChild(buildCheckPanel(v));
    panel.hidden = false;
    document.body.classList.add('has-check-panel');
    measureCheckPanel();
    if (fk) {
      var again = panel.querySelector('[data-fk="' + String(fk).replace(/"/g, '') + '"]');
      if (again) { again.focus({ preventScroll: true }); }
    }
  }

  function wireCheck() {
    $('btn-check').addEventListener('click', openCheckSheet);
    $('check-sheet-x').addEventListener('click', closeCheckSheet);
    $('check-sheet').addEventListener('close', syncModalClass);
  }

  // ---------------------------------------------------------------------------
  // To do next: a small checklist, shared by all your devices (buy_todos in
  // the database). Everything typed here is shown with textContent.
  //
  //   sharedTodos   what the database has. A copy is kept on this device
  //                 (TODO_CACHE_KEY) so the list shows at once.
  //   waitingTodos  on this device only, not shared yet (TODO_KEY): anything
  //                 you just added, or added while offline, and the list this
  //                 device had before to-dos were shared. Ids start "local:".
  //
  // syncTodos() sends the waiting ones and fetches the shared list. A waiting
  // to-do leaves this device only after the database has it, so a lost
  // connection can't lose one.
  // ---------------------------------------------------------------------------
  var sharedTodos = [];    // [{ id, text, done }] in the order they were added
  var waitingTodos = [];
  var todoSync = { running: false, again: false, failed: false };
  var todoEpoch = 0;       // counts changes made here, so a slow answer can't undo one

  function newTodoId() { return 'local:' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }

  function readTodos(key, local) {
    var out = [];
    try {
      var list = JSON.parse(localStorage.getItem(key) || '[]');
      if (!Array.isArray(list)) { return out; }
      list.forEach(function (t) {
        var text = t && typeof t.text === 'string' ? t.text.trim().slice(0, TODO_TEXT_MAX).trim() : '';
        if (text) { out.push({ id: local ? newTodoId() : t.id, text: text, done: t.done === true }); }
      });
    } catch (e) { /* unreadable: treat as empty */ }
    return out;
  }

  function saveWaiting() {
    try {
      if (waitingTodos.length) { localStorage.setItem(TODO_KEY, JSON.stringify(waitingTodos)); }
      else { localStorage.removeItem(TODO_KEY); }
    } catch (e) { toast("Couldn't save the list on this device.", true); }
  }
  function saveSharedCopy() {
    try { localStorage.setItem(TODO_CACHE_KEY, JSON.stringify(sharedTodos)); } catch (e) { /* not fatal */ }
  }

  // Signing out: drop the shared list from the screen and this device.
  // Waiting ones stay, so they can still be sent after the next sign-in.
  function forgetSharedTodos() {
    sharedTodos = [];
    todoSync.failed = false;
    renderTodos();
  }

  function isWaiting(t) { return waitingTodos.indexOf(t) !== -1; }
  function allTodos() { return sharedTodos.concat(waitingTodos); }

  // Sends the waiting to-dos, oldest first, and adds them to `rows`.
  async function sendWaiting(rows) {
    while (waitingTodos.length) {
      var t = waitingTodos[0];
      var sent = t.done;
      // Same words, same tick: it is already there (your other device had it
      // too, or it was saved just before the connection dropped).
      var row = rows.filter(function (r) { return r.text === t.text && r.done === sent; })[0];
      if (!row) {
        row = await DB.addTodo(t.text, sent);
        rows.push(row);
      }
      // You may have ticked or deleted it while it was being sent.
      if (!isWaiting(t)) {
        await DB.deleteTodos([row.id]);
        rows.splice(rows.indexOf(row), 1);
        continue;
      }
      if (t.done !== sent) {
        await DB.setTodoDone(row.id, t.done);
        row.done = t.done;
      }
      waitingTodos = waitingTodos.filter(function (x) { return x !== t; });
      saveWaiting();
      // Keep it on screen, even if the next one fails to send.
      if (state.userId && !sharedTodos.some(function (x) { return x.id === row.id; })) {
        sharedTodos.push(row);
        saveSharedCopy();
      }
    }
  }

  // Never rejects: a problem with the to-do list must not get in the way of the items.
  async function syncTodos() {
    if (!state.userId) { return; }
    if (todoSync.running) { todoSync.again = true; return; }
    todoSync.running = true;
    var user = state.userId;
    try {
      do {
        todoSync.again = false;
        var epoch = todoEpoch;
        var rows = await DB.listTodos();
        if (state.userId !== user) { return; }   // signed out meanwhile
        await sendWaiting(rows);
        if (state.userId !== user) { return; }
        if (epoch !== todoEpoch) { todoSync.again = true; continue; }   // changed meanwhile: ask again
        sharedTodos = rows;
        saveSharedCopy();
        todoSync.failed = false;
      } while (todoSync.again);
    } catch (e) {
      todoSync.failed = true;
    } finally {
      todoSync.running = false;
      renderTodos();
    }
  }

  // Changes shared to-dos on screen at once, then in the database. If that
  // fails, undo() puts the screen back.
  async function changeShared(apply, save, undo) {
    apply();
    todoEpoch += 1;
    renderTodos();
    try {
      await save();
      saveSharedCopy();
    } catch (e) {
      undo();
      renderTodos();
      handleError(e, "Couldn't save the to-do.");
    } finally {
      todoEpoch += 1;
      syncTodos();
    }
  }

  function tickTodo(t, done) {
    if (isWaiting(t)) {
      t.done = done;
      saveWaiting();
      renderTodos();
      syncTodos();
      return;
    }
    changeShared(function () { t.done = done; },
      function () { return DB.setTodoDone(t.id, done); },
      function () { t.done = !done; });
  }

  function removeTodos(list) {
    var ids = list.filter(function (t) { return !isWaiting(t); }).map(function (t) { return t.id; });
    if (list.some(isWaiting)) {
      waitingTodos = waitingTodos.filter(function (t) { return list.indexOf(t) === -1; });
      saveWaiting();
    }
    if (!ids.length) { renderTodos(); return; }
    var before = sharedTodos;
    changeShared(function () {
      sharedTodos = sharedTodos.filter(function (t) { return ids.indexOf(t.id) === -1; });
    }, function () { return DB.deleteTodos(ids); }, function () { sharedTodos = before; });
  }

  function todoHintText() {
    if (waitingTodos.length && todoSync.failed) {
      return plural(waitingTodos.length, 'to-do is', 'to-dos are') + ' saved on this device only. ' +
        'Your other devices get ' + (waitingTodos.length === 1 ? 'it' : 'them') + ' when the connection is back.';
    }
    if (todoSync.failed) { return "Can't reach the shared list right now. This is the last copy."; }
    return 'Shared by all your devices.';
  }

  function renderTodos() {
    var todos = allTodos();
    var open = todos.filter(function (t) { return !t.done; }).length;
    $('btn-todo').textContent = open ? 'To do (' + open + ')' : 'To do';

    var list = $('todo-list');
    var active = document.activeElement;
    var fk = active && list.contains(active) ? active.dataset.fk : null;
    clear(list);
    todos.forEach(function (t) {
      var cb = h('input', { type: 'checkbox', 'data-fk': 'todo-cb:' + t.id });
      cb.checked = t.done;
      cb.addEventListener('change', function () { tickTodo(t, cb.checked); });
      var del = h('button', {
        type: 'button', 'class': 'icon-btn todo-del', 'data-fk': 'todo-del:' + t.id,
        'aria-label': 'Delete: ' + t.text
      }, '×');
      del.addEventListener('click', function () { removeTodos([t]); });
      list.appendChild(h('li', { 'class': 'todo-item' + (t.done ? ' is-done' : '') },
        h('label', { 'class': 'check' }, cb, h('span', { 'class': 'todo-text' }, t.text)),
        del));
    });
    $('todo-empty').hidden = todos.length > 0;
    $('todo-clear').hidden = !todos.some(function (t) { return t.done; });
    $('todo-hint').textContent = todoHintText();
    if (fk) { focusTodo(fk); }
  }

  function focusTodo(fk) {
    var el = $('todo-list').querySelector('[data-fk="' + String(fk).replace(/"/g, '') + '"]');
    if (el) { el.focus({ preventScroll: true }); }
  }

  function addTodo(ev) {
    ev.preventDefault();
    var input = $('todo-input');
    var text = input.value.trim().replace(/\s+/g, ' ').slice(0, TODO_TEXT_MAX).trim();
    if (!text) { input.value = ''; input.focus(); return; }
    if (allTodos().length >= TODO_MAX) { toast('The list is full. Delete some first.', true); return; }
    waitingTodos.push({ id: newTodoId(), text: text, done: false });
    input.value = '';
    saveWaiting();
    renderTodos();
    input.focus();   // ready for the next one
    syncTodos();
  }

  function openTodo() {
    renderTodos();
    $('todo-sheet').showModal();
    syncModalClass();
    $('todo-sheet').querySelector('.sheet-scroll').scrollTop = 0;
    if (allTodos().length === 0) { $('todo-input').focus(); }
    syncTodos();     // pick up changes from your other devices
  }

  function wireTodo() {
    sharedTodos = readTodos(TODO_CACHE_KEY, false);
    waitingTodos = readTodos(TODO_KEY, true);
    renderTodos();
    $('btn-todo').addEventListener('click', openTodo);
    $('todo-x').addEventListener('click', function () { $('todo-sheet').close(); });
    $('todo-sheet').addEventListener('close', syncModalClass);
    $('todo-form').addEventListener('submit', addTodo);
    $('todo-clear').addEventListener('click', function () {
      removeTodos(allTodos().filter(function (t) { return t.done; }));
    });
  }

  // ---------------------------------------------------------------------------
  // Saving an alert checkbox straight from the card
  // ---------------------------------------------------------------------------
  async function saveAlert(item, field, cb) {
    var want = cb.checked;
    var key = cb.dataset.fk;
    var hadFocus = document.activeElement === cb;
    cb.disabled = true;
    try {
      var patch = {};
      patch[field] = want;
      var row = await DB.updateItem(item.id, patch);
      mergeItem(row);
      saveCache();
      renderAll();
      if (hadFocus) {   // the list was rebuilt: put keyboard focus back
        var again = $('list').querySelector('[data-fk="' + key + '"]');
        if (again) { again.focus({ preventScroll: true }); }
      }
      toast(want ? 'Alert marked as on' : 'Alert marked as off');
    } catch (e) {
      cb.checked = !want;
      cb.disabled = false;
      handleError(e, "Couldn't save the alert.");
    }
  }

  // ---------------------------------------------------------------------------
  // Loading from the server
  // ---------------------------------------------------------------------------
  async function refresh() {
    if (refreshing || !state.userId) { return; }
    refreshing = true;
    syncTodos();          // on its own: a to-do problem never holds up the items
    var stale = false;
    if (state.loaded && navigator.onLine === false) { setBanner('Offline, showing saved copy.'); }
    try {
      // Moves made in Arrange mode go to the server first, so loading can't undo them.
      if (orderPending()) { await flushOrderSave(); }
      var epoch = orderEpoch;
      var firstLoad = !state.loaded;
      var results = await Promise.all([DB.listItems(), DB.getSettings()]);
      if (!state.userId) { return; }   // signed out while loading
      if (results[1]) { state.settings = results[1]; }
      if (epoch !== orderEpoch || orderPending()) {
        stale = true;   // you moved something while this was loading: its order is out of date
      } else {
        state.items = results[0];
        serverOrderIds = idsOf(state.items);
      }
      state.loaded = true;
      state.loadError = '';
      state.lastRefresh = Date.now();
      setBanner('');
      saveCache();
      renderAll();
      if (firstLoad) { resumeSweep(); }
    } catch (e) {
      if (e && e.kind === 'auth') { leaveApp('Your session expired. Please sign in again.'); return; }
      if (!state.userId) { return; }
      if (state.loaded) {
        setBanner(e && e.kind === 'network' ?
          'Offline, showing saved copy.' :
          "Couldn't refresh (" + ((e && e.message) || 'unknown error') + "). Showing saved copy.");
      } else {
        state.loadError = (e && e.message) || "Couldn't load your list.";
      }
      renderAll();
    } finally {
      refreshing = false;
      if (stale) { flushOrderSave().then(function () { refresh(); }); }
    }
  }

  function applyCache(c) {
    state.items = DB.sortItems(c.items);
    state.settings = c.settings || null;
    state.loaded = true;
  }

  async function enterApp(session) {
    var user = session && session.user;
    if (!user) { return; }
    if (state.userId === user.id) { return; }
    state.userId = user.id;
    state.email = str(user.email);
    showScreen('app');
    renderAll();
    refresh();
  }

  // ---------------------------------------------------------------------------
  // Sign-in form
  // ---------------------------------------------------------------------------
  function wireLogin() {
    $('login-form').addEventListener('submit', async function (ev) {
      ev.preventDefault();
      var email = $('login-email').value.trim();
      var pw = $('login-password').value;
      var err = $('login-error');
      err.hidden = true;
      if (!email || !pw) {
        err.textContent = 'Enter your email and password.';
        err.hidden = false;
        (email ? $('login-password') : $('login-email')).focus();
        return;
      }
      var btn = $('login-submit');
      btn.disabled = true;
      btn.textContent = 'Signing in…';
      try {
        var session = await DB.signIn(email, pw);
        $('login-password').value = '';
        btn.disabled = false;
        btn.textContent = 'Sign in';
        await enterApp(session);
      } catch (e) {
        err.textContent = e.message;
        err.hidden = false;
        btn.disabled = false;
        btn.textContent = 'Sign in';
        $('login-password').select();
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Confirm dialog
  // ---------------------------------------------------------------------------
  // calm: true makes the OK button a normal one (red is for deleting).
  function confirmDialog(title, message, okLabel, calm) {
    return new Promise(function (resolve) {
      var dlg = $('confirm');
      $('confirm-ok').className = 'btn ' + (calm ? 'btn-primary' : 'btn-danger');
      $('confirm-title').textContent = title;
      $('confirm-text').textContent = message;
      $('confirm-ok').textContent = okLabel || 'OK';
      dlg.returnValue = '';
      function done() {
        dlg.removeEventListener('close', done);
        resolve(dlg.returnValue === 'ok');
      }
      dlg.addEventListener('close', done);
      dlg.showModal();
      $('confirm-cancel').focus();
    });
  }

  // Before adding: is something with the same search words already on the list?
  // Resolves to true when it is fine to add.
  function okToAdd(name) {
    var twin = state.items.filter(function (it) { return Links.sameSearch(it.name, name); })[0];
    if (!twin) { return Promise.resolve(true); }
    var where = twin.status === 'bought' ? 'Bought' :
      (GROUP_LABEL[groupOf(twin)] + (twin.status === 'paused' ? ' (paused)' : ''));
    return confirmDialog('Already on your list',
      '“' + str(twin.name) + '” is in ' + where + '. Add it again?', 'Add anyway', true);
  }

  // ---------------------------------------------------------------------------
  // Editor
  // ---------------------------------------------------------------------------
  var editing = null;        // the item being edited, or null when adding
  var editorSnapshot = '';
  var editorBusy = false;

  var ERR_IDS = ['f-name', 'f-min', 'f-max', 'f-distance', 'f-target', 'f-paid', 'f-sold'];

  function setRadio(form, name, value) {
    var inputs = form.querySelectorAll('input[name="' + name + '"]');
    for (var i = 0; i < inputs.length; i++) { inputs[i].checked = inputs[i].value === value; }
  }
  function getRadio(form, name) {
    var el = form.querySelector('input[name="' + name + '"]:checked');
    return el ? el.value : null;
  }

  function numToInput(v) {
    var n = num(v);
    return n === null ? '' : String(Math.round(n * 100) / 100);
  }

  function fillCategoryList() {
    var dl = $('category-options');
    clear(dl);
    var seen = {};
    var names = Object.keys(Links.CODES.ebay.categories || {}).concat(categoriesInUse());
    names.forEach(function (n) {
      var k = catKey(n);
      if (!k || seen[k]) { return; }
      seen[k] = true;
      var o = document.createElement('option');
      o.value = n;
      dl.appendChild(o);
    });
  }

  function editorRaw() {
    var form = $('editor-form');
    return {
      name: $('f-name').value,
      search_on: getRadio(form, 'search_on'),
      status: getRadio(form, 'status'),
      priority: getRadio(form, 'priority'),
      category: $('f-category').value,
      condition: getRadio(form, 'condition'),
      min: $('f-min').value,
      max: $('f-max').value,
      distance: $('f-distance').value,
      what: $('f-what').value,
      target: $('f-target').value,
      notes: $('f-notes').value,
      ebay_alert: $('f-ebay-alert').checked,
      fb_alert: $('f-fb-alert').checked,
      section: $('f-section').value,
      paid: $('f-paid').value,
      paid_on: $('f-paid-on').value,
      sold: $('f-sold').value,
      sold_on: $('f-sold-on').value
    };
  }

  function clearEditorErrors() {
    ERR_IDS.forEach(function (id) {
      $(id + '-err').textContent = '';
      $(id).removeAttribute('aria-invalid');
    });
    var e = $('editor-error');
    e.hidden = true;
    e.textContent = '';
  }

  function showFieldError(id, message) {
    $(id + '-err').textContent = message;
    $(id).setAttribute('aria-invalid', 'true');
  }

  // Money: blank -> null; otherwise a number >= 0 with at most 2 decimals.
  function parseMoney(raw, errors, id, label) {
    var s = raw.trim().replace(/[$,\s]/g, '');
    if (s === '') { return null; }
    if (!/^(\d+\.?\d*|\.\d+)$/.test(s)) { errors[id] = label + ' must be a number, 0 or more.'; return null; }
    var n = Math.round(Number(s) * 100) / 100;
    if (!isFinite(n) || n < 0) { errors[id] = label + ' must be a number, 0 or more.'; return null; }
    if (n > 99999999.99) { errors[id] = label + ' is too large.'; return null; }
    return n;
  }

  function readEditor() {
    var r = editorRaw();
    var errors = {};
    var name = r.name.trim();
    if (!name) { errors['f-name'] = 'Enter a name.'; }

    var min = parseMoney(r.min, errors, 'f-min', 'Min price');
    var max = parseMoney(r.max, errors, 'f-max', 'Max price');
    var target = parseMoney(r.target, errors, 'f-target', 'Target');
    var paid = parseMoney(r.paid, errors, 'f-paid', 'Paid');
    var sold = parseMoney(r.sold, errors, 'f-sold', 'Sold for');
    function day(v) { return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null; }   // blank or a real date
    if (min !== null && max !== null && min > max && !errors['f-min'] && !errors['f-max']) {
      errors['f-max'] = 'Max price must be at least the min price.';
    }

    var distance = null;
    var ds = r.distance.trim();
    if (ds !== '') {
      if (!/^\d+$/.test(ds) || Number(ds) < 1 || Number(ds) > 20000) {
        errors['f-distance'] = 'Use a whole number of miles, 1 or more (or leave blank for your default radius).';
      } else {
        distance = Number(ds);
      }
    }

    function text(v) { var t = v.trim(); return t === '' ? null : t; }

    return {
      errors: errors,
      fields: {
        name: name,
        search_on: oneOf(r.search_on, SEARCH_ON, 'both'),
        status: oneOf(r.status, STATUSES, 'hunting'),
        priority: oneOf(r.priority, PRIORITIES, 'normal'),
        category: text(r.category),
        condition: oneOf(r.condition, CONDITIONS, 'any'),
        min_price: min,
        max_price: max,
        distance_mi: distance,
        what_counts: text(r.what),
        my_target: target,
        my_notes: text(r.notes),
        ebay_alert: !!r.ebay_alert,
        fb_alert: !!r.fb_alert,
        section: oneOf(r.section, SECTIONS, 'other'),
        paid_price: paid,
        paid_on: day(r.paid_on),
        sold_price: sold,
        sold_on: day(r.sold_on)
      }
    };
  }

  function sameValue(a, b) {
    if (a === '' || a === undefined) { a = null; }
    if (b === '' || b === undefined) { b = null; }
    if (typeof a === 'boolean' || typeof b === 'boolean') { return !!a === !!b; }
    if (a === null || b === null) { return a === b; }
    if (typeof a === 'number' || typeof b === 'number') { return Number(a) === Number(b); }
    return String(a) === String(b);
  }

  function researchRows(item) {
    function m(v) { var n = num(v); return n === null ? '—' : money(n); }
    function t(v) { return nonEmpty(v) ? str(v) : '—'; }
    var low = num(item.sold_low), high = num(item.sold_high);
    return [
      ['Suggested target', m(item.suggested_target)],
      ['Usual price', m(item.usual_price)],
      ['Sold range', low === null && high === null ? '—' : (low === null ? '?' : money(low)) + '–' + (high === null ? '?' : money(high))],
      ['Sales found', num(item.sales_found) === null ? '—' : String(num(item.sales_found))],
      ['Confidence', t(item.confidence)],
      ['Researched by', t(item.researched_by)],
      ['Researched on', fmtDate(item.researched_at) || '—'],
      ['Notes', t(item.research_notes)]
    ];
  }

  function openEditor(item) {
    editing = item || null;
    editorBusy = false;
    var form = $('editor-form');
    var it = item || {
      name: '', search_on: 'both', status: 'hunting', priority: 'normal', category: '', condition: 'any',
      min_price: null, max_price: null, distance_mi: null, what_counts: '', my_target: null, my_notes: '',
      ebay_alert: false, fb_alert: false,
      // A new item goes in the section you're looking at, if you picked one
      section: SECTIONS.indexOf(state.category) !== -1 ? state.category : 'other',
      paid_price: null, paid_on: null, sold_price: null, sold_on: null
    };
    if (!item && state.category === 'urgent') { it.priority = 'high'; }
    if (!item && state.category === 'low') { it.priority = 'low'; }

    $('editor-title').textContent = item ? 'Edit item' : 'Add item';
    fillCategoryList();
    $('f-name').value = str(it.name);
    setRadio(form, 'search_on', oneOf(it.search_on, SEARCH_ON, 'both'));
    setRadio(form, 'status', oneOf(it.status, STATUSES, 'hunting'));
    setRadio(form, 'priority', oneOf(it.priority, PRIORITIES, 'normal'));
    $('f-category').value = str(it.category);
    setRadio(form, 'condition', oneOf(it.condition, CONDITIONS, 'any'));
    $('f-min').value = numToInput(it.min_price);
    $('f-max').value = numToInput(it.max_price);
    $('f-distance').value = num(it.distance_mi) === null ? '' : String(num(it.distance_mi));
    $('f-what').value = str(it.what_counts);
    $('f-target').value = numToInput(it.my_target);
    $('f-notes').value = str(it.my_notes);
    $('f-ebay-alert').checked = !!it.ebay_alert;
    $('f-fb-alert').checked = !!it.fb_alert;
    $('f-section').value = oneOf(it.section, SECTIONS, 'other');
    $('f-paid').value = numToInput(it.paid_price);
    $('f-paid-on').value = str(it.paid_on);
    $('f-sold').value = numToInput(it.sold_price);
    $('f-sold-on').value = str(it.sold_on);
    syncMoneyFields(false);

    var research = $('editor-research');
    research.hidden = !item;
    research.open = false;
    var body = $('editor-research-body');
    clear(body);
    if (item) { body.appendChild(facts(researchRows(item))); }

    $('editor-delete').hidden = !item;
    $('editor-save').disabled = false;
    $('editor-save').textContent = 'Save';
    clearEditorErrors();

    var dlg = $('editor');
    dlg.showModal();
    syncModalClass();
    $('editor').querySelector('.sheet-scroll').scrollTop = 0;
    editorSnapshot = JSON.stringify(editorRaw());
    if (!item) { $('f-name').focus(); }
  }

  // The paid / sold fields show only when Status is Bought. Picking Bought
  // fills in today's date (you can change it).
  function syncMoneyFields(justPicked) {
    var bought = getRadio($('editor-form'), 'status') === 'bought';
    $('f-money').hidden = !bought;
    if (bought && justPicked && !$('f-paid-on').value) { $('f-paid-on').value = todayYmd(); }
  }

  function closeEditor() {
    var dlg = $('editor');
    if (dlg.open) { dlg.close(); }
    editing = null;
  }

  async function cancelEditor() {
    if (editorBusy) { return; }
    var dirty = JSON.stringify(editorRaw()) !== editorSnapshot;
    if (dirty) {
      var discard = await confirmDialog('Discard changes?', 'Your edits to this item have not been saved.', 'Discard');
      if (!discard) { return; }
    }
    closeEditor();
  }

  async function saveEditor(ev) {
    ev.preventDefault();
    if (editorBusy) { return; }
    clearEditorErrors();
    var r = readEditor();
    var firstBad = ERR_IDS.filter(function (id) { return r.errors[id]; })[0];
    if (firstBad) {
      ERR_IDS.forEach(function (id) { if (r.errors[id]) { showFieldError(id, r.errors[id]); } });
      $(firstBad).focus();
      return;
    }

    // When editing, send only what changed so nothing else gets overwritten.
    var fields = r.fields;
    if (editing) {
      var changed = {};
      Object.keys(fields).forEach(function (k) {
        if (!sameValue(fields[k], editing[k])) { changed[k] = fields[k]; }
      });
      if (Object.keys(changed).length === 0) { closeEditor(); toast('No changes'); return; }
      fields = changed;
    }

    editorBusy = true;
    if (!editing && !(await okToAdd(fields.name))) { editorBusy = false; return; }
    var saveBtn = $('editor-save');
    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving…';
    try {
      var row = editing ? await DB.updateItem(editing.id, fields) : await DB.addItem(fields);
      var wasNew = !editing;
      mergeItem(row);
      saveCache();
      editorBusy = false;
      closeEditor();
      state.expandedId = matchesFilters(row) ? String(row.id) : state.expandedId;
      renderAll();
      var li = $('list').querySelector('[data-id="' + String(row.id).replace(/"/g, '') + '"]');
      if (li) {
        li.scrollIntoView({ block: 'nearest' });
        var rb = li.querySelector('.row');
        if (rb) { rb.focus({ preventScroll: true }); }
        toast(wasNew ? 'Item added' : 'Item saved');
      } else {
        toast((wasNew ? 'Item added' : 'Item saved') + ', but ' + (whyHidden(row) || 'the current filters hide it'));
      }
    } catch (e) {
      editorBusy = false;
      saveBtn.disabled = false;
      saveBtn.textContent = 'Save';
      if (e && e.kind === 'auth') { leaveApp('Your session expired. Please sign in again.'); return; }
      var box = $('editor-error');
      box.textContent = (e && e.message) || "Couldn't save.";
      box.hidden = false;
    }
  }

  async function deleteFromEditor() {
    if (!editing || editorBusy) { return; }
    var item = editing;
    var ok = await confirmDialog('Delete this item?',
      '“' + (str(item.name) || '(no name)') + '” (#' + item.id + ') will be deleted for good.', 'Delete');
    if (!ok) { return; }
    editorBusy = true;
    $('editor-delete').disabled = true;
    try {
      await DB.deleteItem(item.id);
      removeItem(item.id);
      saveCache();
      editorBusy = false;
      closeEditor();
      renderAll();
      toast('Item deleted');
    } catch (e) {
      editorBusy = false;
      if (e && e.kind === 'auth') { leaveApp('Your session expired. Please sign in again.'); return; }
      var box = $('editor-error');
      box.textContent = (e && e.message) || "Couldn't delete.";
      box.hidden = false;
    } finally {
      $('editor-delete').disabled = false;
    }
  }

  function wireEditor() {
    $('editor-form').addEventListener('submit', saveEditor);
    // Typing in a field clears that field's error message.
    $('editor-form').addEventListener('input', function (ev) {
      var id = ev.target && ev.target.id;
      if (ERR_IDS.indexOf(id) !== -1) {
        $(id + '-err').textContent = '';
        ev.target.removeAttribute('aria-invalid');
      }
    });
    // Picking Bought shows the paid / sold fields.
    $('editor-form').addEventListener('change', function (ev) {
      if (ev.target && ev.target.name === 'status') { syncMoneyFields(true); }
    });
    $('editor-cancel').addEventListener('click', cancelEditor);
    $('editor-x').addEventListener('click', cancelEditor);
    $('editor-delete').addEventListener('click', deleteFromEditor);
    $('editor').addEventListener('cancel', function (ev) { ev.preventDefault(); cancelEditor(); });
    $('editor').addEventListener('close', syncModalClass);
    $('fab').addEventListener('click', function () { openEditor(null); });
  }

  // ---------------------------------------------------------------------------
  // "Bought it": type what you paid, and the item moves to Bought.
  // ---------------------------------------------------------------------------
  var buyingId = null;
  var boughtBusy = false;

  function openBought(item) {
    buyingId = String(item.id);
    boughtBusy = false;
    $('bought-text').textContent = str(item.name) || '(no name)';
    $('b-paid').value = '';
    $('b-paid').removeAttribute('aria-invalid');
    $('b-paid-err').textContent = '';
    $('b-on').value = todayYmd();
    $('bought-error').hidden = true;
    $('bought-save').disabled = false;
    $('bought-save').textContent = 'Save';
    $('bought-dialog').showModal();
    syncModalClass();
    $('b-paid').focus();
  }

  async function saveBought(ev) {
    ev.preventDefault();
    var item = itemById(buyingId);
    if (boughtBusy || !item) { return; }
    var errors = {};
    var paid = parseMoney($('b-paid').value, errors, 'b-paid', 'Price');
    if (errors['b-paid']) {
      showFieldError('b-paid', errors['b-paid']);
      $('b-paid').focus();
      return;
    }
    boughtBusy = true;
    $('bought-error').hidden = true;
    $('bought-save').disabled = true;
    $('bought-save').textContent = 'Saving…';
    try {
      var row = await DB.updateItem(item.id, { status: 'bought', paid_price: paid, paid_on: $('b-on').value || null });
      mergeItem(row);
      if (!matchesFilters(row)) { state.expandedId = null; }
      saveCache();
      $('bought-dialog').close();
      renderAll();
      toast('Moved to Bought: ' + (str(row.name) || '(no name)') + (paid === null ? '' : ', ' + money(paid)));
    } catch (e) {
      if (e && e.kind === 'auth') { leaveApp('Your session expired. Please sign in again.'); return; }
      $('bought-error').textContent = (e && e.message) || "Couldn't save.";
      $('bought-error').hidden = false;
      $('bought-save').disabled = false;
      $('bought-save').textContent = 'Save';
    } finally {
      boughtBusy = false;
    }
  }

  function wireBought() {
    $('bought-form').addEventListener('submit', saveBought);
    $('bought-cancel').addEventListener('click', function () { $('bought-dialog').close(); });
    $('bought-dialog').addEventListener('close', syncModalClass);
    $('b-paid').addEventListener('input', function () {
      $('b-paid-err').textContent = '';
      $('b-paid').removeAttribute('aria-invalid');
    });
  }

  // ---------------------------------------------------------------------------
  // Settings sheet
  // ---------------------------------------------------------------------------
  function currentTheme() {
    var t = 'dark';
    try { t = localStorage.getItem(THEME_KEY) || 'dark'; } catch (e) { /* ignore */ }
    return oneOf(t, ['dark', 'auto', 'light'], 'dark');
  }

  // Switch Dark / Match device / Light right away and remember it on this device.
  function applyTheme(t) {
    t = oneOf(t, ['dark', 'auto', 'light'], 'dark');
    try { localStorage.setItem(THEME_KEY, t); } catch (e) { /* ignore */ }
    document.documentElement.setAttribute('data-theme', t);
    var dark = t === 'dark' || (t === 'auto' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    var meta = $('theme-color');
    if (meta) { meta.setAttribute('content', dark ? '#10141c' : '#eef0ea'); }
  }

  function openSettings() {
    setRadio($('settings'), 'theme', currentTheme());
    var s = state.settings || {};
    $('s-zip').value = str(s.home_zip);
    $('s-fbloc').value = str(s.fb_location_id);
    $('s-radius').value = num(s.default_fb_radius_mi) === null ? '' : String(num(s.default_fb_radius_mi));
    $('s-zip-err').textContent = '';
    $('s-radius-err').textContent = '';
    $('s-zip').removeAttribute('aria-invalid');
    $('s-radius').removeAttribute('aria-invalid');
    var e = $('settings-error');
    e.hidden = true;
    e.textContent = '';
    $('settings-save').disabled = false;
    $('settings-save').textContent = 'Save settings';

    $('pw-new').value = '';
    $('pw-again').value = '';
    var pm = $('pw-msg');
    pm.hidden = true;
    pm.textContent = '';
    $('signed-in-as').textContent = state.email ? 'Signed in as ' + state.email : '';

    $('settings').showModal();
    syncModalClass();
    $('settings').querySelector('.sheet-scroll').scrollTop = 0;
  }

  async function saveSettingsForm(ev) {
    ev.preventDefault();
    var zipEl = $('s-zip'), radEl = $('s-radius');
    var zipErr = $('s-zip-err'), radErr = $('s-radius-err');
    var box = $('settings-error');
    zipErr.textContent = ''; radErr.textContent = '';
    zipEl.removeAttribute('aria-invalid'); radEl.removeAttribute('aria-invalid');
    box.hidden = true;

    var zip = zipEl.value.trim();
    var bad = null;
    if (zip !== '' && !/^\d{5}$/.test(zip)) {
      zipErr.textContent = 'Use exactly 5 digits, or leave blank.';
      zipEl.setAttribute('aria-invalid', 'true');
      bad = zipEl;
    }
    var rs = radEl.value.trim();
    var radius = null;
    if (!/^\d+$/.test(rs) || Number(rs) < 1 || Number(rs) > 100000) {
      radErr.textContent = 'Enter a whole number of miles, 1 or more.';
      radEl.setAttribute('aria-invalid', 'true');
      bad = bad || radEl;
    } else {
      radius = Number(rs);
    }
    if (bad) { bad.focus(); return; }

    var loc = $('s-fbloc').value.trim();
    var m = loc.match(/marketplace\/([^\/?#\s]+)/i);   // forgive a pasted full address
    if (m) { loc = m[1]; }

    var btn = $('settings-save');
    btn.disabled = true;
    btn.textContent = 'Saving…';
    try {
      var row = await DB.saveSettings({
        home_zip: zip === '' ? null : zip,
        fb_location_id: loc === '' ? null : loc,
        default_fb_radius_mi: radius
      });
      state.settings = row;
      saveCache();
      renderList();
      $('settings').close();
      toast('Settings saved');
    } catch (e) {
      btn.disabled = false;
      btn.textContent = 'Save settings';
      if (e && e.kind === 'auth') { leaveApp('Your session expired. Please sign in again.'); return; }
      box.textContent = e.message;
      box.hidden = false;
    }
  }

  async function changePasswordForm(ev) {
    ev.preventDefault();
    var msg = $('pw-msg');
    function say(text, ok) {
      msg.textContent = text;
      msg.className = ok ? 'form-ok' : 'form-error';
      msg.hidden = false;
    }
    var a = $('pw-new').value;
    var b = $('pw-again').value;
    if (a.length < 8) { say('Use at least 8 characters.'); $('pw-new').focus(); return; }
    if (a !== b) { say("The two passwords don't match."); $('pw-again').focus(); return; }
    var btn = $('pw-save');
    btn.disabled = true;
    try {
      await DB.changePassword(a);
      $('pw-new').value = '';
      $('pw-again').value = '';
      say('Password changed.', true);
    } catch (e) {
      if (e && e.kind === 'auth') { leaveApp('Your session expired. Please sign in again.'); return; }
      say(e.message);
    } finally {
      btn.disabled = false;
    }
  }

  async function signOutNow() {
    var btn = $('btn-signout');
    btn.disabled = true;
    try {
      await DB.signOut();
      leaveApp('');
    } catch (e) {
      toast(e.message, true);
    } finally {
      btn.disabled = false;
    }
  }

  function wireSettings() {
    $('btn-settings').addEventListener('click', openSettings);
    $('settings-x').addEventListener('click', function () { $('settings').close(); });
    $('settings').addEventListener('close', syncModalClass);
    $('settings-form').addEventListener('submit', saveSettingsForm);
    $('settings-form').addEventListener('input', function (ev) {
      var id = ev.target && ev.target.id;
      if (id === 's-zip' || id === 's-radius') {
        $(id + '-err').textContent = '';
        ev.target.removeAttribute('aria-invalid');
      }
    });
    $('theme-segs').addEventListener('change', function (ev) { applyTheme(ev.target.value); });
    $('pw-form').addEventListener('submit', changePasswordForm);
    $('btn-signout').addEventListener('click', signOutNow);
    $('confirm').addEventListener('close', syncModalClass);
  }

  // ---------------------------------------------------------------------------
  // Filters + list wiring
  // ---------------------------------------------------------------------------
  function wireList() {
    $('chips').addEventListener('click', function (ev) {
      var chip = ev.target.closest ? ev.target.closest('.chip') : null;
      if (!chip) { return; }
      if (chip.dataset.status) {
        state.status = oneOf(chip.dataset.status, STATUSES.concat(['all']), 'hunting');
      } else if (TOGGLES.indexOf(chip.dataset.toggle) !== -1) {
        state[chip.dataset.toggle] = !state[chip.dataset.toggle];
      }
      renderAll();
    });

    $('category-filter').addEventListener('change', function (ev) {
      state.category = ev.target.value;
      renderList();
    });

    $('search').addEventListener('input', function (ev) {
      state.query = ev.target.value;
      renderList();
    });

    $('list').addEventListener('click', function (ev) {
      var gb = ev.target.closest ? ev.target.closest('.group-btn') : null;
      if (gb) { toggleGroup(gb.dataset.group); return; }
      var act = ev.target.closest ? ev.target.closest('[data-act]') : null;
      if (act) {   // Arrange mode buttons
        var holder = act.closest('li');
        var id = holder && holder.dataset.id;
        if (!id) { return; }
        if (act.dataset.act === 'pos') { openMoveDialog(id); }
        else { moveItem(id, act.dataset.act); }
        return;
      }
      var row = ev.target.closest ? ev.target.closest('.row') : null;
      if (!row) { return; }
      var li = row.parentNode;
      if (li && li.dataset.id) { toggleExpand(li.dataset.id); }
    });

    $('banner-retry').addEventListener('click', function () { refresh(); });
  }

  // ---------------------------------------------------------------------------
  // Quick add: type what you want to look for, tap Add. The new item gets the
  // usual defaults (both sites, hunting, normal priority, any condition) and
  // goes to the top of the list. "More options" opens the full form instead.
  // ---------------------------------------------------------------------------
  var quickAddBusy = false;

  async function submitQuickAdd(ev) {
    ev.preventDefault();
    if (quickAddBusy) { return; }
    var input = $('quick-add-name');
    var name = input.value.replace(/\s+/g, ' ').trim();
    if (!name) {
      input.value = '';
      input.focus();
      toast('Type what you want to look for first.');
      return;
    }
    quickAddBusy = true;
    if (!(await okToAdd(name))) { quickAddBusy = false; return; }
    var btn = $('quick-add-btn');
    btn.disabled = true;
    btn.textContent = 'Adding…';
    try {
      var fields = { name: name, search_on: 'both', status: 'hunting', priority: 'normal', condition: 'any' };
      if (SECTIONS.indexOf(state.category) !== -1) { fields.section = state.category; }
      if (state.category === 'urgent') { fields.priority = 'high'; }
      if (state.category === 'low') { fields.priority = 'low'; }
      var row = await DB.addItem(fields);
      mergeItem(row);
      saveCache();
      input.value = '';
      renderAll();
      toast('Added to the top of ' + GROUP_LABEL[groupOf(row)] + ': ' + name + (whyHidden(row) ? ' (' + whyHidden(row) + ')' : ''));
    } catch (e) {
      handleError(e, "Couldn't add the item.");
    } finally {
      quickAddBusy = false;
      btn.disabled = false;
      btn.textContent = 'Add';
    }
  }

  // Opens the full "Add item" form with what you typed already in the name.
  function quickAddMore() {
    var input = $('quick-add-name');
    var typed = input.value.replace(/\s+/g, ' ').trim();
    input.value = '';
    openEditor(null);
    if (typed) { $('f-name').value = typed; }
  }

  function wireQuickAdd() {
    $('quick-add').addEventListener('submit', submitQuickAdd);
    $('quick-add-more').addEventListener('click', quickAddMore);
  }

  // ---------------------------------------------------------------------------
  // Auth events + start-up
  // ---------------------------------------------------------------------------
  function onAuthEvent(event, session) {
    if (event === 'SIGNED_OUT') {
      if (state.userId) { leaveApp(''); }
    } else if ((event === 'SIGNED_IN' || event === 'INITIAL_SESSION') && session) {
      enterApp(session);
    }
  }

  async function start() {
    try { localStorage.removeItem(LEGACY_MODE_KEY); } catch (e) { /* ignore */ }
    $('boot-reload').addEventListener('click', function () { location.reload(); });

    if (!DB || !Links) {
      bootError('The app could not start (a script failed to load). Check your connection and reload.');
      return;
    }
    wireLogin();
    wireList();
    wireEditor();
    wireBought();
    wireSettings();
    wireArrange();
    wireCheck();
    wireTodo();
    wireQuickAdd();

    if (window.ResizeObserver) {
      new ResizeObserver(measureHeader).observe($('topbar'));
      new ResizeObserver(measureCheckPanel).observe($('check-panel'));
    }
    window.addEventListener('online', function () { refresh(); });
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') {
        flushOrderSave();     // leaving the page: don't lose a move that is still waiting
      } else if (document.visibilityState === 'visible') {
        if (state.userId && Date.now() - state.lastRefresh > REFRESH_AFTER_MS) { refresh(); }
        resumeSweep();
      }
    });
    // pageshow also fires when Safari restores the page from its back/forward cache.
    window.addEventListener('pageshow', function () { resumeSweep(); });
    window.addEventListener('pagehide', function () { flushOrderSave(); });

    try {
      DB.init();
    } catch (e) {
      bootError(e.message);
      return;
    }
    // Deferred: supabase-js can deadlock if you call back into it from inside the callback.
    DB.onAuthChange(function (event, session) {
      setTimeout(function () { onAuthEvent(event, session); }, 0);
    });

    // Instant load: draw the saved copy before asking the server anything.
    var cache = loadCache();
    var optimistic = !!(cache && DB.hasStoredSession());
    if (optimistic) {
      applyCache(cache);
      showScreen('app');
      renderAll();
      resumeSweep();
    }

    var res = await DB.getSession();
    if (res.session) {
      await enterApp(res.session);
    } else if (optimistic && res.error && res.error.kind === 'network') {
      // Offline with an expired token: keep showing the saved copy.
      state.userId = 'offline';
      setBanner('Offline, showing saved copy.');
    } else {
      leaveApp('');
    }
  }

  start();
})();
