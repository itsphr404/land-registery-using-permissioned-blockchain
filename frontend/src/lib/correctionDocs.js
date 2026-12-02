// Document corrections (Step 7). The court officer's browser encrypts the corrected document and wraps its key to
// each current owner's public key; the wrapped keys travel inside the public manifest (they are ciphertext, safe
// to publish). After the correction is applied, an owner unwraps their key, checks the document against the hash the
// court recorded on-chain, and re-issues access with the existing rotateDocument function.
//
// Everything here takes its dependencies (storage, keys) as arguments, so it can be tested without a browser.
import { decryptFile, encryptFile, fromHex, generateFileKey, sha256Bytes32, toHex, unwrapFileKey, wrapFileKey } from "./docCrypto.js";
import { buildManifest, manifestKeyFor, parseManifest } from "./manifest.js";

const hex = (bytes) => `0x${toHex(bytes)}`;

// owners: [{ address, publicKeyHex }]  (every current owner, each with a registered key)
// storage: { upload(bytes) -> cid, download(cid) -> bytes }
// current: { manifestBytes?: Uint8Array, fallbackMeta: { area, addr, size, cell } }
export async function prepareCorrectedDocument({ bytes, mime, owners, storage, current }) {
  if (!bytes || bytes.length === 0) throw new Error("Choose the corrected document first.");
  if (!owners || owners.length === 0) throw new Error("This parcel has no owners to receive the corrected document.");
  const missing = owners.filter((o) => !o.publicKeyHex || o.publicKeyHex === "0x");
  if (missing.length > 0) throw new Error("Every owner must register an encryption key before a document can be re-issued to them.");

  const newDocHash = await sha256Bytes32(bytes);
  const fileKey = await generateFileKey();
  const ciphertext = await encryptFile(bytes, fileKey);
  const docCid = await storage.upload(ciphertext, { kind: "ciphertext" });

  const keys = [];
  for (const owner of owners) keys.push({ address: owner.address, key: hex(await wrapFileKey(fileKey, owner.publicKeyHex)) });

  // Keep the parcel's area, address, size, map cell and location from its current manifest.
  let meta = { ...(current && current.fallbackMeta) };
  if (current && current.manifestBytes) {
    try {
      meta = { ...meta, ...parseManifest(current.manifestBytes).meta };
    } catch {
      // an unreadable old manifest just means we use the fallback details
    }
  }
  const manifest = buildManifest({
    area: meta.area, addr: meta.addr, size: meta.size, cell: meta.cell, lat: meta.lat, lng: meta.lng,
    docCid, mime: mime || "application/octet-stream", bytes: bytes.length, keys,
  });
  const newCid = await storage.upload(manifest, { kind: "manifest" });
  return { newCid, newDocHash, docCid };
}

// Called by an owner after a document correction was applied. Returns the arguments for rotateDocument, or throws a
// plain-English error. Nothing touches the chain here: the document is verified first.
//   plot: { cid (current manifest cid), docHash (court-recorded), owners: [{ addr }] }
//   ownerKeys: { [lowercase address]: "0x…" registered public key }
export async function claimCorrectedDocument({ plot, account, privateKey, storage, ownerKeys }) {
  if (!privateKey) throw new Error("Unlock your vault first.");
  const manifest = parseManifest(await storage.download(plot.cid));
  const wrapped = manifestKeyFor(manifest, account);
  if (!wrapped) throw new Error("The court's corrected document did not include a key for your wallet.");

  let fileKey;
  try {
    fileKey = await unwrapFileKey(fromHex(wrapped), privateKey);
  } catch {
    throw new Error("Your vault could not open the key. Make sure you unlocked the vault that matches your registered key.");
  }
  const ciphertext = await storage.download(manifest.doc.cid);
  let plain;
  try {
    plain = await decryptFile(ciphertext, fileKey);
  } catch {
    throw new Error("The corrected document could not be decrypted.");
  }
  const hash = await sha256Bytes32(plain);
  if (hash.toLowerCase() !== String(plot.docHash).toLowerCase()) {
    throw new Error("The corrected document does not match the hash the court recorded, so it was NOT re-issued.");
  }

  const grantees = [];
  const wrappedKeys = [];
  for (const owner of plot.owners) {
    const key = ownerKeys[owner.addr.toLowerCase()];
    if (!key || key === "0x") throw new Error(`Owner ${owner.addr} has no registered encryption key yet.`);
    grantees.push(owner.addr);
    wrappedKeys.push(await wrapFileKey(fileKey, key));
  }
  return { cid: manifest.doc.cid, grantees, wrappedKeys };
}

// After a document correction is applied, the keys on-chain still open the OLD file. Access is re-issued once the
// rotated ciphertext (what DocumentAccess serves) is the one the latest manifest points at. Only call this for a parcel
// whose latest version is a document correction.
export function needsReissue({ manifest, rotatedCid }) {
  return Boolean(manifest && manifest.doc && rotatedCid !== manifest.doc.cid);
}
