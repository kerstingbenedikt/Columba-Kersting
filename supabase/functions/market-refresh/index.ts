import { serve } from "https://deno.land/std@0.168.0/http/server.ts";

// market-refresh — liest abgeschlossene Auktionen von pigeon-auction.de (öffentlich, ohne Anmeldung)
// und speichert die Zuschlagspreise in der Tabelle market_refs (ohne Verkäufer- und Käufernamen).
// Wird per Knopf in der App aufgerufen. Antwort: sofort starten, alle 8 s ein Leerzeichen (iPhone-Safari bricht sonst
// nach 60 s ab), am Ende { ok:true, seen, saved } bzw. { ok:false, error }.

const SITE = "https://pigeon-auction.de";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const SB_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const LINES_FALLBACK = ["Püttmann", "Kallen", "Leideman", "Kittel", "van den Bulck", "Hero", "Maxima", "Romi", "Goed Grijs", "Anton", "Kronprinz", "Remco", "Crimson", "Di Caprio", "Hilleke", "Neuhaus", "Olympic"];

const dec = (t: string) =>
  t.replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

type Item = { listing_id: string; title: string; price: number; sold: boolean };

function parse(html: string): Item[] {
  const out: Item[] = [];
  const re = /<section id="LID\d+" data-listingid="(\d+)">([\s\S]*?)<\/section>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const t = m[2].match(/<h2 class="title">([\s\S]*?)<\/h2>/);
    const p = m[2].match(/NumberPart">([\d.]+,\d{2})/);
    if (!t || !p) continue;
    const price = parseFloat(p[1].replace(/\./g, "").replace(",", "."));
    const title = dec(t[1]).replace(/[|]/g, " ").slice(0, 200);
    if (!(price > 0) || !title) continue;
    out.push({ listing_id: m[1], title, price, sold: /class="sold"/.test(m[2]) });
  }
  return out;
}

async function get(url: string): Promise<string> {
  for (let i = 0; i < 2; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(20_000), headers: { "User-Agent": "Mozilla/5.0 (PIGMAN Marktwert; privat)", "Accept-Language": "de" } });
      if (r.ok) return await r.text();
    } catch (_) { /* nochmal */ }
    await new Promise((r) => setTimeout(r, 1200));
  }
  return "";
}

async function lines(): Promise<string[]> {
  try {
    const r = await fetch("https://kersting-tauben.de/data/zuchtlinien.txt", { signal: AbortSignal.timeout(8000) });
    if (r.ok) {
      const l = (await r.text()).split("\n").map((x) => x.trim()).filter((x) => x && !x.startsWith("#"));
      if (l.length) return l;
    }
  } catch (_) { /* Rückfall */ }
  return LINES_FALLBACK;
}

async function refresh() {
  const all = new Map<string, Item>();
  const jobs: string[] = [];
  for (let n = 1; n <= 20; n++) jobs.push(`${SITE}/Browse?StatusFilter=completed_only&ViewStyle=list&ListingType=Auction&SortFilterOptions=1&page=${n}`);
  for (let n = 1; n <= 12; n++) jobs.push(`${SITE}/Browse?StatusFilter=completed_only&ViewStyle=list&ListingType=Auction&SortFilterOptions=4&page=${n}`);
  for (const l of await lines()) for (let n = 1; n <= 4; n++) jobs.push(`${SITE}/Browse?FullTextQuery=${encodeURIComponent(l)}&StatusFilter=completed_only&ViewStyle=list&page=${n}`);
  let seen = 0, idx = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (idx < jobs.length) {
      const url = jobs[idx++];
      const items = parse(await get(url));
      seen += items.length;
      items.forEach((i) => i.sold && all.set(i.listing_id, i));
      await new Promise((r) => setTimeout(r, 200));
    }
  }));
  if (!seen) throw new Error("pigeon-auction.de lieferte keine Daten");
  const now = new Date().toISOString();
  const rows = [...all.values()].map((i) => ({ ...i, fetched_at: now }));
  for (let i = 0; i < rows.length; i += 200) {
    const r = await fetch(`${SB_URL}/rest/v1/market_refs?on_conflict=listing_id`, {
      method: "POST",
      headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json", Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify(rows.slice(i, i + 200)),
    });
    if (!r.ok) throw new Error("Speichern fehlgeschlagen: " + (await r.text()).slice(0, 200));
  }
  return { seen, saved: rows.length };
}

serve((req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(c) {
      const hb = setInterval(() => { try { c.enqueue(enc.encode(" ")); } catch (_) { /* zu */ } }, 8000);
      try {
        if (!SB_URL || !SB_KEY) throw new Error("Supabase-Zugangsdaten fehlen");
        c.enqueue(enc.encode(JSON.stringify({ ok: true, ...(await refresh()) })));
      } catch (e) {
        c.enqueue(enc.encode(JSON.stringify({ ok: false, error: String((e as Error).message ?? e) })));
      }
      clearInterval(hb);
      c.close();
    },
  });
  return new Response(stream, { headers: { ...CORS, "Content-Type": "application/json" } });
});
