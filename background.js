const MENU_ID = "scrollmark-save-position";
const PENDING = "pending:";
const OWN_ORIGIN = browser.runtime.getURL("");

// Positions waiting to be restored in a tab we just opened (tab id -> record).
const opening = new Map();

// Only the extension's own pages (popup, options) may change stored data.
const isOwnPage = (sender) => typeof sender?.url === "string" && sender.url.startsWith(OWN_ORIGIN);

browser.runtime.onInstalled.addListener(async () => {
  await browser.contextMenus.removeAll();
  browser.contextMenus.create({
    id: MENU_ID,
    title: browser.i18n.getMessage("menuSave"),
    contexts: ["page", "selection", "link", "image", "video", "audio", "editable", "frame"]
  });
});

// ---- Storage: every change goes through this one queue, so nothing overwrites anything. ----

let queue = Promise.resolve();

function mutate(fn) {
  const run = queue.then(async () => {
    const { scrollmarks } = await browser.storage.local.get({ scrollmarks: [] });
    const outcome = fn(Array.isArray(scrollmarks) ? [...scrollmarks] : []);
    if (outcome.marks) {
      outcome.marks.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
      await browser.storage.local.set({ scrollmarks: outcome.marks });
    }
    return outcome.result;
  });
  queue = run.catch(() => {});
  return run;
}

const addMark = (record) => mutate((marks) => {
  const i = marks.findIndex((m) => SM.sameSpot(m, record));
  if (i >= 0) {
    const old = marks[i];
    marks[i] = { ...old, ...record, id: old.id, label: old.label, savedAt: Date.now() };
    return { marks, result: { ok: true, updated: true } };
  }
  marks.push({ ...record, id: crypto.randomUUID(), savedAt: Date.now() });
  return { marks, result: { ok: true, updated: false } };
});

const renameMark = (id, label) => mutate((marks) => {
  const mark = marks.find((m) => m.id === id);
  if (!mark) return { result: false };
  const clean = typeof label === "string" ? label.trim() : "";
  if (clean) mark.label = clean;
  else delete mark.label;
  return { marks, result: true };
});

const deleteMark = (id) => mutate((marks) => {
  const i = marks.findIndex((m) => m.id === id);
  if (i < 0) return { result: null };
  const [removed] = marks.splice(i, 1);
  return { marks, result: removed };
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

// ---- Saving ----

function flashBadge(tabId, text, color) {
  browser.action.setBadgeBackgroundColor({ color, tabId });
  browser.action.setBadgeText({ text, tabId });
  setTimeout(() => browser.action.setBadgeText({ text: "", tabId }), 2000);
}

// Pages that were already open before the add-on was installed or updated have no
// content script yet, so inject it on demand (allowed by activeTab).
async function ensureContentScript(tabId) {
  try {
    await browser.tabs.sendMessage(tabId, { type: "PING" });
  } catch (_) {
    await browser.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
  }
}

async function saveInTab(tabId, source) {
  await ensureContentScript(tabId);
  const built = await browser.tabs.sendMessage(tabId, { type: "BUILD_RECORD", source });
  const record = SM.sanitize(built?.record);
  if (!record) return { ok: false };
  return addMark(record);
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

browser.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === MENU_ID && tab?.id) saveAndNotify(tab.id, "context");
});

browser.commands.onCommand.addListener(async (command, tab) => {
  if (command !== "save-position") return;
  const target = tab || (await browser.tabs.query({ active: true, lastFocusedWindow: true }))[0];
  if (target?.id) saveAndNotify(target.id, "toolbar");
});

// ---- Opening a saved position ----

async function openMark(record) {
  const mark = SM.sanitize(record);
  if (!mark) return { ok: false };
  const tab = await browser.tabs.create({ url: mark.url, active: true });
  // Remembered in memory first so the new page can't ask before it is stored.
  opening.set(tab.id, mark);
  await browser.storage.session.set({ [PENDING + tab.id]: mark });
  return { ok: true };
}

async function takePending(tabId) {
  const key = PENDING + tabId;
  const fromMemory = opening.get(tabId);
  opening.delete(tabId);
  const stored = await browser.storage.session.get(key);
  await browser.storage.session.remove(key);
  return fromMemory || stored[key] || null;
}

browser.tabs.onRemoved.addListener((tabId) => {
  opening.delete(tabId);
  browser.storage.session.remove(PENDING + tabId);
});

// ---- Messages ----

browser.runtime.onMessage.addListener((message, sender) => {
  if (message?.type === "GET_PENDING_RESTORE") {
    return sender.tab ? takePending(sender.tab.id) : undefined;
  }
  if (!isOwnPage(sender)) return undefined;

  switch (message?.type) {
    case "SAVE_ACTIVE":
      return Number.isInteger(message.tabId) ? saveAndNotify(message.tabId, "toolbar") : Promise.resolve({ ok: false });
    case "OPEN_MARK":
      return openMark(message.record);
    case "RENAME_MARK":
      return renameMark(message.id, message.label);
    case "DELETE_MARK":
      return deleteMark(message.id);
    case "INSERT_MARKS":
      return Array.isArray(message.marks) ? insertMarks(message.marks) : Promise.resolve({ added: 0, skipped: 0 });
    default:
      return undefined;
  }
});
