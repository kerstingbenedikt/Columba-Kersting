import { serve } from "https://deno.land/std@0.168.0/http/server.ts";

// pigeon-research — kurze Online-Recherche (Gemini + Google-Suche) zu einer Brieftaube und ihrer Linie.
// Eingabe:  { pigeon: {ring,name,year,breeder,color,info}, ancestors: [{rel,ring,name,breeder,year}], repeated: [{ring,name,count}] }
// Ausgabe:  { ok:true, data:{ text, sources:[{title,url}], model } }  bzw. { ok:false, error }
// Wie scan-pedigree: sofort antworten und alle 8 s ein Leerzeichen senden (iPhone-Safari bricht sonst nach 60 s ab).

const KEY = Deno.env.get("GEMINI_API_KEY") ?? "";
const MODELS = (Deno.env.get("GEMINI_RESEARCH_MODELS") ?? Deno.env.get("GEMINI_MODELS") ?? "gemini-3.8-flash").split(",").map((m) => m.trim()).filter(Boolean);
const FALLBACK = (Deno.env.get("GEMINI_FALLBACK") ?? "gemini-2.5-flash").split(",").map((m) => m.trim()).filter(Boolean);
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const s = (v: unknown, n = 200) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);

function buildPrompt(b: Record<string, unknown>): string {
  const p = (b.pigeon ?? {}) as Record<string, unknown>;
  const anc = Array.isArray(b.ancestors) ? (b.ancestors as Record<string, unknown>[]).slice(0, 30) : [];
  const rep = Array.isArray(b.repeated) ? (b.repeated as Record<string, unknown>[]).slice(0, 10) : [];
  const line = (a: Record<string, unknown>) => `- ${s(a.rel, 40)}: ${s(a.ring, 30)}${a.name ? " „" + s(a.name, 60) + "“" : ""}${a.breeder ? " (Züchter: " + s(a.breeder, 60) + ")" : ""}${a.year ? ", " + s(a.year, 6) : ""}`;
  return `Du recherchierst für einen Brieftaubenzüchter kurz im Internet zu einer Brieftaube und ihrer Zuchtlinie.

BEKANNTE FAKTEN (aus der Datenbank des Züchters, verlässlich):
Taube: ${s(p.ring, 30)}${p.name ? " „" + s(p.name, 60) + "“" : ""}${p.year ? ", Jahrgang " + s(p.year, 6) : ""}${p.breeder ? ", Züchter: " + s(p.breeder, 80) : ""}${p.color ? ", Farbe: " + s(p.color, 40) : ""}
${p.info ? "Notizen: " + s(p.info, 400) + "\n" : ""}Vorfahren:
${anc.map(line).join("\n") || "(keine bekannt)"}
${rep.length ? "Mehrfach im Stammbaum: " + rep.map((r) => `${s(r.name || r.ring, 60)} (${s(r.count, 3)}×)`).join(", ") + "\n" : ""}
AUFGABE: Suche online (Verbandsseiten, Züchterseiten, Ergebnislisten, Taubenportale) und fasse zusammen:
1. Einordnung: Zu welcher Zuchtlinie/Familie gehört die Taube? Wer ist der Stammvater/Ankervogel?
2. Erfolge der Taube selbst und ihrer nächsten Vorfahren (Ass-Taube-Titel, nationale Plätze) mit Jahr.
3. Bekannte erfolgreiche Geschwister, Halbgeschwister, Nichten/Neffen oder Linienvertreter (Name, Ring, Erfolg).

REGELN:
- Antworte auf Deutsch in höchstens 8 kurzen Aufzählungspunkten, jeweils eine Zeile, ohne Einleitung und ohne Schlusswort.
- Unterscheide strikt zwischen der TAUBE und dem ZÜCHTER mit ähnlichem Namen. Ringnummern nur nennen, wenn sie in einer Quelle genau so stehen. Nichts erfinden.
- Kennzeichne Unsicheres mit „(unsicher)“. Findest du nichts Belastbares, schreibe das offen in einem Satz.
- Erwähne keine Quellen im Text; sie werden separat angezeigt.`;
}

async function research(b: Record<string, unknown>) {
  if (!KEY) throw new Error("GEMINI_API_KEY nicht konfiguriert");
  const prompt = buildPrompt(b);
  let lastErr = "";
  for (const model of [...MODELS, ...FALLBACK.filter((m) => !MODELS.includes(m))]) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, 2000));
      try {
        const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${KEY}`, {
          method: "POST",
          signal: AbortSignal.timeout(70_000),
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            tools: [{ google_search: {} }],
            generationConfig: { temperature: 0.2, maxOutputTokens: 2048 },
          }),
        });
        if (!resp.ok) {
          lastErr = `${model} HTTP ${resp.status}: ${(await resp.text()).slice(0, 300)}`;
          if (resp.status === 503 || resp.status === 429 || resp.status === 500) continue;
          break;
        }
        const data = await resp.json();
        const cand = data?.candidates?.[0];
        const text = (cand?.content?.parts ?? []).map((p: Record<string, unknown>) => String(p.text ?? "")).join("").trim();
        if (!text) { lastErr = `${model}: leere Antwort`; continue; }
        const seen = new Set<string>();
        const sources = (cand?.groundingMetadata?.groundingChunks ?? [])
          .map((c: Record<string, Record<string, string>>) => ({ title: s(c?.web?.title, 120), url: String(c?.web?.uri ?? "") }))
          .filter((x: { url: string }) => /^https?:\/\//.test(x.url) && !seen.has(x.url) && seen.add(x.url))
          .slice(0, 8);
        return { text, sources, model };
      } catch (e) {
        lastErr = `${model}: ${String(e)}`;
      }
    }
  }
  throw new Error(lastErr || "Recherche fehlgeschlagen");
}

async function handle(req: Request): Promise<string> {
  try {
    const body = await req.json();
    return JSON.stringify({ ok: true, data: await research(body as Record<string, unknown>) });
  } catch (e) {
    return JSON.stringify({ ok: false, error: String(e) });
  }
}

serve((req: Request): Response => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const enc = new TextEncoder();
  let timer = 0;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      timer = setInterval(() => { try { c.enqueue(enc.encode(" ")); } catch (_) { /* zu */ } }, 8000);
      handle(req).then((t) => { clearInterval(timer); c.enqueue(enc.encode(t)); c.close(); });
    },
    cancel() { clearInterval(timer); },
  });
  return new Response(stream, { status: 200, headers: { ...CORS, "Content-Type": "application/json" } });
});
