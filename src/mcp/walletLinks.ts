/**
 * Links that open an Asset Oracle page inside a wallet app's own browser. Many people, in Nigeria above all, connect
 * through their wallet's built-in browser rather than Chrome, so a prepare tool can take the person's wallet and
 * return a link that opens the filled-in page straight inside it. They still confirm in their own wallet; the link
 * sends nothing.
 *
 * The links are the same ones the site's "Open in your wallet" sheet uses (asset-oracle,
 * src/components/ConnectWalletSheet.tsx), so the connector and the site behave alike.
 */

export type WalletAppId = "owllet" | "metamask" | "trust" | "okx" | "bitget" | "coinbase" | "tokenpocket" | "imtoken";

type WalletApp = {
  id: WalletAppId;
  name: string;
  /** Other names people and agents use for it, compared without spaces, dashes or case. */
  aliases: readonly string[];
  /** False when the link is the app's own scheme: it opens only if the app is installed, and many chat apps can't tap it. */
  webLink: boolean;
  /**
   * True when the app's open link reaches Asset Oracle but drops the page's address, so it lands on the home page.
   * The person then needs the plain link pasted into the app's browser to reach the filled-in page.
   */
  opensHomeOnly?: boolean;
  open(pageUrl: string): string;
};

export const WALLET_APPS: readonly WalletApp[] = [
  // Owllet's App Link opens its Discover browser, or offers the Play Store when it is not installed. Tested on Android
  // on 2026-12-20: it opens Asset Oracle's home page, not the page in the link, while the same page pasted into
  // Discover opens filled in. Until Owllet keeps the whole address, the person also gets the link to paste.
  { id: "owllet", name: "Owllet", aliases: ["owllet", "owlletwallet", "fomowl"], webLink: true, opensHomeOnly: true,
    open: (url) => `https://owlletapp.com/open?url=${encodeURIComponent(url)}` },
  { id: "metamask", name: "MetaMask", aliases: ["metamask", "metamaskwallet", "mm"], webLink: true,
    open: (url) => `https://metamask.app.link/dapp/${url.replace(/^https?:\/\//, "")}` },
  { id: "trust", name: "Trust Wallet", aliases: ["trust", "trustwallet", "twt"], webLink: true,
    open: (url) => `https://link.trustwallet.com/open_url?coin_id=60&url=${encodeURIComponent(url)}` },
  { id: "okx", name: "OKX Wallet", aliases: ["okx", "okxwallet", "okex", "okexwallet", "okxweb3"], webLink: true,
    open: (url) => `https://www.okx.com/download?deeplink=${encodeURIComponent(`okx://wallet/dapp/url?dappUrl=${encodeURIComponent(url)}`)}` },
  { id: "bitget", name: "Bitget Wallet", aliases: ["bitget", "bitgetwallet", "bitkeep", "bitkeepwallet"], webLink: true,
    open: (url) => `https://bkcode.vip?action=dapp&url=${encodeURIComponent(url)}` },
  { id: "coinbase", name: "Coinbase Wallet", aliases: ["coinbase", "coinbasewallet", "cbwallet", "basewallet", "baseapp"], webLink: true,
    open: (url) => `https://go.cb-w.com/dapp?cb_url=${encodeURIComponent(url)}` },
  { id: "tokenpocket", name: "TokenPocket", aliases: ["tokenpocket", "tokenpocketwallet", "tp", "tpwallet"], webLink: false,
    open: (url) => `tpdapp://open?params=${encodeURIComponent(JSON.stringify({ url }))}` },
  { id: "imtoken", name: "imToken", aliases: ["imtoken", "imtokenwallet"], webLink: false,
    open: (url) => `imtokenv2://navigate/DappView?url=${encodeURIComponent(url)}` },
];

/** The names an agent can offer when it asks which wallet the person uses. */
export const WALLET_APP_NAMES: readonly string[] = WALLET_APPS.map((app) => app.name);

/** Pure: the wallet app a typed name means ("Trust Wallet", "okx", "Bitget"), or undefined for one Asset Oracle can't open in. */
export function findWalletApp(raw: string | undefined): WalletApp | undefined {
  if (!raw) return undefined;
  const key = raw.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!key) return undefined;
  return WALLET_APPS.find((app) => app.id === key || app.aliases.includes(key));
}

const ASK = `Before you give the person a link for the first time in this conversation, ask "Which wallet do you use?" and offer ${WALLET_APP_NAMES.join(", ")}, or another wallet. Then call this tool again with walletApp set to their answer, so the link opens Asset Oracle inside that wallet.`;

/**
 * Pure: a prepare tool's result with its signLink turned into a link that opens the page inside the person's wallet.
 * The plain page link stays as webLink, for a computer or a wallet the link can't open. A result without a signLink,
 * or a signLink that isn't an https page, is returned as it was.
 */
export function withWalletLink(result: Record<string, unknown>, walletApp: string | undefined): Record<string, unknown> {
  const signLink = result.signLink;
  if (typeof signLink !== "string" || !/^https:\/\//i.test(signLink)) return result;
  const asked = walletApp?.trim();
  if (!asked) return { ...result, walletNote: ASK };
  const app = findWalletApp(asked);
  if (!app) {
    return {
      ...result,
      walletApp: asked,
      walletNote: `Asset Oracle can't open straight inside ${asked}, so the signLink opens in a normal browser. If the person uses ${asked}'s built-in browser, tell them to copy the link and paste it there. Wallets that open directly: ${WALLET_APP_NAMES.join(", ")}.`,
    };
  }
  const opened = app.open(signLink);
  return {
    ...result,
    signLink: opened,
    webLink: signLink,
    walletApp: app.name,
    walletNote: app.opensHomeOnly
      ? `${app.name}'s link opens Asset Oracle inside ${app.name}, but on the home page, not this page. Give the person both: webLink, which they copy and paste into ${app.name}'s browser to open this page with everything filled in, and the signLink, which opens ${app.name} if they need to get there first. Use walletApp "${app.name}" for every later link in this conversation, unless the person says they use another wallet.`
      : app.webLink
      ? `The signLink opens this page inside ${app.name}'s own browser (or its download page if it isn't installed). Use walletApp "${app.name}" for every later link in this conversation, unless the person says they use another wallet. If they are on a computer, give them webLink instead.`
      : `${app.name}'s link opens only when ${app.name} is installed, and some chat apps don't let it be tapped. Give the person both: the signLink to open ${app.name}, and webLink to copy into ${app.name}'s browser if the first doesn't open. Use walletApp "${app.name}" for every later link in this conversation, unless the person says they use another wallet.`,
  };
}
