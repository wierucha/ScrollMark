const MENU_ID = "scrollmark-save-position";
const PENDING = "pending:";
const PENDING_TTL = 60000;
const OWN_ORIGIN = browser.runtime.getURL("");

// Positions waiting to be restored in a tab we just opened (tab id -> { mark, expires }).
const opening = new Map();
// Positions saved on the page shown in each tab, for the toolbar badge.
const pageCounts = new Map();
const flashing = new Set();

// Only the extension's own pages (popup, library, sidebar) may change stored data.
const isOwnPage = (sender) => typeof sender?.url === "string" && sender.url.startsWith(OWN_ORIGIN);
const isContentScript = (sender) => Boolean(sender?.tab) && sender.id === browser.runtime.id && !isOwnPage(sender);

// ---- Storage: every change goes through this one queue, so nothing overwrites anything. ----

let queue = Promise.resolve();

function serial(fn) {
  const run = queue.then(fn);
  queue = run.catch(() => {});
  return run;
}

const getSettings = async () => SM.cleanSettings((await browser.storage.local.get({ settings: null })).settings);

function mutate(fn) {
  return serial(async () => {
    const { scrollmarks } = await browser.storage.local.get({ scrollmarks: [] });
    const outcome = fn(Array.isArray(scrollmarks) ? [...scrollmarks] : []);
    if (outcome.marks) {
      outcome.marks.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
      await browser.storage.local.set({ scrollmarks: outcome.marks });
    }
    return outcome.result;
  });
}

const addMark = (record) => mutate((marks) => {
  const now = Date.now();
  const i = marks.findIndex((m) => SM.sameSpot(m, record));
  if (i >= 0) {
    const old = marks[i];
    const next = SM.sanitize({
      ...old, ...record,
      id: old.id,
      label: old.label ?? record.label,
      note: old.note,
      tags: old.tags,
      savedAt: now,
      updatedAt: now
    });
    marks[i] = next;
    return { marks, result: { ok: true, updated: true, mark: next, previous: old } };
  }
  const mark = SM.sanitize({ ...record, id: crypto.randomUUID(), savedAt: now, updatedAt: now });
  marks.push(mark);
  return { marks, result: { ok: true, updated: false, mark, previous: null } };
});

const updateMark = (id, patch) => mutate((marks) => {
  const mark = marks.find((m) => m.id === id);
  if (!mark || !patch || typeof patch !== "object") return { result: false };
  if ("label" in patch) {
    const clean = typeof patch.label === "string" ? patch.label.trim() : "";
    if (clean) mark.label = clean.slice(0, 200);
    else delete mark.label;
  }
  if ("note" in patch) {
    const clean = typeof patch.note === "string" ? patch.note.trim() : "";
    if (clean) mark.note = clean.slice(0, 5000);
    else delete mark.note;
  }
  if ("tags" in patch) mark.tags = SM.cleanTags(patch.tags);
  mark.updatedAt = Date.now();
  return { marks, result: true };
});

const deleteMarks = (ids) => mutate((marks) => {
  const wanted = new Set(Array.isArray(ids) ? ids : []);
  const removed = marks.filter((m) => wanted.has(m.id));
  if (!removed.length) return { result: [] };
  return { marks: marks.filter((m) => !wanted.has(m.id)), result: removed };
});

const tagMany = (ids, add, remove) => mutate((marks) => {
  const wanted = new Set(Array.isArray(ids) ? ids : []);
  const adds = SM.cleanTags(add);
  const drops = new Set(SM.cleanTags(remove));
  let changed = 0;
  for (const m of marks) {
    if (!wanted.has(m.id)) continue;
    const next = SM.cleanTags([...(m.tags || []).filter((t) => !drops.has(t)), ...adds]);
    if (next.join() !== (m.tags || []).join()) {
      m.tags = next;
      m.updatedAt = Date.now();
      changed++;
    }
  }
  return changed ? { marks, result: changed } : { result: 0 };
});

const insertMarks = (records) => mutate((marks) => {
  const seen = new Set(marks.map((m) => m.id));
  let added = 0;
  let skipped = 0;
  for (const raw of records) {
    const mark = SM.sanitize(raw);
    if (!mark || seen.has(mark.id)) {
      skipped++;
      continue;
    }
    seen.add(mark.id);
    marks.push(mark);
    added++;
  }
  return { marks, result: { added, skipped } };
});

// Undo for a save: put the earlier version back, or remove the new position.
const undoSave = (id, previous) => mutate((marks) => {
  const i = marks.findIndex((m) => m.id === id);
  if (i < 0) return { result: false };
  const old = previous ? SM.sanitize({ ...previous, id }) : null;
  if (old) marks[i] = old;
  else marks.splice(i, 1);
  return { marks, result: true };
});

const setSettings = (patch) => serial(async () => {
  const current = await getSettings();
  const next = SM.cleanSettings({ ...current, ...(patch && typeof patch === "object" ? patch : {}) });
  await browser.storage.local.set({ settings: next });
  if (next.retentionDays !== current.retentionDays || next.maxPages !== current.maxPages) {
    const drop = pruneAuto(await listAuto(), next);
    if (drop.length) await browser.storage.local.remove(drop);
  }
  return next;
});

// ---- Reading memory (automatic positions) ----
// One storage key per page ("ap:" + page key), so a scroll save only notifies other tabs
// about that one small entry instead of the whole list.

const AUTO = "ap:";
let lastPrune = 0;

async function listAuto() {
  const all = await browser.storage.local.get(null);
  return Object.entries(all).filter(([k, v]) => k.startsWith(AUTO) && v && typeof v === "object");
}

function pruneAuto(entries, settings, now = Date.now()) {
  const maxAge = settings.retentionDays * 86400000;
  const drop = [];
  let keep = [];
  for (const [key, value] of entries) {
    if (now - (value.at || 0) > maxAge) drop.push(key);
    else keep.push([key, value]);
  }
  if (keep.length > settings.maxPages) {
    keep.sort((a, b) => (b[1].at || 0) - (a[1].at || 0));
    drop.push(...keep.slice(settings.maxPages).map(([key]) => key));
  }
  return drop;
}

const prune = () => serial(async () => {
  lastPrune = Date.now();
  const drop = pruneAuto(await listAuto(), await getSettings());
  if (drop.length) await browser.storage.local.remove(drop);
  return drop.length;
});

function cleanAuto(raw) {
  const mark = SM.sanitize(raw);
  if (!mark) return null;
  const entry = { ...mark, at: Date.now() };
  for (const field of ["id", "label", "note", "tags", "savedAt", "updatedAt"]) delete entry[field];
  return entry;
}

async function autoSave(record, tab) {
  const settings = await getSettings();
  if (!settings.autoResume || tab?.incognito) return { ok: false };
  const entry = cleanAuto(record);
  if (!entry || /^file:/.test(entry.url) || SM.isExcluded(entry.url, settings.excluded)) return { ok: false };
  await browser.storage.local.set({ [AUTO + SM.pageKey(entry.url)]: entry });
  if (Date.now() - lastPrune > 600000) prune();
  return { ok: true };
}

const autoClear = (url) => browser.storage.local.remove(AUTO + SM.pageKey(url)).then(() => ({ ok: true }));

const autoClearAll = () => serial(async () => {
  await browser.storage.local.remove((await listAuto()).map(([key]) => key));
  return { ok: true };
});

async function autoPromote(key) {
  const entry = (await browser.storage.local.get(AUTO + key))[AUTO + key];
  if (!entry) return { ok: false };
  const record = { ...entry };
  delete record.at;
  return addMark(record);
}

// ---- Migration ----

async function migrate() {
  return serial(async () => {
    const stored = await browser.storage.local.get({ schemaVersion: 0, scrollmarks: [] });
    if (stored.schemaVersion >= SM.SCHEMA) return;
    const marks = (Array.isArray(stored.scrollmarks) ? stored.scrollmarks : [])
      .map((m) => SM.sanitize(m)).filter(Boolean);
    await browser.storage.local.set({ scrollmarks: marks, schemaVersion: SM.SCHEMA });
  });
}

browser.runtime.onInstalled.addListener(async () => {
  await browser.contextMenus.removeAll();
  browser.contextMenus.create({
    id: MENU_ID,
    title: browser.i18n.getMessage("menuSave"),
    contexts: ["page", "selection", "link", "image", "video", "audio", "editable", "frame"]
  });
  await migrate();
  prune();
});

browser.runtime.onStartup.addListener(() => {
  migrate();
  prune();
});

// ---- Badge ----

function paintBadge(tabId) {
  const n = pageCounts.get(tabId) || 0;
  browser.action.setBadgeBackgroundColor({ color: "#2563C9", tabId }).catch(() => {});
  browser.action.setBadgeText({ text: n ? String(n) : "", tabId }).catch(() => {});
}

function flashBadge(tabId, text, color) {
  flashing.add(tabId);
  browser.action.setBadgeBackgroundColor({ color, tabId }).catch(() => {});
  browser.action.setBadgeText({ text, tabId }).catch(() => {});
  setTimeout(() => {
    flashing.delete(tabId);
    paintBadge(tabId);
  }, 1600);
}

function setPageCount(tabId, count) {
  if (count > 0) pageCounts.set(tabId, count);
  else pageCounts.delete(tabId);
  if (!flashing.has(tabId)) paintBadge(tabId);
}

// ---- Saving ----

// Pages that were already open before the add-on was installed or updated have no
// content script yet, so inject it on demand (allowed by activeTab).
async function ensureContentScript(tabId) {
  try {
    await browser.tabs.sendMessage(tabId, { type: "PING" });
  } catch (_) {
    await browser.scripting.executeScript({ target: { tabId }, files: ["marks.js", "content.js"] });
  }
}

async function saveInTab(tabId, source) {
  await ensureContentScript(tabId);
  const built = await browser.tabs.sendMessage(tabId, { type: "BUILD_RECORD", source });
  const record = SM.sanitize(built?.record);
  if (!record) return { ok: false };
  const result = await addMark(record);
  browser.tabs.sendMessage(tabId, { type: "SHOW_SAVED", mark: result.mark, previous: result.previous, updated: result.updated }).catch(() => {});
  return result;
}

async function saveAndNotify(tabId, source) {
  try {
    const result = await saveInTab(tabId, source);
    flashBadge(tabId, result.ok ? "✓" : "!", result.ok ? "#287a42" : "#b3261e");
    return result;
  } catch (e) {
    console.warn("ScrollMark could not save this page:", e);
    flashBadge(tabId, "!", "#b3261e");
    return { ok: false };
  }
}

async function jumpMarker(tabId, dir) {
  try {
    await ensureContentScript(tabId);
    await browser.tabs.sendMessage(tabId, { type: "JUMP_MARKER", dir });
  } catch (_) {
    flashBadge(tabId, "!", "#b3261e");
  }
}

browser.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === MENU_ID && tab?.id) saveAndNotify(tab.id, "context");
});

browser.commands.onCommand.addListener(async (command, tab) => {
  if (!["save-position", "marker-next", "marker-prev"].includes(command)) return;
  const target = tab || (await browser.tabs.query({ active: true, lastFocusedWindow: true }))[0];
  if (!target?.id) return;
  if (command === "save-position") saveAndNotify(target.id, "toolbar");
  else jumpMarker(target.id, command === "marker-next" ? 1 : -1);
});

// ---- Opening a saved position ----

function setPending(tabId, mark) {
  const entry = { mark, expires: Date.now() + PENDING_TTL };
  // Remembered in memory first so the new page can't ask before it is stored.
  opening.set(tabId, entry);
  return browser.storage.session.set({ [PENDING + tabId]: entry });
}

async function openMark(record, { source, tabId, settings } = {}) {
  const mark = SM.sanitize(record);
  if (!mark) return { ok: false };
  const prefs = settings || (await getSettings());
  const inCurrent = prefs.openIn === "current" && source !== "library" && Number.isInteger(tabId);

  if (inCurrent) {
    // Already on that page: just scroll, no reload.
    try {
      const reply = await browser.tabs.sendMessage(tabId, { type: "GET_PAGE_KEY" });
      if (reply?.key && reply.key === SM.pageKey(mark.url)) {
        await browser.tabs.sendMessage(tabId, { type: "RESTORE_POSITION", record: mark });
        return { ok: true, reused: true };
      }
    } catch (_) {}
    await setPending(tabId, mark);
    await browser.tabs.update(tabId, { url: mark.url });
    return { ok: true };
  }

  const tab = await browser.tabs.create({ url: mark.url, active: true });
  await setPending(tab.id, mark);
  return { ok: true };
}

async function takePending(tabId) {
  const key = PENDING + tabId;
  const fromMemory = opening.get(tabId);
  opening.delete(tabId);
  const stored = await browser.storage.session.get(key);
  await browser.storage.session.remove(key);
  const entry = fromMemory || stored[key];
  if (!entry || entry.expires < Date.now()) return null;
  return entry.mark;
}

browser.tabs.onRemoved.addListener((tabId) => {
  opening.delete(tabId);
  pageCounts.delete(tabId);
  flashing.delete(tabId);
  browser.storage.session.remove(PENDING + tabId);
});

// ---- Messages ----

browser.runtime.onMessage.addListener((message, sender) => {
  const type = message?.type;

  // From content scripts.
  if (isContentScript(sender)) {
    switch (type) {
      case "GET_PENDING_RESTORE":
        return takePending(sender.tab.id);
      case "AUTO_SAVE":
        return autoSave(message.record, sender.tab);
      case "AUTO_CLEAR":
        return typeof message.url === "string" ? autoClear(message.url) : Promise.resolve({ ok: false });
      case "PAGE_COUNT":
        if (Number.isInteger(message.count)) setPageCount(sender.tab.id, message.count);
        return Promise.resolve({ ok: true });
      case "UNDO_SAVE":
        return undoSave(message.id, message.previous);
      case "EXCLUDE_SITE": {
        // The site comes from the page the message was sent from, not from the message.
        const host = SM.hostOf(sender.url);
        return host ? getSettings().then((s) => setSettings({ excluded: [...s.excluded, host] })) : Promise.resolve(null);
      }
      default:
        return undefined;
    }
  }

  // From the popup, library and sidebar only.
  if (!isOwnPage(sender)) return undefined;

  switch (type) {
    case "SAVE_ACTIVE":
      return Number.isInteger(message.tabId) ? saveAndNotify(message.tabId, "toolbar") : Promise.resolve({ ok: false });
    case "OPEN_MARK":
      return openMark(message.record, { source: message.source, tabId: message.tabId });
    case "UPDATE_MARK":
      return updateMark(message.id, message.patch);
    case "UNDO_SAVE":
      return undoSave(message.id, message.previous);
    case "DELETE_MARKS":
      return deleteMarks(message.ids);
    case "TAG_MANY":
      return tagMany(message.ids, message.add, message.remove);
    case "INSERT_MARKS":
      return Array.isArray(message.marks) ? insertMarks(message.marks) : Promise.resolve({ added: 0, skipped: 0 });
    case "SETTINGS_SET":
      return setSettings(message.patch);
    case "AUTO_DELETE":
      return typeof message.key === "string" ? autoClear(message.key) : Promise.resolve({ ok: false });
    case "AUTO_CLEAR_ALL":
      return autoClearAll();
    case "AUTO_PROMOTE":
      return autoPromote(message.key);
    default:
      return undefined;
  }
});
