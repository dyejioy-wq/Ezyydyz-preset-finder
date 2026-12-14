// Pencari link preset Alight Motion dari caption + komentar TikTok
// Jalankan: npm install && npm start  -> buka http://localhost:3000

const express = require("express");
const path = require("path");

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Ekstraksi link ----------
const URL_RE = /(?:https?:\/\/|www\.)[^\s"'<>()]+|(?:alight\.link|alightcreative\.com)\/[^\s"'<>()]+/gi;

function classify(url) {
  const u = url.toLowerCase();
  const types = [];
  if (u.includes("alight.link")) types.push("alight.link");
  if (u.includes("alightcreative.com")) types.push("alightcreative.com");
  if (/xml/.test(u)) types.push("xml");
  return types;
}

function extractLinks(text) {
  const out = [];
  if (!text) return out;
  const matches = text.match(URL_RE) || [];
  for (let raw of matches) {
    raw = raw.replace(/[.,;:!?]+$/, "");
    const url = /^https?:\/\//i.test(raw) ? raw : "https://" + raw.replace(/^www\./i, "www.");
    const types = classify(url);
    if (types.length) out.push({ url, types });
  }
  return out;
}

// ---------- TikTok ----------
function cookieHeader(res, jar) {
  const list = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  for (const c of list) {
    const [pair] = c.split(";");
    const [k, ...v] = pair.split("=");
    jar[k.trim()] = v.join("=");
  }
  return Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");
}

async function loadVideoPage(inputUrl) {
  const jar = {};
  const res = await fetch(inputUrl, {
    redirect: "follow",
    headers: { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9" },
  });
  const cookies = cookieHeader(res, jar);
  const finalUrl = res.url;
  const html = await res.text();
  const idMatch = finalUrl.match(/\/video\/(\d+)/) || inputUrl.match(/\/video\/(\d+)/);
  if (!idMatch) throw new Error("ID video tidak ditemukan. Pastikan URL adalah link video TikTok.");

  let caption = "";
  let author = "";
  const m = html.match(
    /<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/
  );
  if (m) {
    try {
      const data = JSON.parse(m[1]);
      const item = data?.__DEFAULT_SCOPE__?.["webapp.video-detail"]?.itemInfo?.itemStruct;
      caption = item?.desc || "";
      author = item?.author?.uniqueId || "";
    } catch (_) {}
  }
  if (!caption) {
    try {
      const o = await fetch("https://www.tiktok.com/oembed?url=" + encodeURIComponent(finalUrl), {
        headers: { "User-Agent": UA },
      });
      const j = await o.json();
      caption = j.title || "";
      author = author || j.author_unique_id || "";
    } catch (_) {}
  }
  return { id: idMatch[1], finalUrl, caption, author, cookies };
}

async function ttGet(url, ctx) {
  const res = await fetch(url, {
    headers: {
      "User-Agent": UA,
      Referer: ctx.finalUrl,
      Cookie: ctx.cookies,
      Accept: "application/json, text/plain, */*",
    },
  });
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (_) {
    return null;
  }
}

async function fetchComments(ctx, max, onlyTop) {
  const comments = [];
  let cursor = 0;
  let hasMore = true;
  let emptyStreak = 0;

  while (hasMore && comments.length < max) {
    const url =
      `https://www.tiktok.com/api/comment/list/?aid=1988&aweme_id=${ctx.id}` +
      `&count=50&cursor=${cursor}`;
    const data = await ttGet(url, ctx);
    const list = data?.comments;
    if (!list || !list.length) {
      if (++emptyStreak >= 2) break;
      await sleep(800);
      continue;
    }
    emptyStreak = 0;

    for (const c of list) {
      comments.push({ kind: "komentar", user: c.user?.unique_id || "", text: c.text || "" });
      if (!onlyTop && c.reply_comment_total > 0) {
        let rc = 0;
        let more = true;
        while (more && comments.length < max) {
          const ru =
            `https://www.tiktok.com/api/comment/list/reply/?aid=1988&item_id=${ctx.id}` +
            `&comment_id=${c.cid}&count=50&cursor=${rc}`;
          const rd = await ttGet(ru, ctx);
          const replies = rd?.comments;
          if (!replies || !replies.length) break;
          for (const r of replies) {
            comments.push({ kind: "balasan", user: r.user?.unique_id || "", text: r.text || "" });
          }
          more = rd.has_more === 1;
          rc = rd.cursor ?? rc + replies.length;
          await sleep(250);
        }
      }
    }
    hasMore = data.has_more === 1;
    cursor = data.cursor ?? cursor + list.length;
    await sleep(350);
  }
  return comments;
}

// ---------- API ----------
app.post("/api/scan", async (req, res) => {
  try {
    const { url, maxComments = 2000, includeReplies = true } = req.body || {};
    if (!url || !/tiktok\.com/i.test(url)) {
      return res.status(400).json({ error: "Masukkan URL video TikTok yang valid." });
    }
    const ctx = await loadVideoPage(url.trim());
    const comments = await fetchComments(ctx, Math.min(Number(maxComments) || 2000, 10000), !includeReplies);

    const found = new Map(); // url -> {url, types, sources[]}
    const add = (links, source) => {
      for (const l of links) {
        const key = l.url.toLowerCase();
        if (!found.has(key)) found.set(key, { ...l, sources: [] });
        found.get(key).sources.push(source);
      }
    };

    add(extractLinks(ctx.caption), { kind: "caption", user: ctx.author, text: ctx.caption });
    for (const c of comments) add(extractLinks(c.text), c);

    res.json({
      videoId: ctx.id,
      author: ctx.author,
      caption: ctx.caption,
      commentsScanned: comments.length,
      results: [...found.values()],
      warning:
        comments.length === 0
          ? "Komentar tidak bisa diambil (TikTok memblokir permintaan atau komentar dimatikan). Hanya caption yang dipindai."
          : null,
    });
  } catch (e) {
    res.status(500).json({ error: e.message || "Terjadi kesalahan." });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Berjalan di http://localhost:${PORT}`));
