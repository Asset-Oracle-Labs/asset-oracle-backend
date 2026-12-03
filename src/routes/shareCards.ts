import { randomBytes } from "node:crypto";
import express, { Router, type Request } from "express";
import { isAddress } from "viem";
import { NETWORK } from "../config/network.js";
import { createRateLimiter } from "../middleware/rateLimit.js";
import { CARD_HEIGHT, CARD_WIDTH, MAX_CARD_BYTES, SHARE_CARD_DAYS, getShareCard, storeShareCard } from "../services/shareCards.js";
import { bearerToken, verifyWalletSession } from "../services/walletAuth.js";

/** The website the cards belong to (for "Open the market"). SITE_URL overrides it. */
export function siteUrl(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.SITE_URL?.trim().replace(/\/+$/, "");
  if (configured && /^https:\/\/[a-z0-9.-]+$/i.test(configured)) return configured;
  return NETWORK.name === "mainnet" ? "https://assetoracleapp.xyz" : "https://testnet.assetoracleapp.xyz";
}

/** Where this server is reached (behind Render and Cloudflare, always https). */
function publicBase(req: Request): string {
  const host = (req.get("host") ?? "").replace(/[^a-z0-9.:-]/gi, "");
  return `${req.protocol === "http" && !/^(localhost|127\.)/.test(host) ? "https" : req.protocol}://${host}`;
}

// ---------- Storing a card: POST /api/share-cards (raw PNG body, signed-in wallet) ----------

export const shareCardsApiRouter = Router();

shareCardsApiRouter.post(
  "/",
  createRateLimiter({ windowMs: 60_000, max: 10, message: "Too many cards at once. Wait a minute and try again." }),
  express.raw({ type: "image/png", limit: MAX_CARD_BYTES }),
  async (req, res, next) => {
    try {
      const address = String(req.header("x-wallet-address") ?? "").trim();
      if (!isAddress(address)) return res.status(400).json({ error: "A valid wallet address is required." });
      if (!await verifyWalletSession(bearerToken(req.header("authorization")), address)) {
        return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
      }
      const marketId = String(req.query.marketId ?? "").trim();
      if (!/^[1-9][0-9]{0,18}$/.test(marketId)) return res.status(400).json({ error: "A market number is required." });
      const kind = req.query.kind === "win" ? "win" : "prediction";
      if (!Buffer.isBuffer(req.body)) return res.status(415).json({ error: "Send the card as a PNG picture." });
      const saved = await storeShareCard({ wallet: address, marketId, kind, image: req.body });
      if (!saved.ok) return res.status(saved.status).json({ error: saved.error });
      return res.status(201).json({ id: saved.id, url: `${publicBase(req)}/s/${saved.id}`, expiresAt: saved.expiresAt });
    } catch (error) {
      return next(error);
    }
  },
);

// ---------- The card's own page: /s/:id, its picture and its download ----------

export const shareCardPagesRouter = Router();
shareCardPagesRouter.use(createRateLimiter({ windowMs: 60_000, max: 120 }));

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);

/** Pure: the share links for a card page. */
export function shareLinks(pageUrl: string, text: string) {
  const url = encodeURIComponent(pageUrl);
  const words = encodeURIComponent(text);
  return {
    x: `https://twitter.com/intent/tweet?text=${words}&url=${url}`,
    whatsapp: `https://wa.me/?text=${encodeURIComponent(`${text} ${pageUrl}`)}`,
    telegram: `https://t.me/share/url?url=${url}&text=${words}`,
    facebook: `https://www.facebook.com/sharer/sharer.php?u=${url}`,
  };
}

function page(res: express.Response, status: number, body: string, head = "") {
  const nonce = randomBytes(16).toString("base64");
  res.setHeader(
    "Content-Security-Policy",
    `default-src 'none'; img-src 'self'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  );
  res.setHeader("Cache-Control", "public, max-age=300");
  res.status(status).type("html").send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">${head}
<style nonce="${nonce}">
body{margin:0;background:#061418;color:#E6F4F7;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;display:flex;justify-content:center}
main{max-width:520px;width:100%;padding:20px 16px 40px;box-sizing:border-box}
h1{font-size:18px;margin:4px 0 14px}
img{width:100%;height:auto;border-radius:14px;display:block;box-shadow:0 6px 30px rgba(0,0,0,.4)}
.actions{display:grid;gap:10px;margin-top:16px}
.row{display:grid;grid-template-columns:1fr 1fr;gap:10px}
a.btn,button.btn{display:block;text-align:center;padding:13px 14px;border-radius:12px;font-weight:600;font-size:15px;text-decoration:none;border:1px solid #1E4A55;background:#0B2A31;color:#E6F4F7;cursor:pointer;font-family:inherit}
.primary{background:#12D9F5 !important;color:#04161B !important;border-color:#12D9F5 !important}
p{color:#8DA9B3;font-size:13px;line-height:1.5}
.hidden{display:none !important}
.tip{background:#0B2A31;border:1px solid #12D9F5;border-radius:12px;padding:12px 14px;font-size:14px;line-height:1.5;margin:0 0 14px}
img{-webkit-touch-callout:default}
</style></head><body><main>${body}</main>
<script nonce="${nonce}">
(function(){var s=document.getElementById('native-share');var c=document.getElementById('copy-link');var d=document.getElementById('card-data');
if(!d)return;var u=d.getAttribute('data-url'),t=d.getAttribute('data-text');
if(s&&navigator.share){s.classList.remove('hidden');s.addEventListener('click',function(){navigator.share({text:t,url:u}).catch(function(){});});}
if(c){c.addEventListener('click',function(){(navigator.clipboard?navigator.clipboard.writeText(u):Promise.reject()).then(function(){c.textContent='Link copied';},function(){window.prompt('Copy this link',u);});});}
var w=document.getElementById('wallet-tip');if(w&&/MetaMask|Trust|TokenPocket|OKApp|OKEx|Bitget|BitKeep|imToken|CoinbaseWallet|Phantom|Rabby|SafePal|; wv\\)/i.test(navigator.userAgent))w.classList.remove('hidden');})();
</script></body></html>`);
}

shareCardPagesRouter.get("/:id", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    const card = await getShareCard(id);
    const site = siteUrl();
    if (!card) {
      return page(res, 404, `<h1>This card has expired</h1><p>Cards are kept for ${SHARE_CARD_DAYS} days. Make a new one from the market page.</p>
<div class="actions"><a class="btn primary" href="${escapeHtml(site)}/markets">Open Asset Oracle</a></div>`);
    }
    const base = publicBase(req);
    const pageUrl = `${base}/s/${id}`;
    const imageUrl = `${base}/s/${id}/image.png`;
    const text = card.kind === "win" ? "I called it on Asset Oracle!" : "Here's my prediction on Asset Oracle. Think I'm wrong?";
    const links = shareLinks(pageUrl, text);
    const marketUrl = `${site}/markets/${card.marketId}`;
    const head = `
<title>Asset Oracle · ${card.kind === "win" ? "My win" : "My prediction"}</title>
<meta property="og:type" content="website"><meta property="og:site_name" content="Asset Oracle">
<meta property="og:title" content="${escapeHtml(card.kind === "win" ? "I called it on Asset Oracle" : "My prediction on Asset Oracle")}">
<meta property="og:description" content="Real-world truth, on-chain. Open the market and make your call.">
<meta property="og:url" content="${escapeHtml(pageUrl)}">
<meta property="og:image" content="${escapeHtml(imageUrl)}"><meta property="og:image:type" content="image/png">
<meta property="og:image:width" content="${CARD_WIDTH}"><meta property="og:image:height" content="${CARD_HEIGHT}">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:image" content="${escapeHtml(imageUrl)}">`;
    return page(res, 200, `<h1>${card.kind === "win" ? "Your win" : "Your prediction"}</h1>
<span id="card-data" data-url="${escapeHtml(pageUrl)}" data-text="${escapeHtml(text)}"></span>
<div id="wallet-tip" class="tip hidden"><strong>In a wallet app?</strong> Wallet browsers often block downloads. <strong>Press and hold the picture</strong> and choose <strong>Save image</strong>, or tap <strong>Copy link</strong> and open it in Chrome or Safari.</div>
<img src="/s/${id}/image.png" width="${CARD_WIDTH}" height="${CARD_HEIGHT}" alt="Asset Oracle share card">
<div class="actions">
<a class="btn primary" href="/s/${id}/download">Download image</a>
<button id="native-share" class="btn hidden" type="button">Share…</button>
<div class="row"><a class="btn" href="${escapeHtml(links.x)}" target="_blank" rel="noopener">X</a><a class="btn" href="${escapeHtml(links.whatsapp)}" target="_blank" rel="noopener">WhatsApp</a></div>
<div class="row"><a class="btn" href="${escapeHtml(links.telegram)}" target="_blank" rel="noopener">Telegram</a><a class="btn" href="${escapeHtml(links.facebook)}" target="_blank" rel="noopener">Facebook</a></div>
<button id="copy-link" class="btn" type="button">Copy link</button>
<a class="btn" href="${escapeHtml(marketUrl)}">Open the market</a>
</div>
<p>Posting this link shows the card as its preview. If the download doesn't start, press and hold the picture and choose Save image. This card is kept for ${SHARE_CARD_DAYS} days.</p>`, head);
  } catch (error) {
    return next(error);
  }
});

async function sendImage(id: string, res: express.Response, download: boolean) {
  const card = await getShareCard(id);
  if (!card) return res.status(404).type("text").send("This card has expired.");
  res.setHeader("Cache-Control", "public, max-age=86400");
  // The page on this site and link previews read it; other sites embedding it is fine.
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  if (download) res.setHeader("Content-Disposition", `attachment; filename="asset-oracle-market-${card.marketId}.png"`);
  return res.type("png").send(card.image);
}

shareCardPagesRouter.get("/:id/image.png", (req, res, next) => { sendImage(String(req.params.id), res, false).catch(next); });
shareCardPagesRouter.get("/:id/download", (req, res, next) => { sendImage(String(req.params.id), res, true).catch(next); });
