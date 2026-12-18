// Background logic against a mocked Firefox: storage, queue, messages, migration, reading memory.
const fs = require("fs"), vm = require("vm"), assert = require("assert");
const root = process.argv[2] || require("path").join(__dirname, "..") + "/";
const same = (a, b, m) => assert.strictEqual(JSON.stringify(a), JSON.stringify(b), m);
const clone = (x) => JSON.parse(JSON.stringify(x));

let store = {};
const session = {};
let onMessage, onInstalled, onCommand, onStartup;
const sent = [];       // tabs.sendMessage calls
const badges = [];     // [tabId, text]
const updated = [];    // tabs.update calls
const created = [];    // tabs.create calls
let pageKeyReply = null;
let uuid = 0;
let offset = 0;

const pick = (keys) => {
  if (keys == null) return clone(store);
  if (typeof keys === "string") return keys in store ? { [keys]: clone(store[keys]) } : {};
  if (Array.isArray(keys)) return Object.fromEntries(keys.filter((k) => k in store).map((k) => [k, clone(store[k])]));
  return Object.fromEntries(Object.entries(keys).map(([k, d]) => [k, k in store ? clone(store[k]) : d]));
};

const browser = {
  runtime: {
    id: "ext", getURL: () => "moz-extension://abc/",
    onInstalled: { addListener: (f) => (onInstalled = f) }, onStartup: { addListener: (f) => (onStartup = f) },
    onMessage: { addListener: (f) => (onMessage = f) }
  },
  contextMenus: { removeAll: async () => {}, create() {}, onClicked: { addListener() {} } },
  commands: { onCommand: { addListener: (f) => (onCommand = f) } },
  tabs: {
    onRemoved: { addListener() {} },
    create: async (o) => { created.push(o); return { id: 7 }; },
    update: async (id, o) => { updated.push([id, o]); },
    query: async () => [{ id: 3 }],
    sendMessage: async (id, m) => {
      sent.push([id, m]);
      if (m.type === "PING") return { ok: true };
      if (m.type === "GET_PAGE_KEY") return pageKeyReply;
      if (m.type === "BUILD_RECORD") return { record: { url: "https://a.com/art/?utm_source=x", title: "T", scrollY: 900, frac: 0.4, docH: 4000, selector: "p", text: "hello", quote: "hello world again", offsetInElement: 5, viewportY: 100 } };
      return {};
    }
  },
  scripting: { executeScript: async () => {} },
  action: { setBadgeText: async ({ text, tabId }) => { badges.push([tabId, text]); }, setBadgeBackgroundColor: async () => {} },
  i18n: { getMessage: (k) => k },
  storage: {
    local: {
      get: async (k) => pick(k),
      set: async (o) => { Object.assign(store, clone(o)); },
      remove: async (k) => { for (const key of [].concat(k)) delete store[key]; }
    },
    session: { get: async (k) => ({ [k]: session[k] }), set: async (o) => Object.assign(session, clone(o)), remove: async (k) => { delete session[k]; } }
  }
};
class FakeDate extends Date { static now() { return Date.now.call(Date) + offset; } }
const ctx = { browser, console, setTimeout, clearTimeout, URL, URLSearchParams, Date: FakeDate, crypto: { randomUUID: () => "id" + ++uuid } };
vm.createContext(ctx);
for (const f of ["marks.js", "background.js"]) vm.runInContext(fs.readFileSync(root + f, "utf8"), ctx);
vm.runInContext("this.T = { addMark, pruneAuto, getSettings };", ctx);
const SM = ctx.SM;

const own = { id: "ext", url: "moz-extension://abc/library.html", tab: { id: 99 } };
const page = (url = "https://a.com/art", extra = {}) => ({ id: "ext", url, tab: { id: 7, incognito: false, ...extra } });
const web = { id: "other", url: "https://evil.example/", tab: { id: 7 } };
const send = (m, s = own) => onMessage(m, s);
const rec = (o) => ({ url: "https://a.com/p#x", title: "A", scrollY: 1000, frac: 0.25, docH: 4000, selector: "p:nth-of-type(3)", text: "hello", offsetInElement: 10, viewportY: 100, ...o });
const reset = () => { store = {}; sent.length = 0; badges.length = 0; updated.length = 0; created.length = 0; pageKeyReply = null; };
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

(async () => {
  // ---- helpers in marks.js ----
  assert.strictEqual(SM.pageKey("https://a.com/x/?utm_source=a&id=2&fbclid=z#frag"), "https://a.com/x?id=2", "tracking params, trailing slash and hash are dropped");
  assert.strictEqual(SM.pageKey("https://a.com/#/route/1"), "https://a.com/#/route/1", "hash routes are kept");
  assert.strictEqual(SM.pageKey("https://a.com/"), "https://a.com/", "root keeps its slash");
  const tf = SM.textFragmentUrl({ url: "https://a.com/p", quote: "The quick brown-fox", before: "intro words here" });
  assert.strictEqual(tf, "https://a.com/p#:~:text=intro%20words%20here-,The%20quick%20brown%2Dfox");
  assert.strictEqual(SM.textFragmentUrl({ url: "https://a.com/p#sec", quote: "some text here" }), "https://a.com/p#sec:~:text=some%20text%20here", "appends to existing hash");
  const long = "word ".repeat(40).trim();
  assert.ok(/text=word%20word[^,]*,[^,]*word$/.test(SM.textFragmentUrl({ url: "https://a.com/", quote: long })), "long quotes become start,end");
  assert.strictEqual(SM.textFragmentUrl({ url: "https://a.com/p", quote: "" }), "https://a.com/p");
  assert.ok(SM.matches({ title: "Alpha", tags: ["docs"], note: "remember" }, "#doc alpha"));
  assert.ok(!SM.matches({ title: "Alpha", tags: ["docs"] }, "#todo"));
  assert.ok(SM.isExcluded("https://sub.example.com/x", ["example.com"]) && !SM.isExcluded("https://notexample.com/", ["example.com"]));
  const md = SM.toMarkdown([SM.sanitize(rec({ label: "Spot [1]", tags: ["a"], note: "n", quote: "some quote here" }))]);
  assert.ok(md.includes("## a.com") && md.includes("#a") && md.includes(":~:text=some%20quote%20here"));
  const html = SM.toNetscape([SM.sanitize(rec({ label: "A <b>", tags: ["x", "y"] }))]);
  assert.ok(html.includes("NETSCAPE-Bookmark-file-1") && html.includes('TAGS="x,y"') && html.includes("A &lt;b&gt;"));
  const exported = JSON.parse(SM.toJSON([SM.sanitize(rec())]));
  assert.strictEqual(exported.format, "scrollmark-export");
  assert.strictEqual(exported.version, 2);
  assert.strictEqual(SM.parseImport(JSON.stringify({ format: "scrollmark-export", version: 1, scrollmarks: [rec()] })).list.length, 1, "v1 import");
  assert.strictEqual(SM.parseImport(JSON.stringify([rec()])).list.length, 1, "bare array import");
  assert.strictEqual(SM.parseImport("nope").error, "json");
  assert.strictEqual(SM.parseImport("{}").error, "format");
  assert.strictEqual(SM.sanitize({ url: "javascript:alert(1)" }), null, "non-web URLs rejected");
  const clean = SM.cleanSettings({ retentionDays: 99999, autoMinPercent: -5, theme: "neon", excluded: [" A.com ", "a.com", ""], highlightColor: "red" });
  assert.strictEqual(clean.retentionDays, 3650); assert.strictEqual(clean.autoMinPercent, 0);
  assert.strictEqual(clean.theme, "system"); same(clean.excluded, ["a.com"]); assert.strictEqual(clean.highlightColor, "#F8D018");
  same(SM.cleanTags(["  Docs ", "#docs", "two words", ""]), ["docs", "two-words"]);

  // ---- saving, dedupe, previous for undo ----
  const add = (r) => ctx.T.addMark(SM.sanitize(r));
  const first = await add(rec());
  assert.ok(first.ok && !first.updated && first.previous === null);
  same([first.mark.tags, first.mark.frac, first.mark.docH], [[], 0.25, 4000]);
  const second = await add(rec({ scrollY: 1040, url: "https://a.com/p#y", frac: 0.26 }));
  assert.ok(second.updated && second.previous.scrollY === 1000, "nearby save updates and returns the previous version");
  assert.strictEqual(store.scrollmarks.length, 1);
  assert.strictEqual((await add(rec({ scrollY: 5000, selector: "div" }))).updated, false);
  assert.strictEqual((await add(rec({ url: "https://b.com/" }))).updated, false);
  assert.strictEqual((await add(rec({ url: "https://a.com/p/?utm_medium=mail", scrollY: 1010 }))).updated, true, "tracking params don't make a new page");
  assert.strictEqual(store.scrollmarks.length, 3);

  // ---- own-page edits ----
  const id = store.scrollmarks.find((m) => m.url.includes("a.com/p") && m.scrollY < 2000).id;
  assert.strictEqual(await send({ type: "UPDATE_MARK", id, patch: { label: "  My spot ", note: " read later ", tags: ["Docs", "#docs", "to do"] } }), true);
  let m = store.scrollmarks.find((x) => x.id === id);
  same([m.label, m.note, m.tags], ["My spot", "read later", ["docs", "to-do"]]);
  await add(rec({ scrollY: 1020 }));
  m = store.scrollmarks.find((x) => x.id === id);
  same([m.label, m.note, m.tags], ["My spot", "read later", ["docs", "to-do"]], "re-saving keeps label, note and tags");
  await send({ type: "UPDATE_MARK", id, patch: { label: " ", note: "" } });
  m = store.scrollmarks.find((x) => x.id === id);
  assert.ok(!("label" in m) && !("note" in m));
  assert.strictEqual(await send({ type: "TAG_MANY", ids: [id, "nope"], add: ["x"], remove: ["docs"] }), 1);
  same(store.scrollmarks.find((x) => x.id === id).tags, ["to-do", "x"]);
  assert.strictEqual(await send({ type: "TAG_MANY", ids: [id], add: ["x"] }), 0, "no change, no write");

  // ---- delete and undo ----
  const removed = await send({ type: "DELETE_MARKS", ids: [id] });
  assert.strictEqual(removed.length, 1);
  assert.strictEqual(store.scrollmarks.length, 2);
  same(await send({ type: "INSERT_MARKS", marks: removed }), { added: 1, skipped: 0 });
  assert.strictEqual(store.scrollmarks.length, 3);
  same(await send({ type: "INSERT_MARKS", marks: [removed[0], { url: "ftp://x" }, null, rec({ id: "new1" })] }), { added: 1, skipped: 3 });
  await Promise.all([1, 2, 3, 4, 5].map((n) => send({ type: "INSERT_MARKS", marks: [rec({ id: "c" + n, scrollY: n * 1000 })] })));
  assert.strictEqual(store.scrollmarks.filter((x) => x.id.startsWith("c")).length, 5, "concurrent writes survive");
  const times = store.scrollmarks.map((x) => x.savedAt);
  same(times, [...times].sort((a, b) => b - a));

  // ---- undo of a save ----
  reset();
  const fresh = await add(rec({ url: "https://u.com/", scrollY: 300 }));
  assert.strictEqual(await send({ type: "UNDO_SAVE", id: fresh.mark.id, previous: null }, page()), true);
  assert.strictEqual(store.scrollmarks.length, 0, "undoing a new save removes it");
  const base = await add(rec({ url: "https://u.com/", scrollY: 300 }));
  const upd = await add(rec({ url: "https://u.com/", scrollY: 330 }));
  await send({ type: "UNDO_SAVE", id: upd.mark.id, previous: upd.previous }, page());
  assert.strictEqual(store.scrollmarks[0].scrollY, 300, "undoing an update restores the old position");
  assert.strictEqual(store.scrollmarks[0].id, base.mark.id);

  // ---- who may do what ----
  reset();
  await add(rec());
  const before = JSON.stringify(store);
  for (const type of ["UPDATE_MARK", "DELETE_MARKS", "TAG_MANY", "INSERT_MARKS", "OPEN_MARK", "SAVE_ACTIVE", "SETTINGS_SET", "AUTO_CLEAR_ALL", "AUTO_DELETE", "AUTO_PROMOTE"]) {
    assert.strictEqual(send({ type, id: "x", ids: ["x"], marks: [rec()], record: rec(), tabId: 1, patch: { theme: "dark" }, key: "k" }, web), undefined, type + " from a web page");
    assert.strictEqual(send({ type, id: "x", ids: ["x"], marks: [rec()], record: rec(), tabId: 1, patch: { theme: "dark" }, key: "k" }, { id: "ext", url: "https://a.com/", tab: { id: 1 } }) === undefined, true, type + " from a content script");
  }
  assert.strictEqual(JSON.stringify(store), before);
  for (const type of ["GET_PENDING_RESTORE", "AUTO_SAVE", "AUTO_CLEAR", "PAGE_COUNT", "EXCLUDE_SITE"]) assert.strictEqual(send({ type, record: rec(), url: "https://a.com/", count: 1 }, own), undefined, type + " from an own page");
  assert.strictEqual(send({ type: "AUTO_SAVE", record: rec() }, web), undefined, "foreign extension id");

  // ---- settings ----
  reset();
  const s1 = await send({ type: "SETTINGS_SET", patch: { autoResume: true, retentionDays: 0, theme: "dark", bogus: 1 } });
  same([s1.autoResume, s1.retentionDays, s1.theme, "bogus" in s1], [true, 1, "dark", false]);
  assert.strictEqual(store.settings.theme, "dark");
  await send({ type: "SETTINGS_SET", patch: { retentionDays: 30 } });

  // ---- reading memory ----
  const auto = async (url, extra = {}, sender) => send({ type: "AUTO_SAVE", record: rec({ url, ...extra }) }, sender || page(url));
  assert.strictEqual((await auto("https://a.com/art")).ok, true);
  assert.ok(store["ap:https://a.com/art"] && store["ap:https://a.com/art"].at, "stored under its own key");
  assert.ok(!("id" in store["ap:https://a.com/art"]) && !("label" in store["ap:https://a.com/art"]));
  assert.strictEqual((await auto("https://a.com/art/?utm_source=z#top")).ok, true);
  assert.strictEqual(Object.keys(store).filter((k) => k.startsWith("ap:")).length, 1, "same page, one entry");
  assert.strictEqual((await auto("https://a.com/other", {}, page("https://a.com/other", { incognito: true }))).ok, false, "never in private windows");
  assert.strictEqual((await auto("file:///tmp/x.html")).ok, false, "not for local files");
  await send({ type: "SETTINGS_SET", patch: { excluded: ["b.com"] } });
  assert.strictEqual((await auto("https://www.b.com/x")).ok, false, "excluded site");
  await send({ type: "SETTINGS_SET", patch: { autoResume: false } });
  assert.strictEqual((await auto("https://c.com/x")).ok, false, "off by default setting respected");
  await send({ type: "SETTINGS_SET", patch: { autoResume: true } });
  await send({ type: "AUTO_CLEAR", url: "https://a.com/art" }, page());
  assert.ok(!("ap:https://a.com/art" in store));
  await auto("https://a.com/one", { title: "One", frac: 0.5 });
  const promoted = await send({ type: "AUTO_PROMOTE", key: "https://a.com/one" });
  assert.ok(promoted.ok && store.scrollmarks.some((x) => x.url === "https://a.com/one"), "promote to a bookmark");
  await send({ type: "EXCLUDE_SITE" }, page("https://news.d.com/article"));
  assert.ok(store.settings.excluded.includes("news.d.com"), "site taken from the sender, not the message");
  // retention and cap
  store["ap:https://old.com/"] = { url: "https://old.com/", at: Date.now() - 40 * 86400000, scrollY: 1, frac: 0.5 };
  for (let i = 0; i < 12; i++) store["ap:https://many.com/" + i] = { url: "https://many.com/" + i, at: Date.now() - i * 1000, scrollY: 1, frac: 0.5 };
  await send({ type: "SETTINGS_SET", patch: { maxPages: 10, retentionDays: 31 } });
  const left = Object.keys(store).filter((k) => k.startsWith("ap:"));
  assert.ok(!left.includes("ap:https://old.com/"), "old entries pruned after shrinking retention");
  assert.ok(left.length <= 10, "cap enforced: " + left.length);
  assert.ok(left.includes("ap:https://many.com/0") && !left.includes("ap:https://many.com/11"), "oldest dropped first");
  await send({ type: "AUTO_CLEAR_ALL" });
  assert.strictEqual(Object.keys(store).filter((k) => k.startsWith("ap:")).length, 0);
  assert.ok(store.scrollmarks.length >= 1, "clearing reading memory keeps bookmarks");

  // ---- migration from 1.x data ----
  reset();
  store = { scrollmarks: [{ id: "old1", url: "https://a.com/x", title: "Old", scrollY: 500, selector: "p", text: "t", offsetInElement: 3, viewportY: 90, savedAt: 1000, label: "Mine" }, { url: "chrome://nope" }, { id: "old2", url: "https://b.com/", scrollY: 10, savedAt: 2000 }] };
  await onInstalled();
  assert.strictEqual(store.schemaVersion, 2);
  assert.strictEqual(store.scrollmarks.length, 2, "invalid record dropped");
  const old = store.scrollmarks.find((x) => x.id === "old1");
  same([old.tags, old.label, old.scrollY, old.frac, old.docH], [[], "Mine", 500, 0, 0]);
  await onInstalled();
  assert.strictEqual(store.scrollmarks.length, 2, "idempotent");

  // ---- badge ----
  reset();
  await send({ type: "PAGE_COUNT", count: 3 }, page());
  same(badges.at(-1), [7, "3"]);
  await send({ type: "PAGE_COUNT", count: 0 }, page());
  same(badges.at(-1), [7, ""]);

  // ---- saving from the shortcut: flash, toast message, then the count again ----
  reset();
  await send({ type: "PAGE_COUNT", count: 2 }, page());
  await onCommand("save-position", { id: 7 });
  await tick(30);
  const saved = sent.find(([, x]) => x.type === "SHOW_SAVED");
  assert.ok(saved && saved[1].mark.tags && saved[1].updated === false, "content script gets the toast message");
  assert.strictEqual(store.scrollmarks[0].url, "https://a.com/art/?utm_source=x");
  assert.strictEqual(badges.at(-1)[1], "✓");
  await send({ type: "PAGE_COUNT", count: 3 }, page());
  assert.strictEqual(badges.at(-1)[1], "✓", "count doesn't overwrite the flash");
  await tick(1700);
  assert.strictEqual(badges.at(-1)[1], "3", "badge returns to the page count");
  sent.length = 0;
  await onCommand("marker-next", { id: 7 });
  await onCommand("marker-prev", { id: 7 });
  await tick(30);
  same(sent.filter(([, x]) => x.type === "JUMP_MARKER").map(([, x]) => x.dir), [1, -1]);

  // ---- opening ----
  reset();
  store.settings = { openIn: "tab" };
  same(await send({ type: "OPEN_MARK", record: rec(), source: "popup", tabId: 3 }), { ok: true });
  assert.strictEqual(created.length, 1);
  const got = await send({ type: "GET_PENDING_RESTORE" }, page());
  assert.strictEqual(got.url, "https://a.com/p#x");
  assert.strictEqual(await send({ type: "GET_PENDING_RESTORE" }, page()), null, "consumed once");
  store.settings = { openIn: "current" };
  pageKeyReply = { key: SM.pageKey("https://a.com/p#x") };
  same(await send({ type: "OPEN_MARK", record: rec(), source: "popup", tabId: 3 }), { ok: true, reused: true });
  assert.ok(sent.some(([id, x]) => id === 3 && x.type === "RESTORE_POSITION"), "same page: scroll without reloading");
  pageKeyReply = { key: "https://other.com/" };
  await send({ type: "OPEN_MARK", record: rec(), source: "sidebar", tabId: 3 });
  same(updated.at(-1), [3, { url: "https://a.com/p#x" }], "different page: current tab navigates");
  assert.ok(await send({ type: "GET_PENDING_RESTORE" }, { id: "ext", url: "https://a.com/", tab: { id: 3 } }));
  await send({ type: "OPEN_MARK", record: rec(), source: "library", tabId: 3 });
  assert.strictEqual(created.length, 2, "the library always opens a new tab");
  await send({ type: "GET_PENDING_RESTORE" }, page());
  await send({ type: "OPEN_MARK", record: rec(), source: "library" });
  offset = 61000;
  assert.strictEqual(await send({ type: "GET_PENDING_RESTORE" }, page()), null, "stale pending restores expire");
  offset = 0;
  same(await send({ type: "OPEN_MARK", record: { url: "javascript:1" } }), { ok: false });

  console.log("background logic: all assertions passed");
})().catch((e) => { console.error(e); process.exit(1); });
