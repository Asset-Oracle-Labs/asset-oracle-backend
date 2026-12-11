import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { after, test } from "node:test";

const OWNER = "0x1111111111111111111111111111111111111111";
const USER = "0x4444444444444444444444444444444444444444";
const SITE = "https://admin.example.com";
const saved = { owner: process.env.ADMIN_WALLET_ADDRESS, frontend: process.env.FRONTEND_URL };
process.env.DATABASE_URL ??= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
process.env.ADMIN_WALLET_ADDRESS = OWNER;
process.env.FRONTEND_URL = `${SITE},https://other.example.com`;

const passkeys = await import("./adminPasskeys.js");
const { hashSessionToken } = await import("./walletAuth.js");
type PasskeyStore = import("./adminPasskeys.js").PasskeyStore;
type StoredPasskey = import("./adminPasskeys.js").StoredPasskey;
type StoredChallenge = import("./adminPasskeys.js").StoredChallenge;

after(() => {
  if (saved.owner === undefined) delete process.env.ADMIN_WALLET_ADDRESS;
  else process.env.ADMIN_WALLET_ADDRESS = saved.owner;
  if (saved.frontend === undefined) delete process.env.FRONTEND_URL;
  else process.env.FRONTEND_URL = saved.frontend;
});

// ---------------------------------------------------------------- an in-memory store

function memoryStore(sessions: Record<string, string>) {
  const verified = new Set<string>();
  const keys: StoredPasskey[] = [];
  const challenges = new Map<string, StoredChallenge>();
  const store: PasskeyStore = {
    async readSession(token, address) {
      return sessions[token] === address.toLowerCase() ? { passkeyVerified: verified.has(token) } : null;
    },
    async markSessionVerified(token, address) {
      if (sessions[token] !== address.toLowerCase()) return false;
      verified.add(token);
      return true;
    },
    async clearOtherSessionChecks(address, keepToken) {
      for (const [token, owner] of Object.entries(sessions)) if (owner === address.toLowerCase() && token !== keepToken) verified.delete(token);
    },
    async listPasskeys(address) { return keys.filter((key) => key.address === address.toLowerCase()); },
    async insertPasskey(passkey) {
      if (keys.some((key) => key.credentialId === passkey.credentialId)) return false;
      keys.push(passkey);
      return true;
    },
    async recordPasskeyUse(address, credentialId, counter) {
      const key = keys.find((item) => item.address === address.toLowerCase() && item.credentialId === credentialId);
      if (key) { key.counter = counter; key.lastUsedAt = new Date().toISOString(); }
    },
    async deletePasskeyKeepingOne(address, credentialId) {
      const mine = keys.filter((key) => key.address === address.toLowerCase());
      const index = keys.findIndex((key) => key.address === address.toLowerCase() && key.credentialId === credentialId);
      if (index < 0 || mine.length <= 1) return false;
      keys.splice(index, 1);
      return true;
    },
    async saveChallenge(challenge) { challenges.set(challenge.challenge, challenge); },
    async takeChallenge(challenge, address, sessionHash, purpose) {
      const found = challenges.get(challenge);
      if (!found || found.address !== address || found.sessionHash !== sessionHash || found.purpose !== purpose || found.expiresAt.getTime() <= Date.now()) return null;
      challenges.delete(challenge);
      return found;
    },
  };
  return { store, verified, keys, challenges };
}

// ---------------------------------------------------------------- a software authenticator (a pretend phone)

function cborHead(major: number, length: number): Buffer {
  if (length < 24) return Buffer.from([(major << 5) | length]);
  if (length < 256) return Buffer.from([(major << 5) | 24, length]);
  return Buffer.from([(major << 5) | 25, length >> 8, length & 0xff]);
}

function cbor(value: unknown): Buffer {
  if (typeof value === "number") return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
  if (typeof value === "string") { const text = Buffer.from(value, "utf8"); return Buffer.concat([cborHead(3, text.length), text]); }
  if (value instanceof Uint8Array) return Buffer.concat([cborHead(2, value.length), Buffer.from(value)]);
  if (value instanceof Map) {
    return Buffer.concat([cborHead(5, value.size), ...[...value].flatMap(([key, item]) => [cbor(key), cbor(item)])]);
  }
  throw new Error("unsupported CBOR value");
}

const b64 = (value: Uint8Array | string) => Buffer.from(value).toString("base64url");
const sha256 = (value: Uint8Array | string) => createHash("sha256").update(value).digest();

class Phone {
  readonly id = randomBytes(16);
  private readonly privateKey: KeyObject;
  private readonly publicKey: KeyObject;
  private counter = 0;
  constructor(private readonly origin = SITE, private readonly rpId = new URL(SITE).hostname) {
    ({ privateKey: this.privateKey, publicKey: this.publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" }));
  }

  register(challenge: string, options: { userVerified?: boolean } = {}) {
    const jwk = this.publicKey.export({ format: "jwk" }) as { x: string; y: string };
    const coseKey = cbor(new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, "base64url")], [-3, Buffer.from(jwk.y, "base64url")]]));
    const flags = 0x01 | (options.userVerified === false ? 0 : 0x04) | 0x40;
    const idLength = Buffer.from([this.id.length >> 8, this.id.length & 0xff]);
    const authData = Buffer.concat([sha256(this.rpId), Buffer.from([flags]), Buffer.alloc(4), Buffer.alloc(16), idLength, this.id, coseKey]);
    const attestationObject = cbor(new Map<string, unknown>([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]));
    const clientDataJSON = JSON.stringify({ type: "webauthn.create", challenge, origin: this.origin, crossOrigin: false });
    return {
      id: b64(this.id), rawId: b64(this.id), type: "public-key" as const, clientExtensionResults: {},
      response: { clientDataJSON: b64(clientDataJSON), attestationObject: b64(attestationObject), transports: ["internal"] as string[] },
    };
  }

  confirm(challenge: string) {
    this.counter += 1;
    const authData = Buffer.concat([sha256(this.rpId), Buffer.from([0x05]), Buffer.from([0, 0, 0, this.counter])]);
    const clientDataJSON = JSON.stringify({ type: "webauthn.get", challenge, origin: this.origin, crossOrigin: false });
    const signature = sign("sha256", Buffer.concat([authData, sha256(clientDataJSON)]), this.privateKey);
    return {
      id: b64(this.id), rawId: b64(this.id), type: "public-key" as const, clientExtensionResults: {},
      response: { clientDataJSON: b64(clientDataJSON), authenticatorData: b64(authData), signature: b64(signature) },
    };
  }
}

const env = (extra: Record<string, string> = {}) => ({ ...process.env, ...extra });

async function addDevice(store: PasskeyStore, token: string, phone: Phone, label = "Phone", origin = SITE) {
  const options = await passkeys.startPasskeyRegistration({ address: OWNER, token, origin, store, label, env: env() });
  return passkeys.finishPasskeyRegistration({ address: OWNER, token, origin, store, env: env(), response: phone.register(options.challenge) });
}

async function confirmWith(store: PasskeyStore, token: string, phone: Phone, origin = SITE) {
  const options = await passkeys.startPasskeyCheck({ address: OWNER, token, origin, store, env: env() });
  return passkeys.finishPasskeyCheck({ address: OWNER, token, origin, store, env: env(), response: phone.confirm(options.challenge) });
}

const rejectsWith = (status: number, pattern?: RegExp) => (error: unknown) => {
  assert.equal((error as { status?: number }).status, status, String(error));
  if (pattern) assert.match(String((error as Error).message), pattern);
  return true;
};

// ---------------------------------------------------------------- tests

test("the owner adds a first device with the wallet alone, then needs it for later devices", async () => {
  const { store, keys, verified } = memoryStore({ first: OWNER.toLowerCase(), later: OWNER.toLowerCase() });
  const before = await passkeys.getPasskeyStatus({ address: OWNER, token: "first", origin: SITE, store, env: env() });
  assert.equal(before.available, true);
  assert.equal(before.required, false);
  assert.equal(before.canAdd, true);

  const phone = new Phone();
  const status = await addDevice(store, "first", phone, "  My   phone <b>  ");
  assert.equal(status.required, true);
  assert.equal(status.sessionVerified, true, "adding a device needs the fingerprint, so this sign-in counts as checked");
  assert.equal(status.passkeys.length, 1);
  assert.equal(status.passkeys[0].label, "My phone b");
  assert.equal(keys[0].rpId, "admin.example.com");
  assert.equal(keys[0].address, OWNER.toLowerCase());

  // A second sign-in of the same wallet (for example a stolen wallet) can't add its own device.
  await assert.rejects(addDevice(store, "later", new Phone()), rejectsWith(403, /device you already added/));
  assert.equal(verified.has("later"), false);

  // Once it confirms with the existing device, it can add a backup.
  const confirmed = await confirmWith(store, "later", phone);
  assert.equal(confirmed.sessionVerified, true);
  const withBackup = await addDevice(store, "later", new Phone(), "Laptop");
  assert.equal(withBackup.passkeys.length, 2);
  assert.equal(withBackup.canRemove, true);
});

test("a check passes only with a registered device, on the same site, once per request", async () => {
  const { store } = memoryStore({ owner: OWNER.toLowerCase(), other: OWNER.toLowerCase() });
  const phone = new Phone();
  await addDevice(store, "owner", phone);

  // Another device that was never added is refused.
  await assert.rejects(confirmWith(store, "other", new Phone()), rejectsWith(400, /isn't one of your added devices/));

  // A device answering for another site address (a phishing copy of the page) is refused.
  const options = await passkeys.startPasskeyCheck({ address: OWNER, token: "other", origin: SITE, store, env: env() });
  const phishing = new Phone("https://evil.example.net", "admin.example.com");
  await assert.rejects(
    passkeys.finishPasskeyCheck({ address: OWNER, token: "other", origin: SITE, store, env: env(), response: phishing.confirm(options.challenge) }),
    rejectsWith(400),
  );

  // The real device passes, and the same answer can't be used twice.
  const fresh = await passkeys.startPasskeyCheck({ address: OWNER, token: "other", origin: SITE, store, env: env() });
  const answer = phone.confirm(fresh.challenge);
  const passed = await passkeys.finishPasskeyCheck({ address: OWNER, token: "other", origin: SITE, store, env: env(), response: answer });
  assert.equal(passed.sessionVerified, true);
  await assert.rejects(
    passkeys.finishPasskeyCheck({ address: OWNER, token: "other", origin: SITE, store, env: env(), response: answer }),
    rejectsWith(400, /expired/),
  );
});

test("a check started by one sign-in can't be finished by another", async () => {
  const { store, verified } = memoryStore({ owner: OWNER.toLowerCase(), thief: OWNER.toLowerCase() });
  const phone = new Phone();
  await addDevice(store, "owner", phone);
  const options = await passkeys.startPasskeyCheck({ address: OWNER, token: "owner", origin: SITE, store, env: env() });
  await assert.rejects(
    passkeys.finishPasskeyCheck({ address: OWNER, token: "thief", origin: SITE, store, env: env(), response: phone.confirm(options.challenge) }),
    rejectsWith(400, /expired/),
  );
  assert.equal(verified.has("thief"), false);
});

test("a device that skips the fingerprint or face is refused", async () => {
  const { store, keys } = memoryStore({ owner: OWNER.toLowerCase() });
  const options = await passkeys.startPasskeyRegistration({ address: OWNER, token: "owner", origin: SITE, store, env: env() });
  await assert.rejects(
    passkeys.finishPasskeyRegistration({ address: OWNER, token: "owner", origin: SITE, store, env: env(), response: new Phone().register(options.challenge, { userVerified: false }) }),
    rejectsWith(400),
  );
  assert.equal(keys.length, 0);
});

test("the last device can never be removed, and removing one makes other sign-ins confirm again", async () => {
  const { store, keys, verified } = memoryStore({ owner: OWNER.toLowerCase(), laptop: OWNER.toLowerCase() });
  const phone = new Phone();
  const laptop = new Phone();
  await addDevice(store, "owner", phone);
  await addDevice(store, "owner", laptop, "Laptop");
  await confirmWith(store, "laptop", laptop);
  assert.equal(verified.has("laptop"), true);

  const removed = await passkeys.removePasskey({ address: OWNER, token: "owner", origin: SITE, store, env: env(), credentialId: b64(laptop.id) });
  assert.equal(removed.passkeys.length, 1);
  assert.equal(verified.has("laptop"), false, "the laptop's sign-in must confirm again");
  assert.equal(verified.has("owner"), true);

  await assert.rejects(
    passkeys.removePasskey({ address: OWNER, token: "owner", origin: SITE, store, env: env(), credentialId: b64(phone.id) }),
    rejectsWith(409, /last one/),
  );
  assert.equal(keys.length, 1);
});

test("recovery: with the window open, the wallet alone can add a new device and remove a lost one", async () => {
  const { store } = memoryStore({ old: OWNER.toLowerCase(), recovery: OWNER.toLowerCase() });
  const lost = new Phone();
  await addDevice(store, "old", lost);

  // Closed: a new sign-in without the lost phone can do nothing.
  await assert.rejects(addDevice(store, "recovery", new Phone()), rejectsWith(403));

  const open = env({ ADMIN_PASSKEY_RECOVERY_UNTIL: new Date(Date.now() + 2 * 3_600_000).toISOString() });
  const replacement = new Phone();
  const options = await passkeys.startPasskeyRegistration({ address: OWNER, token: "recovery", origin: SITE, store, env: open });
  const added = await passkeys.finishPasskeyRegistration({ address: OWNER, token: "recovery", origin: SITE, store, env: open, response: replacement.register(options.challenge) });
  assert.equal(added.passkeys.length, 2);
  assert.ok(added.recoveryUntil);
  const status = await passkeys.removePasskey({ address: OWNER, token: "recovery", origin: SITE, store, env: open, credentialId: b64(lost.id) });
  assert.deepEqual(status.passkeys.map((item) => item.id), [b64(replacement.id)]);
});

test("ordinary wallets can't add a device, and an expired sign-in is told to sign in again", async () => {
  const { store } = memoryStore({ user: USER.toLowerCase() });
  const status = await passkeys.getPasskeyStatus({ address: USER, token: "user", origin: SITE, store, env: env() });
  assert.equal(status.available, false);
  assert.equal(status.canAdd, false);
  await assert.rejects(
    passkeys.startPasskeyRegistration({ address: USER, token: "user", origin: SITE, store, env: env() }),
    rejectsWith(403),
  );
  await assert.rejects(
    passkeys.getPasskeyStatus({ address: OWNER, token: "missing", origin: SITE, store, env: env() }),
    rejectsWith(401, /Wallet session expired/),
  );
});

test("devices are tied to the site address they were added on", async () => {
  const { store } = memoryStore({ owner: OWNER.toLowerCase(), other: OWNER.toLowerCase() });
  await addDevice(store, "owner", new Phone());
  await assert.rejects(
    passkeys.startPasskeyCheck({ address: OWNER, token: "other", origin: "https://other.example.com", store, env: env() }),
    rejectsWith(409, /admin\.example\.com/),
  );
  // A parent domain can be shared by every subdomain when ADMIN_PASSKEY_RP_ID names it.
  assert.deepEqual(passkeys.passkeyRelyingParty(SITE, { ...process.env, ADMIN_PASSKEY_RP_ID: "example.com" }), { rpId: "example.com", origin: SITE });
  assert.deepEqual(passkeys.passkeyRelyingParty(SITE, { ...process.env, ADMIN_PASSKEY_RP_ID: "unrelated.org" }), { rpId: "admin.example.com", origin: SITE });
});

test("each challenge is stored for this wallet and sign-in only", async () => {
  const { store, challenges } = memoryStore({ owner: OWNER.toLowerCase() });
  const options = await passkeys.startPasskeyRegistration({ address: OWNER, token: "owner", origin: SITE, store, env: env() });
  const saved = challenges.get(options.challenge);
  assert.equal(saved?.address, OWNER.toLowerCase());
  assert.equal(saved?.sessionHash, hashSessionToken("owner"));
  assert.equal(saved?.purpose, "register");
  assert.equal(options.authenticatorSelection?.userVerification, "required");
  assert.equal(options.rp.id, "admin.example.com");
});
