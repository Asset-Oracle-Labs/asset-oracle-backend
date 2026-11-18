// One-off check: what a brand-new wallet sees on the live testnet API. Uses a throwaway key made
// for this run only (no funds). Prints status codes and server messages, never tokens.
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const API = process.env.API_URL ?? "https://asset-oracle-testnet-backend.onrender.com";
const ORIGIN = "https://testnet.assetoracleapp.xyz";
const account = privateKeyToAccount(generatePrivateKey());
const address = account.address;
let token = "";

async function call(label, path, { method = "GET", body, auth = false, headers = {} } = {}) {
  const started = Date.now();
  try {
    const response = await fetch(API + path, {
      method,
      headers: { "content-type": "application/json", origin: ORIGIN, ...(auth && token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    let data; try { data = JSON.parse(text); } catch { data = text.slice(0, 200); }
    const shown = JSON.stringify(data, (k, v) => (k === "token" || k === "key" ? "[hidden]" : v));
    console.log(`${response.ok ? "OK  " : "FAIL"} ${response.status} ${label} (${Date.now() - started} ms): ${shown.slice(0, 400)}`);
    console.log(`     CORS allow-origin: ${response.headers.get("access-control-allow-origin") ?? "(none)"}`);
    return { status: response.status, data };
  } catch (error) {
    console.log(`ERR  ${label}: ${error.message}`);
    return { status: 0, data: null };
  }
}

console.log(`Throwaway wallet: ${address}`);
await call("health (wakes the server)", "/api/health");
await call("public markets", "/api/markets/public?limit=3");
await call("role (public)", "/api/markets/auth/role/public", { method: "POST", body: { address } });
await call("faucet status", `/api/faucet/status?address=${address}`);
await call("existing referral link (public)", `/api/referrals/code/${address}`);
await call("wallet stats", `/api/stats/wallet/${address}`);

const nonce = await call("sign-in nonce", "/api/markets/auth/nonce", { method: "POST", body: { address } });
if (nonce.data?.message) {
  const signature = await account.signMessage({ message: nonce.data.message });
  const session = await call("sign-in session", "/api/markets/auth/session", { method: "POST", body: { address, message: nonce.data.message, signature } });
  token = session.data?.token ?? "";
}
if (!token) { console.log("No session: stopping."); process.exit(1); }

await call("role (signed in)", "/api/markets/auth/role/session", { method: "POST", auth: true, body: { address } });
await call("my proposals", "/api/markets/proposals/mine/session", { method: "POST", auth: true, body: { address } });
await call("telegram status", "/api/telegram/status/session", { method: "POST", auth: true, body: { address } });
await call("telegram link", "/api/telegram/link/session", { method: "POST", auth: true, body: { address } });
await call("referral stats (me)", `/api/referrals/me/session?address=${address}`, { auth: true });
await call("create referral link", "/api/referrals/code/session", { method: "POST", auth: true, body: { address } });
await call("referral link again (public)", `/api/referrals/code/${address}`);
await call("faucet claim (expect: needs RWA)", "/api/faucet/claim/session", { method: "POST", auth: true, body: { address } });
await call("API keys list", "/api/developer/keys", { auth: true, headers: { "x-wallet-address": address } });
await call("developer API root", "/api/developer/v1", {});
await call("referral leaderboard", "/api/referrals/total-leaderboard");
await call("sign out", "/api/markets/auth/revoke", { method: "POST", auth: true, body: { address } });
