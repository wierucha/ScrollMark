// Content script in headless Chrome with a mocked `browser` API.
const { chromium } = require("playwright");
const fs = require("fs");
const root = process.argv[2] || require("path").join(__dirname, "..") + "/";
const MARKS = fs.readFileSync(root + "marks.js", "utf8");
const CONTENT = fs.readFileSync(root + "content.js", "utf8");
const BASE = "https://test.local";

const paras = (n, start = 1) => Array.from({ length: n }, (_, i) => `<p>Paragraph ${start + i}: ${"lorem ipsum dolor sit amet ".repeat(8)}</p>`).join("\n");
const uniq = (n, start = 1) => Array.from({ length: n }, (_, i) => `<p>Paragraph ${start + i}: ${Array.from({ length: 40 }, (_, j) => `word${start + i}x${j}`).join(" ")}</p>`).join("\n");
const page = ({ header = "", headerH = 64, before = "", spacerGrowAt = 0, extra = "", n = 120, content = null } = {}) => `<!doctype html><html><head><meta charset="utf-8"><style>
  body{margin:0;font:16px/1.5 sans-serif;overflow-anchor:none} p{margin:0 0 24px;padding:0 20px;max-width:700px}
  header{position:sticky;top:0;height:${headerH}px;background:#222;color:#fff;z-index:9} h2{padding:0 20px}
  #spacer{height:0}</style></head><body>
  ${header ? "<header>Site header</header>" : ""}<div id="spacer"></div>${before}${content ?? paras(n)}${extra}
  ${spacerGrowAt ? `<script>setTimeout(()=>document.getElementById('spacer').style.height='800px',${spacerGrowAt})</script>` : ""}
</body></html>`;

const stub = (cfg) => `
  window.__SCROLLMARK_TEST__ = true; window.__sent = []; window.__L = []; window.__SL = [];
  window.__store = ${JSON.stringify(cfg.store || {})}; window.__pending = ${JSON.stringify(cfg.pending || null)};
  if (!crypto.randomUUID) crypto.randomUUID = () => String(Math.random());
  window.browser = { i18n: { getMessage: (k, s) => k + (s && s.length ? ":" + s.join("|") : "") },
    extension: { inIncognitoContext: ${!!cfg.incognito} },
    runtime: { onMessage: { addListener: f => window.__L.push(f), removeListener() {} },
      sendMessage: async (m) => { window.__sent.push(m); if (m.type === "GET_PENDING_RESTORE") { const p = window.__pending; window.__pending = null; return p; } return null; } },
    storage: { onChanged: { addListener: f => window.__SL.push(f), removeListener() {} },
      local: { get: async (k) => { if (typeof k === "string") return k in __store ? { [k]: __store[k] } : {};
        const out = {}; for (const [kk, d] of Object.entries(k)) out[kk] = kk in __store ? __store[kk] : d; return out; } } } };`;

let ctx;
async function open(html, { path = "/a", headers = {}, ...cfg } = {}) {
  const p = await ctx.newPage();
  await p.setViewportSize({ width: 900, height: 700 });
  await p.route(BASE + "/**", (route) => route.fulfill({ status: 200, contentType: "text/html", headers, body: html }));
  await p.goto(BASE + path);
  await p.evaluate(stub(cfg));
  await p.evaluate(MARKS);
  await p.evaluate(CONTENT);
  return p;
}
const msg = (p, m) => p.evaluate(async (m) => { for (const f of __L) { const r = f(m); if (r !== undefined) return await r; } }, m);
const save = async (p, source = "toolbar") => (await msg(p, { type: "BUILD_RECORD", source })).record;
const scrollTo = (p, y) => p.evaluate((y) => window.scrollTo(0, y), y);
const scrollY = (p) => p.evaluate(() => window.scrollY);
const sentOf = (p, type) => p.evaluate((type) => __sent.filter((m) => m.type === type), type);
const visibleAt100 = (p) => p.evaluate(() => {
  const el = document.elementsFromPoint(300, 100).find((e) => e.tagName === "P");
  return el ? el.textContent.slice(0, 14) : null;
});
function wav(seconds) {
  const rate = 8000, n = rate * seconds, buf = Buffer.alloc(44 + n, 0x80);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + n, 4); buf.write("WAVEfmt ", 8); buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate, 28);
  buf.writeUInt16LE(1, 32); buf.writeUInt16LE(8, 34); buf.write("data", 36); buf.writeUInt32LE(n, 40);
  return "data:audio/wav;base64," + buf.toString("base64");
}

(async () => {
  const b = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required"] });
  ctx = await b.newContext();
  let failed = 0;
  const check = (name, ok, extra = "") => { if (!ok) failed++; console.log(`${ok ? "PASS" : "FAIL"}  ${name} ${extra}`); };
  const near = (a, b, tol = 3) => Math.abs(a - b) <= tol;

  // ---- regressions from 1.5.0 ----
  let p = await open(page({ header: true }));
  await scrollTo(p, 3000);
  let want = await visibleAt100(p);
  let rec = await save(p);
  await p.close();
  p = await open(page({ header: true }), { pending: rec });
  await p.waitForTimeout(1200);
  check("sticky header: restored to the saved paragraph", (await visibleAt100(p)) === want, `(saved "${want}")`);
  await p.close();

  p = await open(page({ header: true, headerH: 130 }));
  await scrollTo(p, 3000);
  rec = await save(p);
  await p.close();
  p = await open(page({ header: true, headerH: 130 }), { pending: rec });
  await p.waitForTimeout(1200);
  let y = await scrollY(p);
  check("tall pinned header: restored to the saved position", near(y, 3000), `(landed ${y}, quote=${Boolean(rec.quote)})`);
  await p.close();

  p = await open(page({ spacerGrowAt: 1200 }));
  await scrollTo(p, 4000);
  want = await visibleAt100(p);
  rec = await save(p);
  await p.close();
  p = await open(page({ spacerGrowAt: 1200 }), { pending: rec });
  await p.waitForTimeout(3000);
  check("layout shift: stays on the saved paragraph", (await visibleAt100(p)) === want, `(saved "${want}", landed "${await visibleAt100(p)}")`);
  await p.close();

  p = await open(page());
  await scrollTo(p, 3500);
  want = await visibleAt100(p);
  rec = await save(p);
  await p.close();
  p = await open(page({ before: paras(12, 900) }), { pending: rec });
  await p.waitForTimeout(2000);
  check("page changed: finds the text", (await visibleAt100(p)) === want, `(saved "${want}", landed "${await visibleAt100(p)}")`);
  await p.close();

  p = await open(page({ spacerGrowAt: 1200 }));
  await scrollTo(p, 4000);
  rec = await save(p);
  await p.close();
  p = await open(page({ spacerGrowAt: 1200 }), { pending: rec });
  await p.waitForTimeout(300);
  await p.evaluate(() => { window.dispatchEvent(new WheelEvent("wheel")); window.scrollTo(0, 123); });
  await p.waitForTimeout(2500);
  y = await scrollY(p);
  check("user scroll takes over", y === 123, `(scrollY=${y})`);
  await p.close();

  p = await open(page({ header: true }));
  await scrollTo(p, 3000);
  await p.mouse.click(300, 30, { button: "right" });
  rec = await save(p, "context");
  await p.close();
  p = await open(page({ header: true }), { pending: rec });
  await p.waitForTimeout(1200);
  y = await scrollY(p);
  check("right-click on the pinned header", !/header/.test(rec.selector) && near(y, 3000), `(anchor=${rec.selector}, scrollY=${y})`);
  await p.close();

  // ---- anchoring v2 ----
  p = await open(page());
  await scrollTo(p, 2400);
  rec = await save(p);
  check("record has fraction, document height, quote and text before it", rec.docH > 5000 && rec.frac > 0 && rec.frac < 1 && rec.quote?.length >= 12 && "before" in rec, `(frac=${rec.frac?.toFixed(3)}, docH=${rec.docH}, quote="${rec.quote?.slice(0, 30)}")`);
  await p.close();

  // quote alone (no selector, no text) still finds the line, to the pixel, after the page above changed
  p = await open(page({ content: uniq(120) }));
  await scrollTo(p, 2400);
  rec = await save(p);
  const savedPara = await p.evaluate(() => document.elementsFromPoint(300, 100).find((e) => e.tagName === "P")?.textContent.slice(0, 14));
  await p.close();
  p = await open(page({ before: uniq(15, 700), content: uniq(120) }), { pending: { ...rec, selector: undefined, text: undefined } });
  await p.waitForTimeout(1000);
  const lineTop = await p.evaluate((r) => __scrollmarkApi.locate(r).range.getClientRects()[0].top, rec);
  const landedPara = await p.evaluate((vy) => document.elementsFromPoint(300, vy + 4).find((e) => e.tagName === "P")?.textContent.slice(0, 14), rec.viewportY);
  check("text quote restores the exact line even when the page above changed", near(lineTop, rec.viewportY, 2) && landedPara === savedPara, `(line at ${Math.round(lineTop)}, saved ${Math.round(rec.viewportY)}; "${savedPara}" -> "${landedPara}")`);
  await p.close();

  // identical paragraphs: the copy near the saved place wins
  const dup = Array.from({ length: 8 }, () => `<p>The same sentence is repeated in every section of this long page.</p><div style="height:900px"></div>`).join("");
  const dupHtml = `<!doctype html><body style="margin:0;font:16px sans-serif">${dup}</body>`;
  p = await open(dupHtml);
  const target = await p.evaluate(() => document.querySelectorAll("p")[5].offsetTop);
  await scrollTo(p, target - 200);
  rec = await save(p);
  await p.close();
  p = await open(dupHtml, { pending: { ...rec, selector: undefined } });
  await p.waitForTimeout(1000);
  y = await scrollY(p);
  check("repeated text: lands on the right copy", near(y, target - 200), `(saved ${target - 200}, landed ${y})`);
  await p.close();

  // selection: default name and anchor
  p = await open(page());
  await p.evaluate(() => {
    const para = document.querySelectorAll("p")[39];
    window.scrollTo(0, para.offsetTop - 200);
    const r = document.createRange(); r.setStart(para.firstChild, 14); r.setEnd(para.firstChild, 50);
    const s = getSelection(); s.removeAllRanges(); s.addRange(r);
  });
  rec = await save(p);
  check("selected text becomes the name and the anchor", rec.label === "lorem ipsum dolor sit amet lorem ips" && rec.quote.startsWith("lorem ipsum dolor sit amet lorem ips") && near(rec.viewportY, 200, 25), `(label="${rec.label}", viewportY=${Math.round(rec.viewportY)})`);
  await p.close();
  p = await open(page({ extra: "" }), { pending: rec });
  await p.waitForTimeout(900);
  const selTop = await p.evaluate((r) => __scrollmarkApi.locate(r).range.getClientRects()[0].top, rec);
  check("selection restores to the same screen position", near(selTop, rec.viewportY, 2), `(${Math.round(selTop)} vs ${Math.round(rec.viewportY)})`);
  await p.close();

  // heading as default name
  p = await open(page({ before: "<h2>Chapter 3: Deltas</h2>" }));
  await scrollTo(p, 600);
  rec = await save(p);
  check("nearest heading becomes the default name", rec.label === "Chapter 3: Deltas", `(label=${rec.label})`);
  await p.close();

  // shadow DOM
  const shadowHtml = `<!doctype html><body style="margin:0;font:16px/1.5 sans-serif"><div id="app"></div><script>
    const r = document.getElementById('app').attachShadow({mode:'open'});
    r.innerHTML = '<style>p{margin:0 0 24px;padding:0 20px}</style><section><div class="x">' + Array.from({length:100},(_,i)=>'<p>Shadow paragraph '+i+': '+'lorem '.repeat(30)+'</p>').join('') + '</div></section>';
  </script></body>`;
  p = await open(shadowHtml);
  await scrollTo(p, 2600);
  rec = await save(p);
  const roundTrip = await p.evaluate((r) => { const el = __scrollmarkApi.resolveSelector(r.selector); return el ? { shadow: el.getRootNode() instanceof ShadowRoot, text: el.textContent.slice(0, 16) } : null; }, rec);
  check("shadow DOM: selector goes through the shadow root and resolves", rec.selector.includes(" >>> ") && roundTrip?.shadow, `(${rec.selector})`);
  await p.close();
  p = await open(shadowHtml, { pending: { ...rec, quote: undefined } });
  await p.waitForTimeout(1000);
  y = await scrollY(p);
  check("shadow DOM: restores the position", near(y, 2600, 4), `(landed ${y})`);
  await p.close();

  // fraction fallback when nothing can be found and the page changed height / did not
  const lost = (o) => ({ url: BASE + "/a", title: "x", scrollY: 1000, frac: 0.5, docH: 9000, selector: "#gone", text: "zzz not on the page zzz", quote: "zzz not on the page zzz at all", offsetInElement: 0, viewportY: 100, ...o });
  const [pa, pb] = await Promise.all([
    open(page({ n: 60 }), { pending: lost({}) }),
    open(page({ n: 60 }), { pending: lost({ docH: 0 }) })
  ]);
  await pa.waitForTimeout(9800);
  const dh = await pa.evaluate(() => Math.max(document.documentElement.scrollHeight, document.body.scrollHeight) - innerHeight);
  const ya = await scrollY(pa), yb = await scrollY(pb);
  check("page height changed a lot: falls back to the relative position", near(ya, Math.round(0.5 * dh), 3), `(landed ${ya}, expected ${Math.round(0.5 * dh)})`);
  check("old record without height: falls back to the pixel position", near(yb, 1000, 3), `(landed ${yb})`);
  await pa.close(); await pb.close();

  // ---- page state, badge, single-page apps ----
  const mark = (r, o) => ({ id: "m" + Math.random(), savedAt: 1, tags: [], ...r, ...o });
  p = await open(page(), { store: { scrollmarks: [mark({ url: BASE + "/a", title: "A", scrollY: 100, frac: 0.1 }), mark({ url: BASE + "/b/", title: "B", scrollY: 100 }), mark({ url: BASE + "/b?utm_source=x", title: "B2", scrollY: 900 })] } });
  await p.waitForTimeout(300);
  let counts = (await sentOf(p, "PAGE_COUNT")).map((m) => m.count);
  check("badge count is sent for the current page", counts.at(-1) === 1, `(${counts})`);
  await p.evaluate(() => history.pushState({}, "", "/b"));
  await p.waitForTimeout(900);
  counts = (await sentOf(p, "PAGE_COUNT")).map((m) => m.count);
  const key = await p.evaluate(() => __scrollmarkApi.state.trackedKey);
  check("single-page app navigation is noticed (new count, new key)", counts.at(-1) === 2 && key === BASE + "/b", `(counts ${counts}, key ${key})`);
  await p.evaluate(() => history.pushState({}, "", "/b#/inner"));
  await p.waitForTimeout(900);
  counts = (await sentOf(p, "PAGE_COUNT")).map((m) => m.count);
  check("hash routes count as different pages", counts.at(-1) === 0, `(${counts})`);
  await p.close();

  // ---- markers: rail and jumping ----
  p = await open(page());
  const recs = [];
  for (const yy of [1000, 2500, 4000]) { await scrollTo(p, yy); recs.push(await save(p)); }
  await p.evaluate((recs) => {
    const marks = recs.map((r, i) => ({ ...r, id: "j" + i, savedAt: i, tags: [], title: "T" + i }));
    __scrollmarkApi.state = { allMarks: marks, settings: { markers: true } };
    __scrollmarkApi.refreshPage();
    __scrollmarkApi.renderRail();
  }, recs);
  const pills = await p.evaluate(() => [...__scrollmarkApi.layers.rail.children].map((n) => n.textContent));
  check("marker rail shows numbered pills", pills.join() === "1,2,3", `(${pills})`);
  const jump = async (dir) => { await p.evaluate((d) => __scrollmarkApi.jumpMarker(d), dir); await p.waitForTimeout(1300); return scrollY(p); };
  await scrollTo(p, 0);
  const order = [await jump(1), await jump(1), await jump(1), await jump(1), await jump(-1)];
  check("next/previous marker jumps (with wrap-around)", [1000, 2500, 4000, 1000, 4000].every((v, i) => near(order[i], v, 6)), `(${order})`);
  await p.close();

  // ---- reading memory ----
  const longKey = BASE + "/long";
  p = await open(page(), { path: "/long" });
  await scrollTo(p, 3000);
  const entry = { ...(await save(p, "auto")), at: Date.now() };
  await p.close();
  const settingsOn = (o) => ({ autoResume: true, autoMode: "prompt", autoMinPercent: 10, ...o });
  const withEntry = (settings) => ({ path: "/long", store: { settings, ["ap:" + longKey]: entry } });

  p = await open(page(), withEntry(settingsOn({})));
  await p.waitForTimeout(700);
  check("resume banner is offered", (await p.evaluate(() => __scrollmarkApi.layers.top.children.length)) === 1 && (await scrollY(p)) === 0);
  await p.evaluate(() => __scrollmarkApi.layers.top.querySelector("button").click());
  await p.waitForTimeout(900);
  y = await scrollY(p);
  check("clicking Resume goes to the remembered spot", near(y, 3000), `(landed ${y})`);
  await p.close();

  p = await open(page(), withEntry(settingsOn({ autoMode: "silent" })));
  await p.waitForTimeout(1000);
  y = await scrollY(p);
  check("silent mode jumps right away and shows a toast", near(y, 3000) && (await p.evaluate(() => __scrollmarkApi.layers.bottom.children.length)) === 1, `(landed ${y})`);
  await p.close();

  const quiet = [
    ["off by default", withEntry({ autoResume: false })],
    ["below the minimum progress", withEntry(settingsOn({ autoMinPercent: 90 }))],
    ["excluded site", withEntry(settingsOn({ excluded: ["test.local"] }))],
    ["private window", { ...withEntry(settingsOn({})), incognito: true }]
  ];
  for (const [name, cfg] of quiet) {
    p = await open(page(), cfg);
    await p.waitForTimeout(700);
    const shown = await p.evaluate(() => (__scrollmarkApi.layers ? __scrollmarkApi.layers.top.children.length : 0));
    check(`no resume when ${name}`, shown === 0 && (await scrollY(p)) === 0);
    await p.close();
  }
  p = await open(page(), { ...withEntry(settingsOn({})), path: "/long#section" });
  await p.waitForTimeout(700);
  check("no resume when the address has a #fragment", (await p.evaluate(() => (__scrollmarkApi.layers ? __scrollmarkApi.layers.top.children.length : 0))) === 0);
  await p.close();

  p = await open(page(), { path: "/long", store: { settings: settingsOn({}) } });
  await scrollTo(p, 2000);
  await p.waitForTimeout(1700);
  let autos = await sentOf(p, "AUTO_SAVE");
  check("scrolling is remembered (debounced)", autos.length === 1 && near(autos[0].record.scrollY, 2000, 1) && autos[0].record.quote, `(${autos.length} saves)`);
  await scrollTo(p, 0);
  await p.waitForTimeout(1700);
  check("scrolling back to the top forgets it", (await sentOf(p, "AUTO_CLEAR")).length === 1);
  await p.close();
  p = await open(page(), { path: "/long", store: { settings: settingsOn({}) }, incognito: true });
  await scrollTo(p, 2000);
  await p.waitForTimeout(1700);
  check("nothing remembered in private windows", (await sentOf(p, "AUTO_SAVE")).length === 0);
  await p.close();

  // ---- video / audio position ----
  const audioHtml = page({ extra: `<audio id="a" src="${wav(30)}" preload="auto"></audio>` });
  p = await open(audioHtml);
  await p.evaluate(() => new Promise((res) => { const a = document.getElementById("a"); const go = () => { a.currentTime = 15; res(); }; a.readyState >= 1 ? go() : a.addEventListener("loadedmetadata", go, { once: true }); }));
  await p.waitForTimeout(300);
  rec = await save(p);
  check("media time is saved", rec.mediaTime === 15, `(mediaTime=${rec.mediaTime})`);
  await p.close();
  p = await open(audioHtml, { pending: { ...rec, mediaTime: 12 } });
  await p.waitForTimeout(1500);
  const t = await p.evaluate(() => document.getElementById("a").currentTime);
  check("media is moved to the saved time on restore", near(t, 12, 0.5), `(currentTime=${t})`);
  await p.close();

  // ---- in-page UI under a strict page CSP, highlight, toast ----
  const csp = { "content-security-policy": "default-src 'none'; style-src 'none'; script-src 'none'; img-src 'none'" };
  p = await open(page(), { headers: csp });
  await scrollTo(p, 1500);
  rec = await save(p);
  await msg(p, { type: "SHOW_SAVED", mark: { ...rec, id: "x", tags: [] }, updated: false, previous: null });
  const toast = await p.evaluate(() => { const n = __scrollmarkApi.layers.bottom.firstChild; const r = n.getBoundingClientRect(); return { pos: getComputedStyle(n).position, w: r.width, h: r.height, text: n.textContent }; });
  check("save toast renders under a strict CSP", toast.pos === "absolute" && toast.w > 150 && toast.h > 20 && /toastSaved/.test(toast.text), `(${JSON.stringify(toast)})`);
  await scrollTo(p, 0);
  await msg(p, { type: "RESTORE_POSITION", record: rec });
  await p.waitForTimeout(400);
  const box = await p.evaluate(() => { const n = __scrollmarkApi.layers.hl.firstChild; if (!n) return null; const r = n.getBoundingClientRect(); return { top: r.top, w: r.width, h: r.height }; });
  check("restore highlight is drawn over the text (CSP-safe)", box && box.w > 50 && box.h > 10 && near(box.top, rec.viewportY, 8), `(${JSON.stringify(box)} vs ${Math.round(rec.viewportY)})`);
  await p.waitForTimeout(2300);
  check("highlight removes itself", (await p.evaluate(() => __scrollmarkApi.layers.hl.children.length)) === 0);
  await p.close();


  // ---- screenshot of the in-page UI (only when a folder is given) ----
  if (process.argv[3]) {
    const article = `<h2 style="font:700 26px sans-serif;padding:0 20px">Scroll anchoring in practice</h2>` + Array.from({ length: 30 }, (_, i) => `<p>Paragraph ${i + 1}: the browser picks a visible node as the anchor and adjusts the scroll so it stays put when content above changes, ${"which keeps the reader where they were ".repeat(3)}</p>`).join("");
    p = await open(page({ content: article }), { store: { settings: { markers: true, highlightMs: 9000 } } });
    await scrollTo(p, 700);
    const recs2 = [];
    for (const yy of [300, 700, 1500]) { await scrollTo(p, yy); recs2.push(await save(p)); }
    await p.evaluate((recs) => {
      __scrollmarkApi.state = { allMarks: recs.map((r, i) => ({ ...r, id: "v" + i, savedAt: i, tags: [], label: ["Intro", "Where the algorithm picks an anchor", "Opting out"][i] })), settings: { markers: true, highlightMs: 9000 } };
      __scrollmarkApi.refreshPage(); __scrollmarkApi.renderRail();
    }, recs2);
    await scrollTo(p, 650);
    await msg(p, { type: "RESTORE_POSITION", record: recs2[1] });
    await p.waitForTimeout(500);
    await p.evaluate((r) => __scrollmarkApi.showResumeBanner({ ...r, at: Date.now() }), recs2[1]);
    await msg(p, { type: "SHOW_SAVED", mark: { ...recs2[1], id: "x", tags: [] }, updated: false, previous: null });
    await p.evaluate(() => { const pill = __scrollmarkApi.layers.rail.children[1]; pill.dispatchEvent(new MouseEvent("mouseenter")); });
    await p.screenshot({ path: process.argv[3] + "/inpage.png" });
    await p.close();
  }

  // ---- injected twice (old tabs after an update) ----
  p = await open(page());
  const before = await p.evaluate(() => __L.length);
  await p.evaluate(MARKS); await p.evaluate(CONTENT);
  check("injecting twice is harmless", (await p.evaluate(() => __L.length)) === before);
  await p.close();

  await b.close();
  console.log(failed ? `\n${failed} FAILED` : "\ncontent script: all checks passed");
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
