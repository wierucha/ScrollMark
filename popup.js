const $ = (id) => document.getElementById(id);
const t = (key, subs) => browser.i18n.getMessage(key, subs);

let marks = [];
let query = "";
let currentKey = null;   // the page open in the active tab, without its #fragment
let currentTabId = null;
let renaming = false;
let lastDeleted = null;
let undoTimer = null;

async function init() {
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    currentTabId = tab?.id ?? null;
    currentKey = tab?.url ? SM.pageKey(tab.url) : null;
  } catch (_) {}
  ({ scrollmarks: marks } = await browser.storage.local.get({ scrollmarks: [] }));
  render();
}

function setStatus(text, isError = false) {
  $("status").textContent = text;
  $("status").classList.toggle("error", isError);
}

function visibleMarks() {
  const q = query.trim().toLowerCase();
  if (!q) return marks;
  return marks.filter((m) => [m.label, m.title, m.url].some((v) => v && v.toLowerCase().includes(q)));
}

function addGroup(text) {
  const li = document.createElement("li");
  li.className = "group";
  li.textContent = text;
  $("items").append(li);
}

function addItem(mark) {
  const li = document.createElement("li");
  li.className = "item";

  const title = document.createElement("span");
  title.className = "item-title";
  title.textContent = mark.label || mark.title || new URL(mark.url).hostname;

  const url = document.createElement("div");
  url.className = "item-url";
  url.textContent = mark.url;

  const actions = document.createElement("div");
  actions.className = "item-actions";

  const open = document.createElement("button");
  open.className = "open";
  open.textContent = t("btnOpen");
  open.addEventListener("click", () => openMark(mark));

  const rename = document.createElement("button");
  rename.textContent = t("btnRename");
  rename.addEventListener("click", () => startRename(mark, title));

  const remove = document.createElement("button");
  remove.textContent = t("btnDelete");
  remove.addEventListener("click", () => deleteMark(mark));

  actions.append(open, rename, remove);
  li.append(title, url, actions);
  $("items").append(li);
}

function render() {
  if (renaming) return;
  const shown = visibleMarks();
  $("items").textContent = "";
  $("count").textContent = query.trim() ? `${shown.length} / ${marks.length}` : marks.length;
  $("search").hidden = marks.length < 5;
  $("empty").textContent = marks.length ? t("emptyNoMatches") : t("emptyNone");
  $("empty").style.display = shown.length ? "none" : "block";

  // Positions on the page you're looking at come first.
  const here = currentKey ? shown.filter((m) => SM.pageKey(m.url) === currentKey) : [];
  const rest = here.length ? shown.filter((m) => !here.includes(m)) : shown;
  if (here.length) {
    addGroup(t("groupThisPage"));
    here.forEach(addItem);
    if (rest.length) addGroup(t("groupOther"));
  }
  rest.forEach(addItem);
}

async function saveCurrent() {
  const result = await browser.runtime.sendMessage({ type: "SAVE_ACTIVE", tabId: currentTabId });
  if (result?.ok) setStatus(t(result.updated ? "statusUpdated" : "statusSaved"));
  else setStatus(t("statusCannotSave"), true);
}

async function openMark(mark) {
  // On the page that is already open, just jump there instead of opening a second tab.
  if (currentKey && SM.pageKey(mark.url) === currentKey && currentTabId !== null) {
    try {
      await browser.tabs.sendMessage(currentTabId, { type: "RESTORE_POSITION", record: mark });
      window.close();
      return;
    } catch (_) {
      // No content script in this tab; fall through and open the page normally.
    }
  }
  // The popup closes when the new tab opens, so the background script finishes the job.
  await browser.runtime.sendMessage({ type: "OPEN_MARK", record: mark });
  window.close();
}

// window.prompt() is unreliable in Firefox popups, so rename happens inline.
function startRename(mark, titleEl) {
  const input = document.createElement("input");
  input.className = "rename-input";
  input.value = mark.label || mark.title || "";
  titleEl.replaceWith(input);
  renaming = true;
  input.focus();
  input.select();
  let done = false;
  const finish = async (commit) => {
    if (done) return;
    done = true;
    if (commit) await browser.runtime.sendMessage({ type: "RENAME_MARK", id: mark.id, label: input.value });
    renaming = false;
    ({ scrollmarks: marks } = await browser.storage.local.get({ scrollmarks: [] }));
    render();
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") finish(true);
    if (e.key === "Escape") finish(false);
  });
  input.addEventListener("blur", () => finish(true));
}

function hideUndo() {
  clearTimeout(undoTimer);
  lastDeleted = null;
  $("undoBar").hidden = true;
}

async function deleteMark(mark) {
  const removed = await browser.runtime.sendMessage({ type: "DELETE_MARK", id: mark.id });
  if (!removed) return;
  lastDeleted = removed;
  $("undoBar").hidden = false;
  clearTimeout(undoTimer);
  undoTimer = setTimeout(hideUndo, 8000);
}

async function undoDelete() {
  if (!lastDeleted) return;
  const mark = lastDeleted;
  hideUndo();
  await browser.runtime.sendMessage({ type: "INSERT_MARKS", marks: [mark] });
}

// The background script is the only writer; the popup just follows what is stored.
browser.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes.scrollmarks) return;
  marks = changes.scrollmarks.newValue || [];
  render();
});

$("save").addEventListener("click", saveCurrent);
$("undo").addEventListener("click", undoDelete);
$("search").addEventListener("input", (e) => {
  query = e.target.value;
  render();
});
$("backup").addEventListener("click", () => {
  browser.runtime.openOptionsPage();
  window.close();
});
init();
