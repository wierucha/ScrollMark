const $ = (id) => document.getElementById(id);
const t = (key, subs) => browser.i18n.getMessage(key, subs);
const FORMAT = "scrollmark-export";

document.title = t("optionsTitle");

function setStatus(text, isError = false) {
  $("status").textContent = text;
  $("status").classList.toggle("error", isError);
}

async function getMarks() {
  const { scrollmarks } = await browser.storage.local.get({ scrollmarks: [] });
  return scrollmarks;
}

async function refreshCount() {
  $("count").textContent = t("positionsCount", [String((await getMarks()).length)]);
}

async function exportMarks() {
  const marks = await getMarks();
  const payload = { format: FORMAT, version: 1, exportedAt: new Date().toISOString(), scrollmarks: marks };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = `scrollmark-backup-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  setStatus(t("exportedStatus", [String(marks.length)]));
}

async function importMarks(file) {
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch (_) {
    return setStatus(t("importBadJson"), true);
  }
  const list = Array.isArray(data) ? data : data?.scrollmarks;
  if (!Array.isArray(list)) return setStatus(t("importBadFormat"), true);

  // The background script validates every entry and is the only place that writes.
  const { added, skipped } = await browser.runtime.sendMessage({ type: "INSERT_MARKS", marks: list });
  await refreshCount();
  setStatus(t("importedStatus", [String(added), String(skipped)]), added === 0 && skipped > 0);
}

$("export").addEventListener("click", exportMarks);
$("import").addEventListener("click", () => $("file").click());
$("file").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (file) await importMarks(file);
});
browser.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.scrollmarks) refreshCount();
});
refreshCount();
