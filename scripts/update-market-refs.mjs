// Aktualisiert data/market_refs_auto.txt aus abgeschlossenen Auktionen auf pigeon-auction.de
// (öffentliche Seiten, nur Zuschlagspreise, ohne Verkäufer- oder Käufernamen).
import fs from "node:fs";
const BASE = "https://pigeon-auction.de";
const FILE = "data/market_refs_auto.txt";
const MAX_AGE_DAYS = 300, MAX_LINES = 2500;
const today = new Date().toISOString().slice(0, 10);
const ent = { amp: "&", quot: '"', apos: "'", nbsp: " ", lt: "<", gt: ">", auml: "ä", ouml: "ö", uuml: "ü", Auml: "Ä", Ouml: "Ö", Uuml: "Ü", szlig: "ß" };
const dec = (s) => s.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16))).replace(/&([a-zA-Z]+);/g, (m, n) => ent[n] ?? m);
const SKIP = /^(PAUSED|Auktion|Festpreis|Kleinanzeige|verbleibend|Bieten|Verkauft|beendet)$/i;

function parse(html) {
  html = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, "");
  html = html.replace(/<a[^>]+href="[^"]*\/Listing\/Details\/(\d+)[^"]*"[^>]*>/gi, "\n[[ID:$1]]\n");
  const text = dec(html.replace(/<[^>]+>/g, "\n"));
  const out = [];
  for (const chunk of text.split(/\bbeendet\b/).slice(1)) {
    const lines = chunk.split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
    const idm = chunk.match(/\[\[ID:(\d+)\]\]/);
    const pm = chunk.match(/Verkauft\s*([\d.]+,\d{2})\s*€/);
    if (!idm || !pm) continue;
    const title = lines.find((l) => !SKIP.test(l) && !l.startsWith("[[ID:") && !/^Verkäufer:/i.test(l) && !/€/.test(l));
    if (!title) continue;
    const price = parseFloat(pm[1].replace(/\./g, "").replace(",", "."));
    if (!(price > 0)) continue;
    out.push({ id: idm[1], price, title: title.replace(/[|"„“”]/g, "").slice(0, 90) });
  }
  return out;
}

async function get(url) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (PIGMAN market refresh)", "Accept-Language": "de" } });
      if (r.ok) return await r.text();
    } catch (e) {}
    await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
  }
  return "";
}

const pages = [...Array(40).keys()].map((i) => i + 1).concat([60, 80, 100, 130, 160, 200, 250, 300]);
const found = new Map();
for (const pg of pages) {
  const html = await get(`${BASE}/Browse?StatusFilter=completed_only&ViewStyle=list&ListingType=Auction&SortFilterOptions=4&page=${pg}`);
  for (const x of parse(html)) found.set(x.id, x);
  await new Promise((r) => setTimeout(r, 600));
}
// Zuchtlinien des Schlags gezielt suchen (Volltextsuche in abgeschlossenen Auktionen), bis zu 6 Seiten je Linie
const LINES = fs.existsSync("data/zuchtlinien.txt") ? fs.readFileSync("data/zuchtlinien.txt", "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")) : [];
const general = found.size;
for (const line of LINES) {
  let n = 0;
  for (let pg = 1; pg <= 6; pg++) {
    const items = parse(await get(`${BASE}/Browse?FullTextQuery=${encodeURIComponent(line)}&StatusFilter=completed_only&ViewStyle=list&page=${pg}`));
    const before = found.size;
    for (const x of items) found.set(x.id, x);
    n += found.size - before;
    if (items.length < 30) break;
    await new Promise((r) => setTimeout(r, 600));
  }
  console.log("Linie", line, "neu:", n);
  await new Promise((r) => setTimeout(r, 600));
}
console.log("Allgemein gelesen:", general);
console.log("Neu gelesen:", found.size);
if (general < 100) { console.error("Zu wenige Treffer, Abbruch ohne Änderung."); process.exit(1); }

const old = new Map();
if (fs.existsSync(FILE)) for (const l of fs.readFileSync(FILE, "utf8").split("\n")) {
  const c = l.split("|"); if (c.length >= 4 && !l.startsWith("#")) old.set(c[2], { price: +c[0], title: c[1], id: c[2], seen: c[3] });
}
for (const x of found.values()) old.set(x.id, { ...x, seen: old.get(x.id)?.seen || today });
const cutoff = Date.now() - MAX_AGE_DAYS * 864e5;
const rows = [...old.values()].filter((x) => new Date(x.seen).getTime() >= cutoff).sort((a, b) => b.seen.localeCompare(a.seen)).slice(0, MAX_LINES);
fs.writeFileSync(FILE, `# Automatisch erzeugt (scripts/update-market-refs.mjs), Stand ${today}. Format: Preis|Titel|Inserat-ID|zuerst gesehen\n` + rows.map((x) => `${x.price}|${x.title}|${x.id}|${x.seen}`).join("\n") + "\n");
console.log("Gespeichert:", rows.length);
