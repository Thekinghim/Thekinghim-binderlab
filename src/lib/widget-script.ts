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
  top: new Color("#1f2433"),
  bottom: new Color("#0b0c10"),
  ink: new Color("#f5f6f8"),
  mute: new Color("#8b93a1"),
  faint: new Color("#ffffff", 0.09),
  card: new Color("#ffffff", 0.06),
  gold: new Color("#f2c14e"),
  goldSoft: new Color("#f2c14e", 0.45),
  up: new Color("#34d399"),
  upBg: new Color("#34d399", 0.16),
  down: new Color("#f87171"),
  downBg: new Color("#f87171", 0.16),
};
const F = {
  big: (s) => Font.boldRoundedSystemFont(s),
  semi: (s) => Font.semiboldRoundedSystemFont(s),
  med: (s) => Font.mediumRoundedSystemFont(s),
};
const fm = FileManager.local();
const cachePath = fm.joinPath(fm.documentsDirectory(), "binderlab-widget.json");

function kr(n) {
  return Math.round(n).toLocaleString("sv-SE").replace(/[,\u00a0]/g, " ") + " kr";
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

function text(stack, value, font, color, scale) {
  const t = stack.addText(String(value));
  t.font = font;
  t.textColor = color;
  t.lineLimit = 1;
  t.minimumScaleFactor = scale || 0.6;
  return t;
}

// En rundad ruta med fast storlek (staplar, punkter).
function box(stack, width, height, color) {
  const b = stack.addStack();
  b.size = new Size(width, height);
  b.cornerRadius = Math.min(width, height) / 2;
  b.backgroundColor = color;
  b.addSpacer();
  return b;
}

// Liggande stapel: andelen av den bästa automaten.
function bar(stack, frac, width, height) {
  const track = stack.addStack();
  track.size = new Size(width, height);
  track.cornerRadius = height / 2;
  track.backgroundColor = C.faint;
  const fill = frac > 0 ? Math.max(height, Math.round(width * Math.min(1, frac))) : 0;
  if (fill > 0) {
    const g = new LinearGradient();
    g.colors = [C.goldSoft, C.gold];
    g.locations = [0, 1];
    g.startPoint = new Point(0, 0.5);
    g.endPoint = new Point(1, 0.5);
    const f = track.addStack();
    f.size = new Size(fill, height);
    f.cornerRadius = height / 2;
    f.backgroundGradient = g;
    f.addSpacer();
  }
  track.addSpacer();
}

function pill(stack, pct) {
  const up = pct >= 0;
  const p = stack.addStack();
  p.backgroundColor = up ? C.upBg : C.downBg;
  p.cornerRadius = 8;
  p.setPadding(3, 8, 3, 8);
  text(p, (up ? "▲ " : "▼ ") + Math.abs(pct) + " %", F.semi(10), up ? C.up : C.down);
}

function header(w, d, stale) {
  const h = w.addStack();
  h.centerAlignContent();
  box(h, 7, 7, C.gold);
  h.addSpacer(6);
  text(h, "BINDERLAB", F.semi(10), C.gold);
  h.addSpacer();
  if (d) text(h, (stale ? "sparat " : "") + hhmm(d.generatedAt), F.med(10), stale ? C.gold : C.mute);
}

// Dagens försäljning per timme, som små staplar (stora widgeten).
function hoursChart(w, hours, width, height) {
  const now = new Date().getHours();
  const max = Math.max(1, ...hours);
  const gap = 3;
  const bw = Math.floor((width - gap * 23) / 24);
  const row = w.addStack();
  row.bottomAlignContent();
  for (let h = 0; h < 24; h++) {
    const v = hours[h] || 0;
    const bh = v > 0 ? Math.max(4, Math.round((v / max) * height)) : 3;
    box(row, bw, bh, v > 0 ? (h === now ? C.gold : C.goldSoft) : C.faint).cornerRadius = 2;
    if (h < 23) row.addSpacer(gap);
  }
  w.addSpacer(3);
  const labels = w.addStack();
  labels.size = new Size(bw * 24 + gap * 23, 0);
  ["00", "06", "12", "18", "23"].forEach((l, i) => {
    if (i > 0) labels.addSpacer();
    text(labels, l, F.med(8), C.mute);
  });
}

function card(stack, label, value, width) {
  const c = stack.addStack();
  c.layoutVertically();
  c.size = new Size(width, 0);
  c.backgroundColor = C.card;
  c.cornerRadius = 10;
  c.setPadding(6, 9, 6, 9);
  text(c, label, F.med(9), C.mute);
  c.addSpacer(1);
  text(c, value, F.semi(13), C.ink);
}

function subline(d) {
  if (!d.count) return "Inga köp än i dag";
  return d.count + (d.count === 1 ? " köp" : " köp") + " · senaste " + hhmm(d.lastAt);
}

async function build() {
  const family = config.widgetFamily || "large";
  const w = new ListWidget();
  const bg = new LinearGradient();
  bg.colors = [C.top, C.bottom];
  bg.locations = [0, 1];
  w.backgroundGradient = bg;
  w.url = BASE + "/";
  w.refreshAfterDate = new Date(Date.now() + 15 * 60 * 1000);
  w.setPadding(14, 16, 14, 16);

  const r = await load();
  if (!r.data) {
    header(w, null, false);
    w.addSpacer();
    text(w, r.error, F.med(12), C.mute).lineLimit = 3;
    w.addSpacer();
    return w;
  }
  const d = r.data;
  const top = d.machines.length ? Math.max(1, d.machines[0].kr) : 1;
  header(w, d, r.stale);

  if (family === "small") {
    w.addSpacer();
    text(w, "Sålt i dag", F.med(11), C.mute);
    text(w, kr(d.totalKr), F.big(28), C.ink, 0.5);
    w.addSpacer(5);
    if (d.vsLastWeekPct !== null) pill(w, d.vsLastWeekPct);
    w.addSpacer();
    text(w, d.count ? d.count + " köp · " + hhmm(d.lastAt) : "Inga köp än", F.med(10), C.mute);
    return w;
  }

  if (family === "medium") {
    w.addSpacer(10);
    const body = w.addStack();
    body.topAlignContent();
    const left = body.addStack();
    left.layoutVertically();
    left.size = new Size(118, 0);
    text(left, "Sålt i dag", F.med(11), C.mute);
    text(left, kr(d.totalKr), F.big(26), C.ink, 0.5);
    left.addSpacer(6);
    if (d.vsLastWeekPct !== null) pill(left, d.vsLastWeekPct);
    left.addSpacer();
    text(left, d.count + " köp", F.semi(11), C.ink);
    text(left, d.count ? "senaste " + hhmm(d.lastAt) : "inga än", F.med(10), C.mute);
    body.addSpacer(12);
    const right = body.addStack();
    right.layoutVertically();
    const rows = d.machines.slice(0, 3);
    if (!rows.length) text(right, "Inga automater", F.med(11), C.mute);
    rows.forEach((m, i) => {
      if (i > 0) right.addSpacer(7);
      const row = right.addStack();
      row.centerAlignContent();
      text(row, m.name, F.med(11), C.ink);
      row.addSpacer();
      text(row, kr(m.kr), F.semi(11), m.kr > 0 ? C.ink : C.mute);
      right.addSpacer(4);
      bar(right, m.kr / top, 164, 5);
    });
    return w;
  }

  // Stor (bredden på diagrammet och rutorna; ryms på alla iPhone-storlekar)
  const WIDE = 288;
  w.addSpacer(8);
  text(w, "Sålt i dag", F.med(11), C.mute);
  const total = w.addStack();
  total.centerAlignContent();
  text(total, kr(d.totalKr), F.big(36), C.ink, 0.5);
  total.addSpacer();
  if (d.vsLastWeekPct !== null) pill(total, d.vsLastWeekPct);
  text(w, subline(d), F.med(11), C.mute);

  w.addSpacer(10);
  const cards = w.addStack();
  const cw = (WIDE - 12) / 3;
  card(cards, "I går, samma tid", kr(d.yesterdayKr), cw);
  cards.addSpacer(6);
  card(cards, "Förra veckan", kr(d.lastWeekKr), cw);
  cards.addSpacer(6);
  card(cards, "Snitt per köp", d.count ? kr(d.totalKr / d.count) : "–", cw);

  if (Array.isArray(d.hours) && d.hours.length === 24) {
    w.addSpacer(12);
    hoursChart(w, d.hours, WIDE, 28);
  }

  w.addSpacer(12);
  const max = 6;
  d.machines.slice(0, max).forEach((m, i) => {
    if (i > 0) w.addSpacer(6);
    const row = w.addStack();
    row.centerAlignContent();
    const name = row.addStack();
    name.size = new Size(92, 0);
    text(name, m.name, F.med(11), C.ink);
    name.addSpacer();
    row.addSpacer(6);
    bar(row, m.kr / top, 104, 5);
    row.addSpacer();
    if (m.count) {
      text(row, m.count + " st", F.med(10), C.mute);
      row.addSpacer(8);
    }
    text(row, kr(m.kr), F.semi(11), m.kr > 0 ? C.ink : C.mute);
  });
  if (d.machines.length > max) {
    w.addSpacer(4);
    text(w, "+ " + (d.machines.length - max) + " till", F.med(9), C.mute);
  }
  w.addSpacer();
  return w;
}

const widget = await build();
if (config.runsInWidget) {
  Script.setWidget(widget);
} else {
  await widget.presentLarge();
}
Script.complete();
`;
}
