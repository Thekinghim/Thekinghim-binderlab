/**
 * Skriptet för appen Scriptable (iPhone) som visar dagens försäljning som en widget på
 * hemskärmen (docs/widget-iphone.md). Byggs med appens adress och personens widgetnyckel;
 * visas en gång under Inställningar → Widget. Ren funktion, testas i widget-script.test.ts.
 */

const SAFE_URL =
  /^https:\/\/[A-Za-z0-9.-]+(?::\d+)?$|^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/;
const SAFE_TOKEN = /^blw_[A-Za-z0-9_-]{43}$/;

export function widgetScript(baseUrl: string, token: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  if (!SAFE_URL.test(base)) throw new Error("Ogiltig adress för widgeten.");
  if (!SAFE_TOKEN.test(token)) throw new Error("Ogiltig widgetnyckel.");
  return `// Binderlab: dagens försäljning (widget för appen Scriptable).
// Nyckeln nedan är personlig: dela den inte. Spärra den under Inställningar → Widget.
const BASE = ${JSON.stringify(base)};
const KEY = ${JSON.stringify(token)};

const C = {
  bg: new Color("#101214"),
  ink: new Color("#ffffff"),
  mute: new Color("#9aa3ab"),
  up: new Color("#3ccb7f"),
  down: new Color("#ff6b6b"),
  accent: new Color("#ffcc33"),
};
const fm = FileManager.local();
const cachePath = fm.joinPath(fm.documentsDirectory(), "binderlab-widget.json");

function kr(n) {
  return Math.round(n).toLocaleString("sv-SE").replace(/,/g, " ") + " kr";
}
function hhmm(iso) {
  if (!iso) return "–";
  const d = new Date(iso);
  return ("0" + d.getHours()).slice(-2) + ":" + ("0" + d.getMinutes()).slice(-2);
}

function todayKey() {
  const d = new Date();
  return d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2) + "-" + ("0" + d.getDate()).slice(-2);
}

// De senast sparade siffrorna, men bara om de gäller i dag.
function cached(error) {
  if (fm.fileExists(cachePath)) {
    try {
      const data = JSON.parse(fm.readString(cachePath));
      if (data && data.date === todayKey()) return { data, stale: true };
    } catch (e) {}
  }
  return { error };
}

async function load() {
  const req = new Request(BASE + "/api/widget/v1/idag");
  req.headers = { Authorization: "Bearer " + KEY };
  req.timeoutInterval = 20;
  try {
    const data = await req.loadJSON();
    const status = req.response ? req.response.statusCode : 0;
    if (status === 401) return { error: data && data.error ? data.error : "Nyckeln gäller inte." };
    if (status !== 200) return cached(data && data.error ? data.error : "Fel " + status);
    fm.writeString(cachePath, JSON.stringify(data));
    return { data };
  } catch (e) {
    return cached("Ingen anslutning.");
  }
}

function text(stack, value, size, color, bold) {
  const t = stack.addText(value);
  t.font = bold ? Font.boldSystemFont(size) : Font.systemFont(size);
  t.textColor = color;
  t.lineLimit = 1;
  t.minimumScaleFactor = 0.6;
  return t;
}

async function build() {
  const family = config.widgetFamily || "medium";
  const w = new ListWidget();
  w.backgroundColor = C.bg;
  w.url = BASE + "/";
  w.refreshAfterDate = new Date(Date.now() + 15 * 60 * 1000);
  w.setPadding(12, 14, 12, 14);

  const r = await load();
  if (!r.data) {
    text(w, "Binderlab", 13, C.accent, true);
    w.addSpacer(6);
    text(w, r.error, 12, C.mute, false).lineLimit = 3;
    return w;
  }
  const d = r.data;

  const head = w.addStack();
  head.centerAlignContent();
  text(head, "Sålt i dag", 12, C.mute, true);
  head.addSpacer();
  text(head, (r.stale ? "sparat " : "") + hhmm(d.generatedAt), 10, C.mute, false);

  w.addSpacer(2);
  text(w, kr(d.totalKr), family === "small" ? 26 : 30, C.ink, true);

  const sub = w.addStack();
  sub.centerAlignContent();
  text(sub, d.count + " köp", 11, C.mute, false);
  if (d.vsLastWeekPct !== null) {
    sub.addSpacer(6);
    const p = d.vsLastWeekPct;
    text(sub, (p >= 0 ? "▲ " : "▼ ") + Math.abs(p) + " % mot förra veckan", 11, p >= 0 ? C.up : C.down, false);
  }

  if (family === "small") {
    w.addSpacer();
    text(w, "Senaste köp " + hhmm(d.lastAt), 10, C.mute, false);
    return w;
  }

  w.addSpacer(8);
  const rows = family === "large" ? d.machines : d.machines.slice(0, 3);
  for (const m of rows) {
    const row = w.addStack();
    row.centerAlignContent();
    text(row, m.name, 12, C.ink, false);
    row.addSpacer();
    text(row, m.count + " st  " + kr(m.kr), 12, m.kr > 0 ? C.ink : C.mute, true);
    w.addSpacer(3);
  }
  if (family === "large") {
    w.addSpacer();
    text(w, "I går samma tid " + kr(d.yesterdayKr) + " · förra veckan " + kr(d.lastWeekKr), 10, C.mute, false);
    text(w, "Senaste köp " + hhmm(d.lastAt), 10, C.mute, false);
  }
  return w;
}

const widget = await build();
if (config.runsInWidget) {
  Script.setWidget(widget);
} else {
  await widget.presentMedium();
}
Script.complete();
`;
}
