import assert from "node:assert/strict";
import { test } from "node:test";
import { WALLET_APPS, WALLET_APP_NAMES, findWalletApp, withWalletLink } from "./walletLinks.js";

const PAGE = "https://assetoracleapp.xyz/markets/42?side=yes&amount=10&via=agent";
const signed = { action: "stake", signLink: PAGE, nextStep: "Give the person the signLink." };

test("each supported wallet gets the same open link the site's Open in your wallet sheet uses", () => {
  const open = (name: string) => String(withWalletLink(signed, name).signLink);
  const encoded = encodeURIComponent(PAGE);
  assert.equal(open("Owllet"), `https://owlletapp.com/open?url=${encoded}`);
  assert.equal(open("MetaMask"), "https://metamask.app.link/dapp/assetoracleapp.xyz/markets/42?side=yes&amount=10&via=agent");
  assert.equal(open("Trust Wallet"), `https://link.trustwallet.com/open_url?coin_id=60&url=${encoded}`);
  assert.equal(open("OKX"), `https://www.okx.com/download?deeplink=${encodeURIComponent(`okx://wallet/dapp/url?dappUrl=${encoded}`)}`);
  assert.equal(open("Bitget Wallet"), `https://bkcode.vip?action=dapp&url=${encoded}`);
  assert.equal(open("Coinbase Wallet"), `https://go.cb-w.com/dapp?cb_url=${encoded}`);
  assert.equal(open("TokenPocket"), `tpdapp://open?params=${encodeURIComponent(JSON.stringify({ url: PAGE }))}`);
  assert.equal(open("imToken"), `imtokenv2://navigate/DappView?url=${encoded}`);
  assert.equal(WALLET_APPS.length, 8);
  assert.deepEqual(WALLET_APP_NAMES, ["Owllet", "MetaMask", "Trust Wallet", "OKX Wallet", "Bitget Wallet", "Coinbase Wallet", "TokenPocket", "imToken"]);
});

test("the page a wallet link opens is the exact filled-in page, so nothing about the action changes", () => {
  for (const app of WALLET_APPS.filter((item) => item.id !== "metamask" && item.id !== "okx" && item.id !== "tokenpocket")) {
    const url = new URL(app.open(PAGE));
    const inner = url.searchParams.get("url") ?? url.searchParams.get("cb_url");
    assert.equal(inner, PAGE, app.name);
  }
  const okx = new URL(new URL(WALLET_APPS.find((app) => app.id === "okx")!.open(PAGE)).searchParams.get("deeplink")!);
  assert.equal(okx.searchParams.get("dappUrl"), PAGE);
  const tp = new URL(WALLET_APPS.find((app) => app.id === "tokenpocket")!.open(PAGE));
  assert.deepEqual(JSON.parse(tp.searchParams.get("params")!), { url: PAGE });
});

test("people and agents can name a wallet loosely", () => {
  for (const [typed, id] of [["trust", "trust"], ["TRUST WALLET", "trust"], ["okx wallet", "okx"], ["OKEx", "okx"], ["BitKeep", "bitget"],
    ["meta-mask", "metamask"], ["TP Wallet", "tokenpocket"], ["Base App", "coinbase"], ["imtoken", "imtoken"], [" owllet ", "owllet"]] as const) {
    assert.equal(findWalletApp(typed)?.id, id, typed);
  }
  for (const unknown of [undefined, "", "  ", "Phantom", "SafePal", "Base", "ledger"]) assert.equal(findWalletApp(unknown), undefined, String(unknown));
});

test("a wallet link keeps the plain page as webLink and says to reuse the wallet for the rest of the conversation", () => {
  const result = withWalletLink(signed, "trust wallet");
  assert.equal(result.webLink, PAGE);
  assert.equal(result.walletApp, "Trust Wallet");
  assert.equal(result.action, "stake");
  assert.equal(result.nextStep, signed.nextStep);
  assert.match(String(result.walletNote), /every later link in this conversation/);
  assert.match(String(result.walletNote), /computer/);
});

test("TokenPocket and imToken links also hand over the plain link, because chat apps often can't tap their app links", () => {
  for (const name of ["TokenPocket", "imToken"]) {
    const result = withWalletLink(signed, name);
    assert.equal(result.webLink, PAGE);
    assert.match(String(result.walletNote), /Give the person both/);
    assert.match(String(result.walletNote), /installed/);
  }
});

test("Owllet's link lands on the home page, so the person also gets the plain link to paste into Owllet's browser", () => {
  const result = withWalletLink(signed, "Owllet");
  assert.equal(result.signLink, `https://owlletapp.com/open?url=${encodeURIComponent(PAGE)}`);
  assert.equal(result.webLink, PAGE);
  assert.match(String(result.walletNote), /home page/);
  assert.match(String(result.walletNote), /paste into Owllet's browser/);
  assert.match(String(result.walletNote), /Give the person both/);
  for (const name of ["MetaMask", "Trust Wallet", "TokenPocket"]) assert.doesNotMatch(String(withWalletLink(signed, name).walletNote), /home page/, name);
});

test("an unsupported wallet keeps the normal link, and no wallet at all asks the agent to ask first", () => {
  const other = withWalletLink(signed, "Phantom");
  assert.equal(other.signLink, PAGE);
  assert.equal(other.webLink, undefined);
  assert.equal(other.walletApp, "Phantom");
  assert.match(String(other.walletNote), /can't open straight inside Phantom/);
  for (const none of [undefined, "", "   "]) {
    const asked = withWalletLink(signed, none);
    assert.equal(asked.signLink, PAGE);
    assert.match(String(asked.walletNote), /Which wallet do you use\?/);
    for (const name of WALLET_APP_NAMES) assert.ok(String(asked.walletNote).includes(name), name);
  }
});

test("a result without an https signLink is left exactly as it was", () => {
  const plain = { action: "read", url: PAGE };
  assert.equal(withWalletLink(plain, "MetaMask"), plain);
  const odd = { signLink: "javascript:alert(1)" };
  assert.equal(withWalletLink(odd, "MetaMask"), odd);
});
