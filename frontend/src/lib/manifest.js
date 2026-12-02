import normalizeLoc from "./geo.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const WRAPPED_KEY = /^0x(?:[0-9a-fA-F]{2}){1,1024}$/;

// Wrapped file keys that travel inside a manifest (document corrections only). Each is the file key encrypted
// with one owner's public key, so publishing them reveals nothing; only that owner can open theirs.
function cleanKeys(keys) {
    if (!Array.isArray(keys)) return [];
    return keys
        .filter((entry) => entry && ADDRESS.test(String(entry.address)) && WRAPPED_KEY.test(String(entry.key)))
        .map((entry) => ({ address: entry.address, key: entry.key }));
}

export function buildManifest({ area, addr, size, cell, lat, lng, docCid, mime, bytes, keys }) {
    const loc = normalizeLoc(lat, lng);
    const meta = loc
        ? { area, addr, size, cell, lat: loc.lat, lng: loc.lng }
        : { area, addr, size, cell };
    const manifest = {
        v: 1,
        meta,
        doc: { cid: docCid, alg: "AES-256-GCM", mime, bytes }
    };
    const wrapped = cleanKeys(keys);
    if (wrapped.length > 0) manifest.keys = wrapped;
    return encoder.encode(JSON.stringify(manifest));
}

// The wrapped key a manifest holds for this address, or null.
export function manifestKeyFor(manifest, address) {
    const wanted = String(address || "").toLowerCase();
    const entry = cleanKeys(manifest && manifest.keys).find((item) => item.address.toLowerCase() === wanted);
    return entry ? entry.key : null;
}

export function parseManifest(bytes) {
    try {
        const value = JSON.parse(decoder.decode(bytes));
        if (
            !value || value.v !== 1 ||
            !value.meta || typeof value.meta !== "object" ||
            typeof value.meta.area !== "string" ||
            typeof value.meta.addr !== "string" ||
            typeof value.meta.size !== "number" ||
            (typeof value.meta.cell !== "string" && typeof value.meta.cell !== "number") ||
            !value.doc || typeof value.doc !== "object" ||
            typeof value.doc.cid !== "string" ||
            value.doc.alg !== "AES-256-GCM" ||
            typeof value.doc.mime !== "string" ||
            typeof value.doc.bytes !== "number"
        ) {
            throw new Error("invalid manifest");
        }
        return value;
    } catch {
        throw new Error("invalid manifest");
    }
}
