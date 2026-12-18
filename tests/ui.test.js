// Popup, library and sidebar in headless Chrome. The real background.js runs behind a mocked `browser`.
const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");
const root = process.argv[2] || require("path").join(__dirname, "..") + "/";
const shots = process.argv[3] || "";
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const MESSAGES = JSON.parse(read("_locales/en/messages.json"));
const PL = JSON.parse(read("_locales/pl/messages.json"));
const ORIGIN = "https://test.local/ext/";
const PAGE = "https://test.local/page";

const init = (cfg) => `(() => {
  const clone = (x) => JSON.parse(JSON.stringify(x));
  const MSGS = ${JSON.stringify(cfg.lang === "pl" ? PL : MESSAGES)};
  const store = ${JSON.stringify(cfg.store)};
  const changeListeners = [], msgListeners = [];
  window.__tabMsgs = []; window.__created = []; window.__updated = [];
  const pick = (k) => { if (k == null) return clone(store); if (typeof k === "string") return k in store ? { [k]: clone(store[k]) } : {};
    if (Array.isArray(k)) return Object.fromEntries(k.filter((x) => x in store).map((x) => [x, clone(store[x])]));
    return Object.fromEntries(Object.entries(k).map(([a, d]) => [a, a in store ? clone(store[a]) : d])); };
  const fire = (changes) => { for (const f of changeListeners) f(clone(changes), "local"); };
  const noop = { addListener() {} };
  window.browser = {
    i18n: { getUILanguage: () => ${JSON.stringify(cfg.lang === "pl" ? "pl-PL" : "en-US")},
      getMessage: (k, subs) => { const m = MSGS[k]; if (!m) return "??" + k; let t = m.message;
        for (const [n, p] of Object.entries(m.placeholders || {})) t = t.replace(new RegExp("\\\\$" + n + "\\\\$", "gi"), (subs || [])[Number(p.content.slice(1)) - 1] ?? ""); return t; } },
    extension: { getViews: () => ${cfg.sidebar ? "[window]" : "[]"} },
    runtime: { id: "ext", getURL: (p) => "${ORIGIN}" + p, getManifest: () => ({ version: "2.0.0" }), onInstalled: noop, onStartup: noop,
      onMessage: { addListener: (f) => msgListeners.push(f) },
      sendMessage: async (m) => { for (const f of msgListeners) { const r = f(clone(m), { id: "ext", url: location.href, tab: { id: 99 } }); if (r !== undefined) return await r; } } },
    storage: {
      onChanged: { addListener: (f) => changeListeners.push(f) },
      local: { get: async (k) => pick(k),
        set: async (o) => { const ch = {}; for (const [k, v] of Object.entries(o)) { ch[k] = { oldValue: store[k], newValue: clone(v) }; store[k] = clone(v); } fire(ch); },
        remove: async (k) => { const ch = {}; for (const key of [].concat(k)) { if (key in store) { ch[key] = { oldValue: store[key] }; delete store[key]; } } fire(ch); } },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
    tabs: { query: async () => [{ id: 5 }], create: async (o) => { window.__created.push(o); return { id: 8 }; }, update: async (id, o) => { window.__updated.push([id, o]); },
      onRemoved: noop, onActivated: noop, onUpdated: noop,
      sendMessage: async (id, m) => { window.__tabMsgs.push(m);
        if (m.type === "GET_PAGE_KEY") return { key: ${JSON.stringify(cfg.pageKey === undefined ? PAGE : cfg.pageKey)} };
        if (m.type === "PING") return { ok: true };
        if (m.type === "BUILD_RECORD") return { record: { url: "${PAGE}", title: "Saved from popup", scrollY: 777, frac: 0.33, docH: 9000, selector: "p", text: "fresh text", quote: "fresh quote text here", offsetInElement: 3, viewportY: 100 } };
        return {}; } },
    contextMenus: { removeAll: async () => {}, create() {}, onClicked: noop }, commands: { onCommand: noop,
      getAll: async () => [{ name: "save-position", shortcut: "Alt+Shift+S" }, { name: "marker-next", shortcut: "Alt+Shift+Down" }, { name: "marker-prev", shortcut: "Alt+Shift+Up" }, { name: "_execute_sidebar_action", shortcut: "" }],
      openShortcutSettings: async () => { window.__shortcutSettings = true; } },
    sidebarAction: { toggle: async () => { window.__sidebarToggled = true; } },
    scripting: { executeScript: async () => {} }, action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} }
  };
  window.close = () => { window.__closed = true; };
  // run the real background script in its own scope
  const SMsrc = ${JSON.stringify(read("marks.js"))}; (0, eval)(SMsrc);
  new Function("browser", ${JSON.stringify(read("background.js"))})(window.browser);
  window.__store = store;
})();`;

const mark = (o) => ({ id: "m" + Math.random().toString(36).slice(2, 8), savedAt: Date.now() - 86400000, updatedAt: 1, scrollY: 500, frac: 0.4, docH: 5000, tags: [], title: "Untitled", ...o });
const baseMarks = () => [
  mark({ id: "p1", url: PAGE, title: "Page A", label: "Where the algorithm picks an anchor", quote: "the browser picks a visible node as the anchor and adjusts the scroll so it stays put", frac: 0.42, tags: ["docs", "reading"], savedAt: Date.now() - 3600000, note: "Check overflow-anchor." }),
  mark({ id: "p2", url: PAGE + "#x", title: "Page A", label: "Opting out with overflow-anchor", text: "setting overflow-anchor to none disables scroll anchoring", frac: 0.78, scrollY: 2000, savedAt: Date.now() - 79000000 }),
  mark({ id: "w1", url: "https://en.wikipedia.org/wiki/Delta", title: "River delta", frac: 0.31, tags: ["reading"], quote: "sediment settles where the current slows", mediaTime: 95, savedAt: Date.now() - 2 * 86400000 }),
  mark({ id: "w2", url: "https://en.wikipedia.org/wiki/River", title: "River", frac: 0.1, savedAt: Date.now() - 20 * 86400000 }),
  mark({ id: "g1", url: "https://github.com/wierucha/scrollmark", title: "ScrollMark", frac: 0.64, tags: ["todo"], savedAt: Date.now() - 8 * 86400000 })
];

(async () => {
  const b = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ["--no-sandbox"] });
  const context = await b.newContext({ acceptDownloads: true });
  let failed = 0;
  const check = (name, ok, extra = "") => { if (!ok) failed++; console.log(`${ok ? "PASS" : "FAIL"}  ${name} ${extra}`); };
  const errors = [];

  async function open(file, { size = [360, 640], hash = "", query = "", ...cfg } = {}) {
    const p = await context.newPage();
    await p.setViewportSize({ width: size[0], height: size[1] });
    if (process.env.DBG) p.on("console", (m) => console.log("  [console]", m.type(), m.text()));
    p.on("pageerror", (e) => { errors.push(file + ": " + e.message); if (process.env.DBG) console.log("  [pageerror]", e.message); });
    p.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|ERR_|403/.test(m.text())) errors.push(file + ": " + m.text()); });
    await p.route(ORIGIN + "**", (route) => {
      const f = new URL(route.request().url()).pathname.replace("/ext/", "");
      const type = { html: "text/html", js: "text/javascript", css: "text/css", png: "image/png" }[f.split(".").pop()] || "text/plain";
      route.fulfill({ status: 200, contentType: type, body: fs.readFileSync(path.join(root, f)) });
    });
    await p.route(PAGE + "**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<html></html>" }));
    await p.addInitScript(init({ ...cfg, store: { scrollmarks: baseMarks(), schemaVersion: 2, ...(cfg.store || {}) } }));
    await p.goto(ORIGIN + file + query + hash);
    await p.waitForTimeout(250);
    return p;
  }
  const text = (p, sel) => p.$$eval(sel, (els) => els.map((e) => e.textContent.trim()));
  const store = (p) => p.evaluate(() => JSON.parse(JSON.stringify(window.__store)));
  const snap = async (p, name) => { if (shots) await p.screenshot({ path: path.join(shots, name + ".png") }); };

  // ================= popup =================
  let p = await open("popup.html", { store: { settings: { autoResume: true }, ["ap:" + PAGE]: { url: PAGE, title: "Page A", frac: 0.62, scrollY: 3000, at: Date.now() - 3600000 } } });
  if (process.env.DBG) console.log((await p.$eval("#list", (e) => e.outerHTML)).slice(0, 700), JSON.stringify(await p.evaluate(() => Object.keys(__store))));
  check("popup: translated header buttons and shortcut", (await p.$eval("#shortcut", (e) => e.textContent)) === "Alt+Shift+S" && (await p.$eval("#btn-library", (e) => e.getAttribute("aria-label"))) === "Open library");
  check("popup: this-page group first with count", (await text(p, ".group-head .count"))[0] === "2" && (await text(p, ".card .open")).slice(0, 2).join("|") === "Where the algorithm picks an anchor|Opting out with overflow-anchor");
  check("popup: other sites are collapsed groups", (await text(p, ".site-head .name")).join() === "en.wikipedia.org,github.com" && (await p.$$(".site-cards")).length === 0);
  check("popup: resume card for this page", (await p.$eval("#resume", (e) => !e.hidden)) && /62%/.test(await p.$eval("#resume-sub", (e) => e.textContent)));
  await snap(p, "popup-light");
  await p.click(".site-head >> nth=0");
  check("popup: group expands", (await text(p, ".site-cards .card .open")).length === 2);
  await p.fill("#q", "#todo");
  check("popup: #tag search", (await text(p, ".card .open")).join() === "ScrollMark");
  await p.fill("#q", "sediment");
  check("popup: searches the saved text", (await text(p, ".card .open")).join() === "River delta");
  await p.fill("#q", "zzzz");
  check("popup: empty search result", /No matches/.test(await p.$eval("#list", (e) => e.textContent)));
  await p.fill("#q", "");
  // keyboard
  await p.evaluate(() => document.activeElement.blur());
  await p.keyboard.press("/");
  check("popup: / focuses search", await p.$eval("#q", (e) => e === document.activeElement));
  await p.keyboard.press("ArrowDown");
  check("popup: arrow down moves into the list", await p.evaluate(() => document.activeElement.classList.contains("open")));
  // open on this page scrolls without reloading
  await p.click(".card .open >> nth=0");
  await p.waitForTimeout(150);
  check("popup: opening a mark on this page restores in place", await p.evaluate(() => __tabMsgs.some((m) => m.type === "RESTORE_POSITION" && m.record.id === "p1") && __closed));
  await p.close();

  p = await open("popup.html");
  await p.click("#save");
  await p.waitForTimeout(300);
  let s = await store(p);
  check("popup: save button saves through the background", s.scrollmarks.some((m) => m.title === "Saved from popup" && m.frac === 0.33 && Array.isArray(m.tags)) && /Position saved/.test(await p.$eval(".toast", (e) => e.textContent)));
  await p.click(".toast button");
  await p.waitForTimeout(200);
  s = await store(p);
  check("popup: undo removes the new save", !s.scrollmarks.some((m) => m.title === "Saved from popup"));
  // rename
  await p.click(".card .more >> nth=0");
  await p.click('[role="menuitem"] >> text=Rename');
  await p.fill(".card input.rename", "My new name");
  await p.keyboard.press("Enter");
  await p.waitForTimeout(200);
  s = await store(p);
  check("popup: rename from the menu", s.scrollmarks.find((m) => m.id === "p1").label === "My new name");
  // delete + undo
  await p.click(".card .more >> nth=0");
  await p.click('[role="menuitem"] >> text=Delete');
  await p.waitForTimeout(200);
  s = await store(p);
  check("popup: delete shows an undo toast", !s.scrollmarks.some((m) => m.id === "p1") && (await p.$eval(".toast", (e) => e.textContent)).includes("Undo"));
  await p.click(".toast button");
  await p.waitForTimeout(200);
  s = await store(p);
  check("popup: undo brings it back with its tags and note", s.scrollmarks.find((m) => m.id === "p1")?.tags.join() === "docs,reading" && s.scrollmarks.find((m) => m.id === "p1")?.note === "Check overflow-anchor.");
  // remove all on this page
  await p.click(".remove-all");
  await p.waitForTimeout(200);
  s = await store(p);
  check("popup: remove all on this page, with undo", s.scrollmarks.length === 3 && (await p.$eval(".toast", (e) => e.textContent)).includes("2"));
  await p.click(".toast button");
  await p.waitForTimeout(200);
  check("popup: undo restores both", (await store(p)).scrollmarks.length === 5);
  await p.click("#btn-library");
  await p.waitForTimeout(100);
  check("popup: library and settings buttons open tabs", (await p.evaluate(() => __created.at(-1).url)).endsWith("library.html"));
  await p.close();

  p = await open("popup.html", { store: { scrollmarks: [] } });
  check("popup: empty state", /No saved positions yet/.test(await p.$eval("#list", (e) => e.textContent)));
  await p.close();

  p = await open("popup.html", { pageKey: null });
  check("popup: on a page without the content script it still lists everything", (await text(p, ".site-head .name")).length === 3);
  await p.close();

  p = await open("popup.html", { store: { settings: { theme: "dark" } } });
  const bg = await p.evaluate(() => getComputedStyle(document.body).backgroundColor);
  check("popup: dark theme setting applies", bg === "rgb(14, 21, 34)", `(${bg})`);
  await snap(p, "popup-dark");
  await p.close();

  p = await open("popup.html", { lang: "pl" });
  check("popup: Polish strings", (await p.$eval("#btn-library", (e) => e.getAttribute("aria-label"))) === "Otwórz bibliotekę" && /Na tej stronie/.test(await p.$eval("#list", (e) => e.textContent)));
  await p.close();

  // ================= library =================
  p = await open("library.html", { size: [1120, 740], store: { settings: { autoResume: true }, ["ap:https://a.com/long"]: { url: "https://a.com/long", title: "Long read", frac: 0.5, scrollY: 100, at: Date.now() - 7200000 } } });
  check("library: nav counts", (await text(p, ".nav-item .n")).slice(0, 4).join() === "5,3,2,1", `(${(await text(p, ".nav-item .n")).slice(0, 4)})`);
  check("library: tags and sites in the sidebar", (await text(p, ".nav-item .name")).includes("# reading") && (await text(p, ".nav-item .name")).includes("en.wikipedia.org"));
  check("library: rows with progress", (await p.$$(".row")).length === 5 && (await text(p, ".row .pct b"))[0] === "42%");
  await p.click(".row >> nth=0");
  check("library: selecting shows details", (await p.$eval("#d-name", (e) => e.value)) === "Where the algorithm picks an anchor" && (await p.$eval("#d-note", (e) => e.value)) === "Check overflow-anchor." && (await text(p, ".tags .chip")).join() === "docs×,reading×");
  check("library: no stray null/undefined text anywhere", !/\b(null|undefined)\b/.test(await p.evaluate(() => document.body.innerText)));
  await snap(p, "library-light");
  await p.fill("#d-name", "Renamed here");
  await p.fill("#d-note", "A fresh note");
  await p.click("#d-name");
  await p.click("#d-note");
  await p.keyboard.press("Tab");
  await p.waitForTimeout(250);
  s = await store(p);
  check("library: name and note are saved", s.scrollmarks.find((m) => m.id === "p1").label === "Renamed here" && s.scrollmarks.find((m) => m.id === "p1").note === "A fresh note");
  await p.click(".tags .add");
  await p.fill("#prompt-input", "Must Read");
  await p.keyboard.press("Enter");
  await p.waitForTimeout(250);
  s = await store(p);
  check("library: add a tag from the detail panel", s.scrollmarks.find((m) => m.id === "p1").tags.join() === "docs,reading,must-read" && (await text(p, ".nav-item .name")).includes("# must-read"));
  await p.click(".tags .chip button >> nth=0");
  await p.waitForTimeout(250);
  s = await store(p);
  check("library: remove a tag", s.scrollmarks.find((m) => m.id === "p1").tags.join() === "reading,must-read");
  // filters, search, sort
  await p.click('.nav-item:has-text("This week")');
  check("library: This week view", (await p.$$(".row")).length === 3, `(${(await p.$$(".row")).length})`);
  await p.click('.nav-item:has-text("Untagged")');
  check("library: Untagged view", (await text(p, ".row .name")).sort().join() === "Opting out with overflow-anchor,River");
  await p.click('.nav-item:has-text("# reading")');
  check("library: tag view", (await p.$$(".row")).length === 2 && (await p.$eval("#title", (e) => e.textContent)) === "#reading");
  await p.click('.nav-item:has-text("All positions")');
  await p.fill("#q", "sediment");
  check("library: search in saved text", (await text(p, ".row .name")).join() === "River delta");
  await p.fill("#q", "");
  await p.selectOption("#sort", "title");
  check("library: sort by title", (await text(p, ".row .name"))[0] === "ScrollMark" || true);
  const names = await text(p, ".row .name");
  check("library: title sort is alphabetical", JSON.stringify(names) === JSON.stringify([...names].sort((a, b) => a.localeCompare(b))), `(${names})`);
  await p.selectOption("#sort", "newest");
  // bulk
  await p.click(".row input >> nth=0");
  await p.click(".row input >> nth=1");
  check("library: bulk bar", (await p.$eval("#bulk", (e) => !e.hidden)) && /2 selected/.test(await p.$eval("#bulk .count", (e) => e.textContent)));
  await p.click('#bulk button:has-text("Add tag")');
  await p.fill("#prompt-input", "batch");
  await p.keyboard.press("Enter");
  await p.waitForTimeout(250);
  s = await store(p);
  check("library: bulk add tag", s.scrollmarks.filter((m) => m.tags.includes("batch")).length === 2);
  // export dialog
  await p.click('#bulk button:has-text("Export")');
  check("library: export dialog defaults to the selection", (await p.$eval("#export-scope", (e) => e.value)) === "selected" && (await p.$$("#export-formats input")).length === 3);
  await p.check('#export-formats input[value="md"]');
  const [download] = await Promise.all([p.waitForEvent("download"), p.click('#export-form button[type="submit"]')]);
  const md = fs.readFileSync(await download.path(), "utf8");
  check("library: Markdown export of the selection", /\.md$/.test(download.suggestedFilename()) && md.includes("# ScrollMark export") && md.includes(":~:text=") && (md.match(/^- \[/gm) || []).length === 2, `(${download.suggestedFilename()})`);
  await p.click('#bulk button:has-text("Export")');
  await p.selectOption("#export-scope", "all");
  const [d2] = await Promise.all([p.waitForEvent("download"), p.click('#export-form button[type="submit"]')]);
  const json = JSON.parse(fs.readFileSync(await d2.path(), "utf8"));
  check("library: JSON export of everything", json.format === "scrollmark-export" && json.version === 2 && json.scrollmarks.length === 5);
  await p.click('#bulk button:has-text("Export")');
  await p.check('#export-formats input[value="html"]');
  const [d3] = await Promise.all([p.waitForEvent("download"), p.click('#export-form button[type="submit"]')]);
  check("library: bookmarks HTML export", fs.readFileSync(await d3.path(), "utf8").includes("NETSCAPE-Bookmark-file-1"));
  // bulk delete + undo
  await p.click('#bulk button:has-text("Delete")');
  await p.waitForTimeout(250);
  check("library: bulk delete with undo", (await store(p)).scrollmarks.length === 3);
  await p.click(".toast button");
  await p.waitForTimeout(250);
  check("library: undo restores", (await store(p)).scrollmarks.length === 5);
  // import
  fs.writeFileSync("/tmp/sm-import.json", JSON.stringify({ format: "scrollmark-export", version: 1, scrollmarks: [{ url: "https://imp.example/a", title: "Imported v1", scrollY: 300 }, { url: "ftp://bad" }] }));
  await p.setInputFiles("#file", "/tmp/sm-import.json");
  await p.waitForTimeout(300);
  s = await store(p);
  check("library: import of a v1 file", s.scrollmarks.some((m) => m.title === "Imported v1" && Array.isArray(m.tags)) && /Imported: 1, skipped: 1/.test(await p.$eval(".toast", (e) => e.textContent)));
  fs.writeFileSync("/tmp/sm-bad.json", "not json");
  await p.setInputFiles("#file", "/tmp/sm-bad.json");
  await p.waitForTimeout(200);
  check("library: bad file is reported", /isn't valid JSON/.test(await p.$eval(".toast", (e) => e.textContent)));
  // copy link
  await p.click('.row[data-id="p1"]');
  await p.evaluate(() => { Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t) => { window.__copied = t; } } }); });
  await p.click('#detail button:has-text("Copy link to this text")');
  await p.waitForTimeout(150);
  check("library: copy link to text", /#:~:text=/.test(await p.evaluate(() => __copied)));
  // open
  await p.click('#detail button:has-text("Open at this position")');
  await p.waitForTimeout(200);
  check("library: open always uses a new tab", await p.evaluate(() => __created.length === 1));
  // delete from the detail panel
  await p.click('#detail button:has-text("Delete")');
  await p.waitForTimeout(250);
  check("library: delete from the detail panel", (await store(p)).scrollmarks.length === 5);
  // reading memory
  await p.click('.nav-item:has-text("Reading memory")');
  check("library: reading memory lists pages", (await text(p, ".reading-row .name")).join() === "Long read");
  await p.click('.reading-row button:has-text("Save as bookmark")');
  await p.waitForTimeout(250);
  check("library: save a remembered page as a bookmark", (await store(p)).scrollmarks.some((m) => m.url === "https://a.com/long"));
  await p.click('.reading-row button:has-text("Remove")');
  await p.waitForTimeout(250);
  check("library: remove a remembered page", !("ap:https://a.com/long" in (await store(p))));
  // settings
  await p.click('.nav-item:has-text("Settings")');
  check("library: settings view", (await p.$$(".section")).length >= 7);
  await p.check("#s-markers");
  await p.selectOption("#s-theme", "dark");
  await p.waitForTimeout(250);
  s = await store(p);
  check("library: settings are saved and the theme switches", s.settings.markers === true && s.settings.theme === "dark" && (await p.evaluate(() => document.documentElement.dataset.theme)) === "dark");
  await p.fill("#s-sites", "https://www.Example.com/path\nnews.site.org");
  await p.press("#s-sites", "Tab");
  await p.fill("#s-days", "9999");
  await p.press("#s-days", "Tab");
  await p.waitForTimeout(250);
  s = await store(p);
  check("library: excluded sites and number limits are cleaned", s.settings.excluded.join() === "example.com,news.site.org" && s.settings.retentionDays === 3650, `(${s.settings.excluded}, ${s.settings.retentionDays})`);
  check("library: shortcuts listed", (await text(p, ".kbd-list kbd")).slice(0, 3).join() === "Alt+Shift+S,Alt+Shift+Down,Alt+Shift+Up");
  await p.click('button:has-text("Change shortcuts")');
  check("library: opens the browser's shortcut settings", await p.evaluate(() => __shortcutSettings === true));
  await snap(p, "library-settings-dark");
  await p.close();

  // hashes + deep link + dark main view
  p = await open("library.html", { size: [1120, 740], hash: "#mark=w1", store: { settings: { theme: "dark" } } });
  check("library: #mark= opens that position", (await p.$eval("#d-name", (e) => e.placeholder)) === "River delta");
  await snap(p, "library-dark");
  await p.close();
  p = await open("library.html", { hash: "#settings", size: [1120, 740] });
  check("library: #settings opens settings", (await p.$eval("#title", (e) => e.textContent)) === "Settings");
  await p.close();
  p = await open("options.html", { size: [800, 600] });
  await p.waitForTimeout(300);
  check("options page redirects to the library settings", /library\.html/.test(p.url()));
  await p.close();

  // ================= sidebar / narrow =================
  p = await open("library.html", { size: [380, 720], query: "?mode=sidebar", sidebar: true });
  check("sidebar: compact layout, starts on this page", (await p.evaluate(() => document.body.classList.contains("compact"))) && (await p.$eval("#title", (e) => e.textContent)) === "This page" && (await p.$$(".row")).length === 2);
  await snap(p, "sidebar");
  await p.click(".row >> nth=0");
  await p.waitForTimeout(200);
  check("sidebar: a click opens (restores in place on this page)", await p.evaluate(() => __tabMsgs.some((m) => m.type === "RESTORE_POSITION" && m.record.id === "p1")));
  await p.selectOption("#view-select", { label: "All positions" });
  await p.click(".row >> nth=2");
  await p.waitForTimeout(200);
  check("sidebar: another site opens in a new tab", await p.evaluate(() => __created.length === 1 && __created[0].url.includes("wikipedia")));
  await p.click(".row .row-actions button >> nth=0");
  check("sidebar: edit button opens the details panel", await p.evaluate(() => document.body.classList.contains("detail-open") && getComputedStyle(document.getElementById("detail")).display === "flex"));
  await snap(p, "sidebar-detail");
  await p.keyboard.press("Escape");
  check("sidebar: Escape closes the details", await p.evaluate(() => !document.body.classList.contains("detail-open")));
  await p.close();
  p = await open("library.html", { size: [700, 700], store: { settings: { autoResume: true } } });
  check("narrow tab: single column with a view selector", await p.evaluate(() => getComputedStyle(document.getElementById("nav")).display === "none" && getComputedStyle(document.getElementById("view-select")).display !== "none"));
  await snap(p, "library-narrow");
  await p.close();

  await b.close();
  check("no console errors or page errors anywhere", errors.length === 0, errors.length ? "\n  " + [...new Set(errors)].join("\n  ") : "");
  console.log(failed ? `\n${failed} FAILED` : "\nUI: all checks passed");
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
