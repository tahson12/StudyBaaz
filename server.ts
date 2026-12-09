const PORT = Number(Deno.env.get("PORT") || 10000);
const RAW_SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SUPABASE_URL = RAW_SUPABASE_URL.replace(/\/+$/, "").replace(/\/rest\/v1$/, "");
const SUPABASE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const ADMIN_PASSWORD = Deno.env.get("ADMIN_PASSWORD") || "admin123";
const YT_COOKIES = Deno.env.get("YOUTUBE_COOKIES") || "";

const corsHeaders = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "*",
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...corsHeaders },
  });
}

function decodeCookies(raw: string): string {
  let t = raw.trim();
  if (!t) return "";

  if (!t.includes("\t") && !t.startsWith("#") && !t.startsWith("[") && !t.startsWith("{")) {
    try {
      const clean = t.replace(/\s+/g, "");
      const bytes = Uint8Array.from(atob(clean), (c) => c.charCodeAt(0));
      if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
        t = new TextDecoder("utf-16le").decode(bytes.slice(2));
      } else {
        t = new TextDecoder("utf-8").decode(bytes);
      }
    } catch {
      // keep t as-is
    }
  }

  t = t.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trim();

  if (t.startsWith("[")) {
    try {
      const arr = JSON.parse(t);
      if (Array.isArray(arr)) {
        const out = ["# Netscape HTTP Cookie File"];
        for (const c of arr) {
          if (!c || !c.domain || !c.name) continue;
          const domain = String(c.domain);
          const sub = domain.startsWith(".") ? "TRUE" : "FALSE";
          const path = String(c.path || "/");
          const secure = c.secure ? "TRUE" : "FALSE";
          const exp = c.expirationDate ? Math.floor(Number(c.expirationDate)) : 0;
          out.push(`${domain}\t${sub}\t${path}\t${secure}\t${exp}\t${c.name}\t${c.value ?? ""}`);
        }
        return out.join("\n") + "\n";
      }
    } catch {
      // ignore
    }
  }

  const lines = t.split("\n").map((l) => l.trimEnd());
  while (lines.length && !lines[0].trim()) lines.shift();

  const fixedLines = lines.map((line) => {
    const s = line.trim();
    if (!s || s.startsWith("#")) return line;
    if (s.includes("\t")) return s;
    const m = s.match(/^(\S+)\s+(TRUE|FALSE)\s+(\S+)\s+(TRUE|FALSE)\s+(\d+)\s+(\S+)\s+(.*)$/i);
    if (m) return `${m[1]}\t${m[2].toUpperCase()}\t${m[3]}\t${m[4].toUpperCase()}\t${m[5]}\t${m[6]}\t${m[7]}`;
    return s;
  });

  if (fixedLines.length && !/^#\s*(Netscape\s+)?HTTP\s+Cookie\s+File/i.test(fixedLines[0])) {
    fixedLines.unshift("# Netscape HTTP Cookie File");
  }
  return fixedLines.join("\n") + "\n";
}

function extractYoutubeId(input: string): string | null {
  const s = input.trim();
  if (/^[a-zA-Z0-9_-]{11}$/.test(s)) return s;
  const m = s.match(/(?:v=|youtu\.be\/|shorts\/|live\/|embed\/)([a-zA-Z0-9_-]{11})/);
  return m ? m[1] : null;
}

async function sbFetch(path: string, init: RequestInit = {}) {
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    throw new Error("SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY is missing in Environment Variables");
  }
  const headers: Record<string, string> = {
    apikey: SUPABASE_KEY,
    "Content-Type": "application/json",
    ...((init.headers as Record<string, string>) || {}),
  };
  if (SUPABASE_KEY.startsWith("eyJ")) {
    headers["Authorization"] = `Bearer ${SUPABASE_KEY}`;
  }
  return await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers,
  });
}

function pickFormats(formats: Array<Record<string, unknown>>, wantProto: "m3u8" | "https") {
  let audioUrl = "";
  let bestAudioScore = -1;
  const qualities: Record<string, string> = {};
  const qualityBestScore: Record<string, number> = {};

  for (const f of formats) {
    const proto = String(f.protocol || "");
    const url = String(f.url || "");
    if (!url) continue;
    if (wantProto === "m3u8" && !proto.startsWith("m3u8")) continue;
    if (wantProto === "https" && proto !== "https") continue;

    const vcodec = String(f.vcodec || "none");
    const acodec = String(f.acodec || "none");
    const ext = String(f.ext || "");
    const note = String(f.format_note || "").toLowerCase();
    const tbr = Number(f.tbr || f.abr || 0);

    if (vcodec === "none" && acodec !== "none") {
      let score = tbr;
      if (!note.includes("dubbed")) score += 10000;
      if (note.includes("original")) score += 5000;
      if (ext === "m4a" || acodec.startsWith("mp4a")) score += 2000;
      if (score > bestAudioScore) {
        bestAudioScore = score;
        audioUrl = url;
      }
      continue;
    }

    const height = Number(f.height || 0);
    if (height >= 144 && vcodec !== "none") {
      const label = `${height}p`;
      let score = tbr;
      if (vcodec.startsWith("avc1")) score += 100000;
      if (ext === "mp4") score += 20000;
      if (acodec === "none") score += 1000;
      if (score > (qualityBestScore[label] ?? -1)) {
        qualityBestScore[label] = score;
        qualities[label] = url;
      }
    }
  }

  return { audioUrl, qualities };
}

const inFlight = new Map<string, Promise<Record<string, unknown>>>();

async function extractFreshStreams(ytId: string) {
  const decodedCookies = decodeCookies(YT_COOKIES);
  const hasCookies = Boolean(decodedCookies.trim());
  const args = [
    "--no-cache-dir",
    "--extractor-args",
    hasCookies ? "youtube:player_client=web_safari,tv" : "youtube:player_client=visionos",
    "-J",
  ];

  if (hasCookies) {
    await Deno.writeTextFile("/tmp/cookies.txt", decodedCookies);
    args.push("--cookies", "/tmp/cookies.txt");
  }
  args.push(`https://www.youtube.com/watch?v=${ytId}`);

  const cmd = new Deno.Command("yt-dlp", { args, stdout: "piped", stderr: "piped" });
  const out = await cmd.output();
  if (!out.success) {
    throw new Error(new TextDecoder().decode(out.stderr) || "yt-dlp failed");
  }

  const info = JSON.parse(new TextDecoder().decode(out.stdout));
  const formats = (info.formats || []) as Array<Record<string, unknown>>;

  let picked = pickFormats(formats, "m3u8");
  if (Object.keys(picked.qualities).length <= 1) {
    const httpsPicked = pickFormats(formats, "https");
    if (Object.keys(httpsPicked.qualities).length > Object.keys(picked.qualities).length) {
      picked = httpsPicked;
    }
  }

  const { audioUrl, qualities } = picked;
  const sampleUrl = Object.values(qualities)[0] || audioUrl;
  if (!sampleUrl) {
    const summary = formats.map((f) => `${f.format_id}:${f.protocol}:${f.ext}`).slice(0, 15).join(", ");
    throw new Error(`No playable formats found. Available: ${summary}`);
  }

  // Real YouTube expiry (~6h from generation)
  const expMatch = sampleUrl.match(/(?:\/expire\/|[?&]expire=)(\d+)/);
  const nowSec = Math.floor(Date.now() / 1000);
  const expiresAt = expMatch ? parseInt(expMatch[1], 10) : nowSec + 21600;

  const payload = {
    youtube_id: ytId,
    title: String(info.title || ytId),
    duration: Math.round(Number(info.duration || 0)),
    audio_url: audioUrl,
    qualities,
    expires_at: expiresAt,
  };

  const saveRes = await sbFetch("videos?on_conflict=youtube_id", {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates" },
    body: JSON.stringify(payload),
  });
  if (!saveRes.ok) {
    throw new Error("Supabase save failed: " + (await saveRes.text()));
  }

  return payload;
}

function getOrRunExtract(ytId: string) {
  let task = inFlight.get(ytId);
  if (!task) {
    task = extractFreshStreams(ytId).finally(() => inFlight.delete(ytId));
    task.catch(() => {});
    inFlight.set(ytId, task);
  }
  return task;
}

let batchRefreshRunning = false;

// Refresh videos older than 5h 30m (<= 30 mins remaining before 6h expiry)
async function refreshExpiringVideos(forceAll = false) {
  if (batchRefreshRunning) return { started: false, reason: "Already running" };
  batchRefreshRunning = true;

  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const res = await sbFetch("videos?select=youtube_id,expires_at,qualities");
    const rows = (await res.json()) as Array<{ youtube_id: string; expires_at: number; qualities: Record<string, string> }>;
    if (!Array.isArray(rows)) return { started: false, reason: "Invalid DB response" };

    const targets = rows.filter((r) => {
      if (forceAll) return true;
      const noQualities = !r.qualities || Object.keys(r.qualities).length === 0;
      const after5h30m = (r.expires_at || 0) <= nowSec + 1800; // <= 30m left (5h30m passed)
      return noQualities || after5h30m;
    });

    (async () => {
      try {
        for (const item of targets) {
          try {
            await getOrRunExtract(item.youtube_id);
          } catch (e) {
            console.error("Refresh failed for", item.youtube_id, e);
          }
          await new Promise((r) => setTimeout(r, 1500));
        }
      } finally {
        batchRefreshRunning = false;
      }
    })();

    return { started: true, total: rows.length, refreshing: targets.length };
  } catch (e) {
    batchRefreshRunning = false;
    throw e;
  }
}

// Built-in auto-check every 15 minutes
setInterval(() => {
  refreshExpiringVideos(false).catch((e) => console.error("Auto-refresh error:", e));
}, 15 * 60 * 1000);

Deno.serve({ port: PORT, hostname: "0.0.0.0" }, async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  const url = new URL(req.url);

  if (url.pathname === "/") {
    const ck = decodeCookies(YT_COOKIES);
    const lines = ck ? ck.split(/\r?\n/).filter((l) => l.trim() && !l.startsWith("#")).length : 0;
    return json({
      ok: true,
      service: "YouTube Stream Backend Running",
      cookies_loaded: lines > 0,
      cookies_lines: lines,
      has_netscape_header: /^#\s*(Netscape\s+)?HTTP\s+Cookie\s+File/i.test(ck),
      has_tabs: ck.includes("\t"),
      batch_refresh_running: batchRefreshRunning,
    });
  }

  // Trigger refresh (for 1-click Admin button, Cron-Job, or GitHub Actions)
  if (url.pathname === "/api/refresh-all") {
    const pass = req.headers.get("x-admin-password") || url.searchParams.get("key") || "";
    if (pass !== ADMIN_PASSWORD) return json({ error: "Wrong admin password" }, 401);
    const force = url.searchParams.get("force") === "1";
    try {
      const result = await refreshExpiringVideos(force);
      return json({ ok: true, ...result });
    } catch (err) {
      return json({ error: String(err) }, 500);
    }
  }

  if (url.pathname === "/api/videos" && req.method === "GET") {
    try {
      const res = await sbFetch("videos?select=youtube_id,title,duration,expires_at,created_at&order=created_at.desc");
      const rows = await res.json();
      return json(rows, res.status);
    } catch (err) {
      return json({ error: String(err) }, 500);
    }
  }

  if (url.pathname === "/api/videos" && req.method === "POST") {
    try {
      const pass = req.headers.get("x-admin-password") || "";
      if (pass !== ADMIN_PASSWORD) return json({ error: "Wrong admin password" }, 401);

      const body = await req.json().catch(() => ({}));
      const ytId = extractYoutubeId(String(body.url || ""));
      if (!ytId) return json({ error: "Invalid YouTube URL" }, 400);

      const res = await sbFetch("videos?on_conflict=youtube_id", {
        method: "POST",
        headers: { Prefer: "resolution=merge-duplicates,return=representation" },
        body: JSON.stringify({
          youtube_id: ytId,
          title: body.title ? String(body.title) : `Video (${ytId})`,
          expires_at: 0,
        }),
      });
      const data = await res.json();
      if (!res.ok) return json({ error: data }, res.status);

      // Background pre-warm immediately on submit
      getOrRunExtract(ytId);

      return json({ ok: true, youtube_id: ytId, data }, 200);
    } catch (err) {
      return json({ error: String(err) }, 500);
    }
  }

  if (url.pathname.startsWith("/api/play/") && req.method === "GET") {
    const ytId = extractYoutubeId(url.pathname.replace("/api/play/", ""));
    if (!ytId) return json({ error: "Invalid Video ID" }, 400);

    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const dbRes = await sbFetch(`videos?youtube_id=eq.${ytId}&select=*`);
      const rows = await dbRes.json();
      const row = Array.isArray(rows) ? rows[0] : null;

      // Fast load from DB if not yet expired (> 2 mins remaining)
      if (row && row.expires_at > nowSec + 120 && row.qualities && Object.keys(row.qualities).length > 0) {
        return json({ ...row, cached: true });
      }

      const fresh = await getOrRunExtract(ytId);
      return json({ ...fresh, cached: false });
    } catch (err) {
      return json({ error: String(err) }, 500);
    }
  }

  if (url.pathname === "/proxy" && req.method === "GET") {
    const target = url.searchParams.get("url");
    if (!target || (!target.startsWith("https://") && !target.startsWith("http://"))) {
      return new Response("Invalid URL", { status: 400, headers: corsHeaders });
    }

    const reqHeaders = new Headers();
    reqHeaders.set("user-agent", req.headers.get("user-agent") || "Mozilla/5.0");
    const range = req.headers.get("range");
    if (range) reqHeaders.set("range", range);

    const upstream = await fetch(target, { headers: reqHeaders });
    const headers = new Headers(corsHeaders);
    for (const h of ["content-type", "content-range", "accept-ranges", "content-length"]) {
      const val = upstream.headers.get(h);
      if (val) headers.set(h, val);
    }
    headers.set("access-control-expose-headers", "*");

    const ct = upstream.headers.get("content-type") || "";
    if (target.includes(".m3u8") || ct.includes("mpegurl")) {
      const text = await upstream.text();
      const base = new URL(target);
      const fixed = text
        .split(/\r?\n/)
        .map((line) => {
          const t = line.trim();
          if (!t) return line;
          if (t.startsWith("#")) {
            return line.replace(/URI="([^"]+)"/g, (_, u) => `URI="${new URL(u, base).href}"`);
          }
          return new URL(t, base).href;
        })
        .join("\n");
      headers.delete("content-length");
      return new Response(fixed, { status: upstream.status, headers });
    }

    return new Response(upstream.body, { status: upstream.status, headers });
  }

  return json({ error: "Not Found" }, 404);
});
