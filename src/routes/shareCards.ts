import { randomBytes } from "node:crypto";
import express, { Router, type Request } from "express";
import { isAddress } from "viem";
import { NETWORK } from "../config/network.js";
import { createRateLimiter } from "../middleware/rateLimit.js";
import { CARD_HEIGHT, CARD_WIDTH, MAX_CARD_BYTES, SHARE_CARD_DAYS, getShareCard, getShareCardInfo, storeShareCard } from "../services/shareCards.js";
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
  // Check the wallet session from the headers before reading up to 2 MB of body.
  async (req, res, next) => {
    try {
      const address = String(req.header("x-wallet-address") ?? "").trim();
      if (!isAddress(address)) return res.status(400).json({ error: "A valid wallet address is required." });
      if (!await verifyWalletSession(bearerToken(req.header("authorization")), address)) {
        return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
      }
      return next();
    } catch (error) {
      return next(error);
    }
  },
  express.raw({ type: "image/png", limit: MAX_CARD_BYTES }),
  async (req, res, next) => {
    try {
      const address = String(req.header("x-wallet-address") ?? "").trim();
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
// ?mode=save  → only Download image and Copy link (Download falls back to Chrome/Safari, then to a copy-link prompt).
// ?mode=share → the X, WhatsApp, Telegram and Facebook logos (each tries its app, then the browser) and Copy link.
// no mode     → what people see when they tap a posted link: the card and Open the market.

export const shareCardPagesRouter = Router();
shareCardPagesRouter.use(createRateLimiter({ windowMs: 60_000, max: 120 }));

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);

/** Pure: the share links for a card page: the website (fallback) and the app link for each platform. */
export function shareLinks(pageUrl: string, text: string) {
  const url = encodeURIComponent(pageUrl);
  const words = encodeURIComponent(text);
  const both = encodeURIComponent(`${text} ${pageUrl}`);
  const facebook = `https://www.facebook.com/sharer/sharer.php?u=${url}`;
  return {
    x: `https://twitter.com/intent/tweet?text=${words}&url=${url}`,
    whatsapp: `https://wa.me/?text=${both}`,
    telegram: `https://t.me/share/url?url=${url}&text=${words}`,
    facebook,
    apps: {
      x: `twitter://post?message=${both}`,
      whatsapp: `whatsapp://send?text=${both}`,
      telegram: `tg://msg_url?url=${url}&text=${words}`,
      facebook: `fb://facewebmodal/f?href=${encodeURIComponent(facebook)}`,
    },
  };
}

export type CardPageMode = "save" | "share" | "view";
export function cardPageMode(value: unknown): CardPageMode {
  return value === "save" || value === "share" ? value : "view";
}

/** The platforms' own logos (simple-icons paths), shown on their own colours. */
const LOGOS = {
  x: { name: "X", color: "#000000", path: "M18.901 1.153h3.68l-8.04 9.19L24 22.846h-7.406l-5.8-7.584-6.638 7.584H.474l8.6-9.83L0 1.154h7.594l5.243 6.932ZM17.61 20.644h2.039L6.486 3.24H4.298Z" },
  whatsapp: { name: "WhatsApp", color: "#25D366", path: "M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 0 1-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 0 1-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 0 1 2.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0 0 12.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 0 0 5.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 0 0-3.48-8.413Z" },
  telegram: { name: "Telegram", color: "#26A5E4", path: "M11.944 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z" },
  facebook: { name: "Facebook", color: "#0866FF", path: "M9.101 23.691v-7.98H6.627v-3.667h2.474v-1.58c0-4.085 1.848-5.978 5.858-5.978.401 0 .955.042 1.468.103a8.68 8.68 0 0 1 1.141.195v3.325a8.623 8.623 0 0 0-.653-.036 26.805 26.805 0 0 0-.733-.009c-.707 0-1.259.096-1.675.309a1.686 1.686 0 0 0-.679.622c-.258.42-.374.995-.374 1.752v1.297h3.919l-.386 2.103-.287 1.564h-3.246v8.245C19.396 23.238 24 18.179 24 12.044c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.628 3.874 10.35 9.101 11.647Z" },
} as const;

/**
 * The page's script. Save: lock the button ("Downloading…" → "✓ Saved"), and in wallets that block downloads open the
 * page in Chrome/Safari (where it downloads by itself); if the wallet stays in front, show the copy-link prompt.
 * Share: each logo tries its app, then the website in Chrome/Safari, then the website here.
 */
const PAGE_SCRIPT = String.raw`(function(){
var d=document.getElementById('card-data');if(!d)return;
var ua=navigator.userAgent,android=/Android/i.test(ua),ios=/iPhone|iPad|iPod/i.test(ua);
var wallet=/MetaMask|Trust|TokenPocket|OKApp|OKEx|Bitget|BitKeep|imToken|CoinbaseWallet|Phantom|Rabby|SafePal|; wv\)/i.test(ua);
var blocks=/MetaMask/i.test(ua);
var copyUrl=d.getAttribute('data-copy'),saveUrl=d.getAttribute('data-save'),dlUrl=d.getAttribute('data-download'),file=d.getAttribute('data-file');
function $(id){return document.getElementById(id);}
function stillHere(ms,fn){var gone=false;function h(){if(document.hidden)gone=true;}
document.addEventListener('visibilitychange',h);window.addEventListener('pagehide',h);
setTimeout(function(){document.removeEventListener('visibilitychange',h);if(!gone&&!document.hidden)fn();},ms);}
function inBrowser(u){if(android)return 'intent://'+u.replace(/^https?:\/\//,'')+'#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url='+encodeURIComponent(u)+';end';
if(ios)return u.replace(/^https:/,'x-safari-https:');return u;}
function openInBrowser(u,onFail){location.href=inBrowser(u);stillHere(2000,onFail);}
function copy(btn){(navigator.clipboard?navigator.clipboard.writeText(copyUrl):Promise.reject()).then(function(){btn.textContent='Link copied';},function(){window.prompt('Copy this link',copyUrl);});}
document.querySelectorAll('[data-copy-link]').forEach(function(b){b.addEventListener('click',function(){copy(b);});});
var dl=$('download'),again=$('again'),blocked=$('blocked'),locked=false;
function showBlocked(){if(blocked)blocked.classList.remove('hidden');if(dl){dl.textContent='Download image';dl.classList.remove('busy');}locked=false;}
function startDownload(){var a=document.createElement('a');a.href=dlUrl;a.setAttribute('download',file);document.body.appendChild(a);a.click();a.remove();
setTimeout(function(){dl.textContent='✓ Saved — check your Downloads or Gallery';},3000);
setTimeout(function(){if(again)again.classList.remove('hidden');locked=false;},10000);}
function save(){if(!dl||locked)return;locked=true;dl.classList.add('busy');
if(blocks){dl.textContent='Opening your browser…';openInBrowser(saveUrl,showBlocked);return;}
dl.textContent='Downloading…';startDownload();}
if(dl){dl.addEventListener('click',save);}
var ag=$('download-again');if(ag)ag.addEventListener('click',function(){if(again)again.classList.add('hidden');locked=false;save();});
var ob=$('open-browser');if(ob){if(wallet)ob.classList.remove('hidden');ob.addEventListener('click',function(){openInBrowser(saveUrl,showBlocked);});}
if(dl&&/[?&]auto=1/.test(location.search)&&!wallet)save();
document.querySelectorAll('[data-app]').forEach(function(a){a.addEventListener('click',function(e){e.preventDefault();
var app=a.getAttribute('data-app'),web=a.getAttribute('href');
if(!android&&!ios){window.open(web,'_blank','noopener');return;}
location.href=app;stillHere(1500,function(){openInBrowser(web,function(){location.href=web;});});});});
var ns=$('native-share');if(ns&&navigator.share){ns.classList.remove('hidden');ns.addEventListener('click',function(){navigator.share({text:d.getAttribute('data-text'),url:copyUrl}).catch(function(){});});}
})();`;

function page(res: express.Response, status: number, body: string, head = "") {
  const nonce = randomBytes(16).toString("base64");
  res.setHeader(
    "Content-Security-Policy",
    `default-src 'none'; img-src 'self'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  );
  res.setHeader("Cache-Control", status === 200 ? "public, max-age=300" : "no-store");
  res.status(status).type("html").send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">${head}
<style nonce="${nonce}">
body{margin:0;background:#061418;color:#E6F4F7;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;display:flex;justify-content:center}
main{max-width:520px;width:100%;padding:20px 16px 40px;box-sizing:border-box}
h1{font-size:18px;margin:4px 0 14px}
img{width:100%;height:auto;border-radius:14px;display:block;box-shadow:0 6px 30px rgba(0,0,0,.4);-webkit-touch-callout:default}
.actions{display:grid;gap:10px;margin-top:16px}
a.btn,button.btn{display:block;text-align:center;padding:13px 14px;border-radius:12px;font-weight:600;font-size:15px;text-decoration:none;border:1px solid #1E4A55;background:#0B2A31;color:#E6F4F7;cursor:pointer;font-family:inherit;width:100%;box-sizing:border-box}
.primary{background:#12D9F5 !important;color:#04161B !important;border-color:#12D9F5 !important}
.busy{opacity:.75;pointer-events:none}
.logos{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-top:4px}
.logo{display:flex;flex-direction:column;align-items:center;gap:6px;text-decoration:none;color:#E6F4F7;font-size:12px}
.logo span{width:56px;height:56px;border-radius:16px;display:flex;align-items:center;justify-content:center}
.logo svg{width:30px;height:30px;fill:#fff}
.lx{background:#000;border:1px solid #333}.lwhatsapp{background:#25D366}.ltelegram{background:#26A5E4}.lfacebook{background:#0866FF}
p{color:#8DA9B3;font-size:13px;line-height:1.5}
.small{text-align:center;font-size:13px}
.small a,.small button{color:#12D9F5;background:none;border:0;padding:0;font:inherit;text-decoration:underline;cursor:pointer}
.hidden{display:none !important}
.tip{background:#0B2A31;border:1px solid #12D9F5;border-radius:12px;padding:12px 14px;font-size:14px;line-height:1.5}
</style></head><body><main>${body}</main>
<script nonce="${nonce}">${PAGE_SCRIPT}</script></body></html>`);
}

function logoButton(key: keyof typeof LOGOS, web: string, app: string): string {
  const logo = LOGOS[key];
  return `<a class="logo" href="${escapeHtml(web)}" data-app="${escapeHtml(app)}" rel="noopener" aria-label="Share on ${logo.name}"><span class="l${key}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${logo.path}"/></svg></span>${logo.name}</a>`;
}

shareCardPagesRouter.get("/:id", async (req, res, next) => {
  try {
    const id = String(req.params.id);
    const card = await getShareCardInfo(id); // The page shows the picture by its link, so the picture itself is not read here.
    const site = siteUrl();
    if (!card) {
      return page(res, 404, `<h1>This card has expired</h1><p>Cards go a day after their market is settled, or after ${SHARE_CARD_DAYS} days.</p>
<div class="actions"><a class="btn primary" href="${escapeHtml(site)}/markets">See live markets →</a></div>`);
    }
    const mode = cardPageMode(req.query.mode);
    const base = publicBase(req);
    const pageUrl = `${base}/s/${id}`;
    const saveUrl = `${pageUrl}?mode=save&auto=1`;
    const imageUrl = `${pageUrl}/image.png`;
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
    const data = `<span id="card-data" data-copy="${escapeHtml(mode === "save" ? saveUrl : pageUrl)}" data-save="${escapeHtml(saveUrl)}" data-download="/s/${id}/download" data-file="${cardFileName(id)}" data-text="${escapeHtml(text)}"></span>`;
    const picture = `<img src="/s/${id}/image.png" width="${CARD_WIDTH}" height="${CARD_HEIGHT}" alt="Asset Oracle share card">`;
    const back = `<p class="small"><a href="${escapeHtml(marketUrl)}">Back to the market</a></p>`;
    if (mode === "save") {
      return page(res, 200, `<h1>Save your card</h1>${data}${picture}
<div class="actions">
<button id="download" class="btn primary" type="button">Download image</button>
<div id="blocked" class="tip hidden"><strong>Your wallet can't save images.</strong> Tap <strong>Copy link</strong>, then paste it in Chrome or Safari. It downloads there by itself.</div>
<button class="btn" type="button" data-copy-link>Copy link</button>
<p id="again" class="small hidden">Didn't save? <button id="download-again" type="button">Download again</button></p>
<p class="small"><button id="open-browser" class="hidden" type="button">Open in Chrome / Safari to save</button></p>
</div>
<p class="small">Or copy the link and open it in Chrome or Safari to save.</p>${back}`, head);
    }
    if (mode === "share") {
      return page(res, 200, `<h1>Share your card</h1>${data}${picture}
<div class="actions">
<div class="logos">${logoButton("x", links.x, links.apps.x)}${logoButton("whatsapp", links.whatsapp, links.apps.whatsapp)}${logoButton("telegram", links.telegram, links.apps.telegram)}${logoButton("facebook", links.facebook, links.apps.facebook)}</div>
<button id="native-share" class="btn hidden" type="button">More apps…</button>
<button class="btn" type="button" data-copy-link>Copy link</button>
</div>
<p>Posting this link shows the card as its preview.</p>${back}`, head);
    }
    return page(res, 200, `<h1>${card.kind === "win" ? "Called it on Asset Oracle" : "A prediction on Asset Oracle"}</h1>${data}${picture}
<div class="actions"><a class="btn primary" href="${escapeHtml(marketUrl)}">Open the market and make your call</a></div>`, head);
  } catch (error) {
    return next(error);
  }
});

/** Pure: one file name per card, so a repeat download is clearly the same picture. */
export function cardFileName(id: string): string {
  return `asset-oracle-card-${id}.png`;
}

async function sendImage(id: string, res: express.Response, download: boolean) {
  const card = await getShareCard(id);
  if (!card) return res.status(404).type("text").send("This card has expired.");
  res.setHeader("Cache-Control", "public, max-age=86400");
  // The page on this site and link previews read it; other sites embedding it is fine.
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  if (download) res.setHeader("Content-Disposition", `attachment; filename="${cardFileName(id)}"`);
  return res.type("png").send(card.image);
}

shareCardPagesRouter.get("/:id/image.png", (req, res, next) => { sendImage(String(req.params.id), res, false).catch(next); });
shareCardPagesRouter.get("/:id/download", (req, res, next) => { sendImage(String(req.params.id), res, true).catch(next); });
