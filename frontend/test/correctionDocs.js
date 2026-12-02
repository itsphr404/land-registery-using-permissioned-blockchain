import test from "node:test";
import assert from "node:assert/strict";
import { createVault, decryptFile, fromHex, sha256Bytes32, toHex, unlockVault, unwrapFileKey, vaultPublicKeyBytes } from "../src/lib/docCrypto.js";
import { buildManifest, manifestKeyFor, parseManifest } from "../src/lib/manifest.js";
import { claimCorrectedDocument, needsReissue, prepareCorrectedDocument } from "../src/lib/correctionDocs.js";

const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";
const enc = new TextEncoder(), dec = new TextDecoder();

function memoryStorage() {
  const blobs = new Map();
  let n = 0;
  return {
    blobs,
    upload: async (bytes) => { const cid = `cid-${++n}`; blobs.set(cid, new Uint8Array(bytes)); return cid; },
    download: async (cid) => { if (!blobs.has(cid)) throw new Error(`no such cid ${cid}`); return new Uint8Array(blobs.get(cid)); },
  };
}
async function person(password) {
  const vault = await createVault(password);
  return { vault, privateKey: await unlockVault(vault, password), publicKeyHex: "0x" + toHex(vaultPublicKeyBytes(vault)) };
}
const oldManifest = () => buildManifest({ area: "Riverside", addr: "14 Market St", size: 450, cell: 2, lat: 39.0997, lng: -94.5786, docCid: "old-ciphertext", mime: "application/pdf", bytes: 10 });
const DEED = enc.encode("CORRECTED TITLE DEED, parcel 1, owners as per order 2026/118");

async function setup() {
  const alice = await person("alice password 1"), bob = await person("bob password 12345");
  const storage = memoryStorage();
  const owners = [{ address: A, publicKeyHex: alice.publicKeyHex }, { address: B, publicKeyHex: bob.publicKeyHex }];
  return { alice, bob, storage, owners };
}

test("prepare: encrypts the file, publishes only ciphertext, and gives every owner a key in the manifest", async () => {
  const { storage, owners } = await setup();
  const out = await prepareCorrectedDocument({ bytes: DEED, mime: "application/pdf", owners, storage, current: { manifestBytes: oldManifest(), fallbackMeta: {} } });
  assert.equal(out.newDocHash, await sha256Bytes32(DEED), "hash is of the plaintext deed");
  const cipher = storage.blobs.get(out.docCid);
  assert.ok(!dec.decode(cipher).includes("TITLE DEED"), "the stored file is encrypted");
  const manifest = parseManifest(storage.blobs.get(out.newCid));
  assert.equal(manifest.doc.cid, out.docCid);
  assert.equal(manifest.doc.bytes, DEED.length);
  assert.equal(manifest.doc.mime, "application/pdf");
  assert.ok(manifestKeyFor(manifest, A) && manifestKeyFor(manifest, B), "both owners have a key");
  assert.equal(manifestKeyFor(manifest, "0x" + "9".repeat(40)), null, "a stranger has none");
});

test("prepare: keeps the parcel's area, address, size, cell and location from its current manifest", async () => {
  const { storage, owners } = await setup();
  const out = await prepareCorrectedDocument({ bytes: DEED, mime: "application/pdf", owners, storage, current: { manifestBytes: oldManifest(), fallbackMeta: { area: "X", addr: "Y", size: 1, cell: 0 } } });
  const meta = parseManifest(storage.blobs.get(out.newCid)).meta;
  assert.deepEqual(meta, { area: "Riverside", addr: "14 Market St", size: 450, cell: 2, lat: 39.0997, lng: -94.5786 });
});

test("prepare: falls back to the details we know when the old manifest is missing or unreadable", async () => {
  const { storage, owners } = await setup();
  const fallbackMeta = { area: "Orchard", addr: "oz kansas city", size: 200, cell: 1 };
  for (const manifestBytes of [undefined, enc.encode("not json")]) {
    const out = await prepareCorrectedDocument({ bytes: DEED, mime: "text/plain", owners, storage, current: { manifestBytes, fallbackMeta } });
    assert.deepEqual(parseManifest(storage.blobs.get(out.newCid)).meta, fallbackMeta);
  }
});

test("prepare: refuses empty input, no owners, or an owner without a key", async () => {
  const { storage, owners } = await setup();
  const cur = { fallbackMeta: { area: "a", addr: "b", size: 1, cell: 0 } };
  await assert.rejects(() => prepareCorrectedDocument({ bytes: new Uint8Array(0), owners, storage, current: cur }), /Choose the corrected document/);
  await assert.rejects(() => prepareCorrectedDocument({ bytes: DEED, owners: [], storage, current: cur }), /no owners/);
  await assert.rejects(() => prepareCorrectedDocument({ bytes: DEED, owners: [{ address: A, publicKeyHex: "0x" }], storage, current: cur }), /register an encryption key/);
  assert.equal(storage.blobs.size, 0, "nothing was uploaded when it refused");
});

test("claim: an owner verifies the file against the court's hash and gets arguments that open it for every owner", async () => {
  const { alice, bob, storage, owners } = await setup();
  const out = await prepareCorrectedDocument({ bytes: DEED, mime: "application/pdf", owners, storage, current: { manifestBytes: oldManifest(), fallbackMeta: {} } });
  const plot = { cid: out.newCid, docHash: out.newDocHash, owners: [{ addr: A }, { addr: B }] };
  const ownerKeys = { [A.toLowerCase()]: alice.publicKeyHex, [B.toLowerCase()]: bob.publicKeyHex };
  const claim = await claimCorrectedDocument({ plot, account: A, privateKey: alice.privateKey, storage, ownerKeys });
  assert.equal(claim.cid, out.docCid);
  assert.deepEqual(claim.grantees, [A, B]);
  // each owner can unwrap THEIR key from the result and open the real document
  for (const [i, who] of [alice, bob].entries()) {
    const fileKey = await unwrapFileKey(claim.wrappedKeys[i], who.privateKey);
    const plain = await decryptFile(storage.blobs.get(claim.cid), fileKey);
    assert.equal(dec.decode(plain), dec.decode(DEED));
  }
});

test("claim: the other owner can claim too", async () => {
  const { alice, bob, storage, owners } = await setup();
  const out = await prepareCorrectedDocument({ bytes: DEED, mime: "text/plain", owners, storage, current: { fallbackMeta: { area: "a", addr: "b", size: 1, cell: 0 } } });
  const plot = { cid: out.newCid, docHash: out.newDocHash, owners: [{ addr: A }, { addr: B }] };
  const ownerKeys = { [A.toLowerCase()]: alice.publicKeyHex, [B.toLowerCase()]: bob.publicKeyHex };
  const claim = await claimCorrectedDocument({ plot, account: B, privateKey: bob.privateKey, storage, ownerKeys });
  assert.deepEqual(claim.grantees, [A, B]);
});

test("claim REFUSES if the document does not match the hash the court recorded (tampered or swapped)", async () => {
  const { alice, bob, storage, owners } = await setup();
  const out = await prepareCorrectedDocument({ bytes: DEED, mime: "text/plain", owners, storage, current: { fallbackMeta: { area: "a", addr: "b", size: 1, cell: 0 } } });
  const ownerKeys = { [A.toLowerCase()]: alice.publicKeyHex, [B.toLowerCase()]: bob.publicKeyHex };
  const wrongHash = await sha256Bytes32(enc.encode("a different deed"));
  const plot = { cid: out.newCid, docHash: wrongHash, owners: [{ addr: A }, { addr: B }] };
  await assert.rejects(() => claimCorrectedDocument({ plot, account: A, privateKey: alice.privateKey, storage, ownerKeys }), /does not match the hash the court recorded/);
});

test("claim: a tampered ciphertext cannot be decrypted", async () => {
  const { alice, bob, storage, owners } = await setup();
  const out = await prepareCorrectedDocument({ bytes: DEED, mime: "text/plain", owners, storage, current: { fallbackMeta: { area: "a", addr: "b", size: 1, cell: 0 } } });
  const bad = new Uint8Array(storage.blobs.get(out.docCid)); bad[bad.length - 3] ^= 0xff; storage.blobs.set(out.docCid, bad);
  const ownerKeys = { [A.toLowerCase()]: alice.publicKeyHex, [B.toLowerCase()]: bob.publicKeyHex };
  await assert.rejects(() => claimCorrectedDocument({ plot: { cid: out.newCid, docHash: out.newDocHash, owners: [{ addr: A }] }, account: A, privateKey: alice.privateKey, storage, ownerKeys }), /could not be decrypted/);
});

test("claim: the wrong vault, a locked vault, a stranger and an owner without a key are all refused with clear messages", async () => {
  const { alice, bob, storage, owners } = await setup();
  const out = await prepareCorrectedDocument({ bytes: DEED, mime: "text/plain", owners, storage, current: { fallbackMeta: { area: "a", addr: "b", size: 1, cell: 0 } } });
  const plot = { cid: out.newCid, docHash: out.newDocHash, owners: [{ addr: A }, { addr: B }] };
  const ownerKeys = { [A.toLowerCase()]: alice.publicKeyHex, [B.toLowerCase()]: bob.publicKeyHex };
  await assert.rejects(() => claimCorrectedDocument({ plot, account: A, privateKey: bob.privateKey, storage, ownerKeys }), /could not open the key/);
  await assert.rejects(() => claimCorrectedDocument({ plot, account: A, privateKey: null, storage, ownerKeys }), /Unlock your vault/);
  await assert.rejects(() => claimCorrectedDocument({ plot, account: "0x" + "9".repeat(40), privateKey: alice.privateKey, storage, ownerKeys }), /did not include a key for your wallet/);
  await assert.rejects(() => claimCorrectedDocument({ plot, account: A, privateKey: alice.privateKey, storage, ownerKeys: { [A.toLowerCase()]: alice.publicKeyHex } }), /has no registered encryption key/);
});

test("needsReissue: true until the rotated ciphertext is the one the manifest points at", () => {
  const manifest = { doc: { cid: "new-cipher" } };
  assert.equal(needsReissue({ manifest, rotatedCid: "" }), true, "never rotated: keys still open the old file");
  assert.equal(needsReissue({ manifest, rotatedCid: "old-cipher" }), true);
  assert.equal(needsReissue({ manifest, rotatedCid: "new-cipher" }), false);
  assert.equal(needsReissue({ manifest: null, rotatedCid: "" }), false);
});

test("manifest keys: round trip, bad entries are dropped, and no keys means byte-identical output to before", () => {
  const base = { area: "a", addr: "b", size: 1, cell: 0, docCid: "c", mime: "m", bytes: 1 };
  assert.deepEqual(buildManifest(base), buildManifest({ ...base, keys: [] }));
  assert.deepEqual(buildManifest(base), buildManifest({ ...base, keys: undefined }));
  const good = { address: A, key: "0x" + "ab".repeat(256) };
  const m = parseManifest(buildManifest({ ...base, keys: [good, { address: "nope", key: "0x12" }, { address: B, key: "12" }, { address: B, key: "0x" }, null, { address: B, key: "0x" + "ab".repeat(1025) }] }));
  assert.deepEqual(m.keys, [good], "only the valid entry survives");
  assert.equal(manifestKeyFor(m, A.toUpperCase().replace("0X", "0x")), good.key, "address match is case-insensitive");
  assert.equal(manifestKeyFor({}, A), null);
  assert.equal(manifestKeyFor(null, A), null);
});
