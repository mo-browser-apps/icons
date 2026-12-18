// Run with ICON_PROVIDER=mock npm run dev -- --automation.
// Uses local fixture artwork and the real history/export services; no image API calls.
import assert from "node:assert/strict";
import { agent } from "../helpers/mobrowser-cli.mjs";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

const output = path.resolve(".mobrowser/history-review");
mkdirSync(output, { recursive: true });
const evaluate = (fn, ...args) => agent("eval", "--expr", `(${fn.toString()})(${args.map(arg => JSON.stringify(arg)).join(",")})`).value;
const click = selector => agent("click", "--selector", selector);
const wait = selector => agent("wait-for", "--selector", selector, "--timeout", "10000");
const screenshot = name => agent("screenshot", "--out", path.join(output, name));
const kept = process.argv.includes("--keep-demo");
const baseline = evaluate(async () => {
  const url = performance.getEntriesByType("resource").find(entry => entry.name.includes("/gen/ipc.ts")).name;
  const { ipc } = await import(url);
  window.__historyTest = { ipc, originalGenerate: ipc.app.GenerateIcon, originalRecord: ipc.app.RecordIconHistory };
  return (await ipc.app.ListIconHistory({ offset: 0 })).entries.map(entry => entry.id);
});

const setup = () => evaluate(async svg => {
  const url = performance.getEntriesByType("resource").find(entry => entry.name.includes("/gen/ipc.ts")).name;
  const { ipc } = await import(url);
  const images = [];
  for (const colors of [null, ["#f4bacd", "#c2b5ef", "#c66d91", "#8168b9"], ["#f4bacd", "#f1d899", "#c66d91", "#c99c4d"]]) {
    let artwork = svg;
    if (colors) { artwork = artwork.replaceAll(colors[0], colors[1]).replaceAll(colors[2], colors[3]); }
    const image = new Image(); image.src = `data:image/svg+xml;base64,${btoa(artwork)}`; await image.decode();
    const canvas = document.createElement("canvas"); canvas.width = canvas.height = 1024;
    canvas.getContext("2d").drawImage(image, 0, 0);
    images.push(canvas.toDataURL().split(",")[1]);
  }
  const state = window.__historyTest = { ipc, originalGenerate: ipc.app.GenerateIcon, originalRecord: ipc.app.RecordIconHistory, images, requests: [] };
  ipc.app.GenerateIcon = async request => { state.requests.push(request); return { images, error: "" }; };
  return true;
}, readFileSync("tests/fixtures/flower.svg", "utf8"));
const generate = prompt => {
  agent("fill", "--selector", "textarea", "--value", prompt);
  // Refine mode submits; a completed unselected generation refreshes.
  wait('[aria-label="Submit"]:not([disabled]), [aria-label="Refresh"]:not([disabled])');
  click('[aria-label="Submit"], [aria-label="Refresh"]');
  wait('[aria-label="Variant 3"]:not([disabled])');
};
const history = () => { click('button:has(svg.lucide-history)'); wait('.history-thumbnail'); };
const list = () => evaluate(async () => (await window.__historyTest.ipc.app.ListIconHistory({ offset: 0 })).entries.map(({ id, parentId }) => ({ id, parentId })));

try {
  // Reload from the app's own origin, then use its actual IPC client instance.
  evaluate(() => { location.reload(); return true; }); wait("textarea");
  const layout = evaluate(() => {
    const actions = [...document.querySelectorAll("header.draggable button")];
    return {
      middle: innerWidth / 2,
      dragRegion: getComputedStyle(document.elementFromPoint(innerWidth / 2, 24)).getPropertyValue("-webkit-app-region"),
      buttons: actions.map(button => {
        const { left, right } = button.getBoundingClientRect();
        return { label: button.textContent, left, right, region: getComputedStyle(button).getPropertyValue("-webkit-app-region") };
      }),
    };
  });
  const windows = process.platform === "win32";
  assert.deepEqual(layout.buttons.map(b => b.label), windows ? ["Save", "History"] : ["History", "Save"]);
  const [left, right] = layout.buttons;
  assert.ok(left.right <= right.left, "visual order matches keyboard order");
  assert.ok(windows ? right.right < layout.middle : left.left > layout.middle, "leave the native window controls clear");
  assert.equal(layout.dragRegion, "drag", "the middle of the title bar remains draggable");
  assert.ok(layout.buttons.every(b => b.region === "no-drag"), "title bar buttons remain clickable");
  console.log("PASS: title bar actions follow platform order and clear native window controls");
  setup();
  generate("A soft botanical icon with a pink flower and deep green leaves");
  const first = list().filter(entry => !baseline.includes(entry.id));
  assert.equal(first.length, 3);
  const saved = evaluate(async id => {
    const result = await window.__historyTest.ipc.app.GetIconHistory({ id });
    return { distinct: result.rawPng !== result.preparedPng };
  }, first[0].id);
  assert.ok(saved.distinct, "preserve original artwork separately from the export mask");
  console.log("PASS: generation automatically persists all original and prepared variants");

  // Exercise the visible autosave retry without changing the main-process service.
  evaluate(() => { window.__historyTest.ipc.app.RecordIconHistory = async () => { throw new Error("Simulated disk failure"); }; return true; });
  generate("A flower in gentle lavender for a mindfulness app");
  wait('[role="alert"]');
  assert.match(evaluate(() => document.querySelector('[role="alert"]').textContent), /couldn’t be kept/);
  assert.ok(evaluate(() => document.querySelector('[aria-label="Refresh"]').disabled));
  evaluate(() => { const state = window.__historyTest; state.ipc.app.RecordIconHistory = state.originalRecord; return true; });
  click('[role="alert"] button');
  wait('button:has(svg.lucide-history):not([disabled])');
  assert.equal(list().filter(entry => !baseline.includes(entry.id)).length, 6);
  console.log("PASS: failed autosave keeps artwork visible and retry saves once");

  // Recreate the renderer to prove history isn't just React state.
  evaluate(() => { location.reload(); return true; }); wait("textarea"); setup();
  history();
  assert.equal(evaluate(() => document.querySelectorAll('.history-thumbnail').length), list().length);
  const visible = list().map(entry => entry.id);
  assert.ok(first.every(entry => visible.includes(entry.id)));
  console.log("PASS: history survives a renderer reload");
  screenshot("02-history.png");

  agent("click", "--selector", ".history-thumbnail", "--button", "right");
  wait('[role="menu"]');
  assert.ok(evaluate(() => [...document.querySelectorAll('[role="menuitem"]')].some(item => item.textContent.includes("Continue editing"))));
  screenshot("03-context-actions.png");
  agent("press-key", "--key", "Escape");
  const selectedId = list()[0].id;
  click('[aria-label="Close history"]');
  // Put eight fixture generations ahead of the real saved artwork. Opening the
  // second page still reads, exports, and updates the real entry on disk.
  evaluate(() => {
    const state = window.__historyTest;
    state.originalList = state.ipc.app.ListIconHistory;
    state.ipc.app.ListIconHistory = async ({ offset }) => {
      if (offset) return state.originalList({ offset: offset - 8 });
      const { entries: [sample] } = await state.originalList({ offset: 0 });
      const entries = Array.from({ length: 8 }, (_, i) => ({
        ...sample, id: `page-one-${i}`, generationId: `group-${i}`, prompt: `Newer icon ${i}`,
      }));
      return { entries, hasMore: true, warning: "" };
    };
  });
  history(); click('.history-more');
  const olderVariant = '.history-thumbnail[aria-label^="Open A flower in gentle lavender"]';
  wait(olderVariant); click(olderVariant); wait('.history-detail');
  const exportPath = path.join(output, `Botanical-${Date.now()}.icns`);
  const savedDialog = '[role="dialog"][aria-labelledby="saved-icon-title"]';
  const selectFormat = (trigger, format) => {
    click(trigger);
    wait('[role="menuitem"]');
    const labels = evaluate(() => [...document.querySelectorAll('[role="menuitem"]')].map(item => item.textContent));
    assert.deepEqual(labels, ["macOS (.icns)", "Windows (.ico)"]);
    click(format === "ico" ? '[role="menuitem"]:last-child' : '[role="menuitem"]:first-child');
  };
  const historySave = '.history-detail-buttons button:has(svg.lucide-download)';
  const lastExport = () => evaluate(async id => (await window.__historyTest.ipc.app.GetIconHistory({ id })).entry.exportPath, selectedId);
  const closeSaved = () => click(`${savedDialog} button:has(svg.lucide-x)`);

  agent("answer-dialog", "--path", exportPath);
  selectFormat(historySave, "icns");
  wait(savedDialog);
  assert.ok(existsSync(exportPath));
  assert.equal(lastExport(), exportPath);
  closeSaved();
  console.log("PASS: Save as exports a real .icns and records its path");

  const icoPath = exportPath.replace(/\.icns$/, ".ico");
  agent("answer-dialog", "--path", icoPath);
  selectFormat(historySave, "ico");
  wait(savedDialog);
  const ico = readFileSync(icoPath);
  assert.equal(ico.readUInt16LE(2), 1);
  assert.equal(lastExport(), icoPath);
  assert.equal(evaluate(() => window.__historyTest.requests.length), 0, "reopening and exporting never regenerates the design");
  closeSaved();
  console.log("PASS: a previously exported History icon can be saved again as Windows ICO");
  const tabs = '.history-variant-tabs button';
  assert.equal(evaluate(selector => document.querySelectorAll(selector).length, tabs), 3);
  click(tabs + ':nth-child(2)'); wait(tabs + ':nth-child(2)[aria-pressed="true"]');
  click('.history-back'); wait(olderVariant); click(olderVariant); wait('.history-detail');
  evaluate(() => {
    const state = window.__historyTest;
    state.ipc.app.ListIconHistory = state.originalList;
  });
  console.log("PASS: exporting from page two preserves its siblings and loaded History pages");
  screenshot("04-icon-details.png");
  agent("click", "--selector", ".history-large-icon", "--button", "right"); wait('[role="menu"]');
  assert.ok(evaluate(() => [...document.querySelectorAll('[role="menuitem"]')].some(item => item.textContent.includes("Show in folder") && !item.hasAttribute("data-disabled"))));
  screenshot("05-exported-actions.png");
  agent("press-key", "--key", "Escape");

  click('.history-detail-buttons .history-primary'); wait("textarea:not([disabled])");
  assert.ok(evaluate(() => !!document.querySelector('img') && document.querySelector('textarea').placeholder === 'Describe changes to your icon…'));
  screenshot("06-continue-editing.png");
  const editorPath = icoPath.replace(/\.ico$/, "-editor");
  agent("answer-dialog", "--path", editorPath);
  selectFormat('button:has(svg.lucide-download)', "ico");
  wait(savedDialog);
  assert.deepEqual(readFileSync(editorPath + ".ico"), ico, "the editor and History export identical artwork");
  assert.ok(!existsSync(editorPath + ".iconset"));
  closeSaved();
  generate("Give the petals a warmer golden glow");
  assert.ok(evaluate(async id => window.__historyTest.requests.at(-1).referenceImage === (await window.__historyTest.ipc.app.GetIconHistory({ id })).rawPng.split(",")[1], selectedId));
  assert.ok(list().slice(0, 3).every(entry => entry.parentId === selectedId));
  assert.ok(list().some(entry => entry.id === selectedId));
  console.log("PASS: continuing uses raw artwork and keeps its original in history");

  history(); click('.history-thumbnail'); wait('.history-detail');
  agent("click", "--selector", ".history-large-icon", "--button", "right"); wait('[role="menu"]');
  click('.history-menu-danger'); wait('dialog[open]');
  screenshot("07-remove-confirmation.png");
  click('.history-destructive');
  wait('.history-list');
  assert.ok(existsSync(exportPath), "removing history must preserve exported files");
  assert.equal(list().filter(entry => !baseline.includes(entry.id)).length, 8);
  console.log("PASS: context removal updates history and preserves exported files");
  screenshot("08-history-final.png");
  console.log(`Screenshots: ${output}`);
} finally {
  evaluate(async (baseline, keep) => {
    const state = window.__historyTest;
    if (!state) return true;
    if (state.originalList) state.ipc.app.ListIconHistory = state.originalList;
    state.ipc.app.GenerateIcon = state.originalGenerate;
    state.ipc.app.RecordIconHistory = state.originalRecord;
    if (!keep) {
      const entries = (await state.ipc.app.ListIconHistory({ offset: 0 })).entries;
      for (const entry of entries) if (!baseline.includes(entry.id)) await state.ipc.app.RemoveIconHistory({ id: entry.id });
    }
    return true;
  }, baseline, kept);
}
