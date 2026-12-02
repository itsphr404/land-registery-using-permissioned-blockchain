# Step 7: what "court correction" means in your project

## 1. The problem it solves

Your registry is **append-only**: every change to a parcel adds a new version and old versions are never edited. That is what makes it trustworthy. But real records contain mistakes:

- the wrong person was typed in as an owner, or the shares are wrong;
- the uploaded deed is the wrong file;
- a parcel was submitted by mistake (a duplicate, a fraud attempt, a "leftover parcel" after a split) and should not exist.

Without a correction path, a mistake would be permanent, or you would need a back door ("an admin can edit anything"). A back door is exactly what threat **A8, override abuse** is about: one corrupt official rewriting who owns land.

So Step 7 builds a **controlled override**: a court can fix the record, but only through a process that no single person can bend, and that leaves the old record visible forever.

## 2. Who does what

| Actor | Power | What they cannot do |
|---|---|---|
| **Court official** (`COURT_ROLE`) | Proposes a correction and must give the **hash of the court order**. Can cancel their own proposal. | Cannot approve their own proposal. Cannot execute early. Cannot propose for a parcel they own or would receive. |
| **Registrar** (`REGISTRAR_ROLE`) | Approves a correction. Can cancel any open one (a veto). | Cannot propose. Cannot approve twice. Cannot approve if they own or would own the parcel. |
| **Anyone** | Applies a correction once it is approved and the waiting period is over. Can mark an unapproved proposal as expired. | Nothing else. |
| **Owner** | After a *document* correction, re-issues access to the new document with the existing `rotateDocument`. | Cannot change the court's result: the new file must match the hash the court recorded. |
| **CorrectionManager contract** | The only account allowed to freeze a parcel and apply a correction in `LandRegistry` (it holds `CORRECTION_MANAGER_ROLE`). | It enforces the rules; it cannot skip them. |

Roles are already mutually exclusive (one wallet cannot be both court and registrar), so "court proposes + registrar approves" really is two different people.

## 3. The three kinds of correction

1. **Owners or shares**: replace the owner list. Validated with the same rules as a new submission (shares add up to 100, no duplicates, max 10 owners). The surveyor of record cannot be made an owner.
2. **Document**: replace the recorded document hash and CID. The court officer's browser encrypts the corrected file, wraps its key for every current owner, and the wrapped keys travel inside the public manifest (they are ciphertext, safe to publish).
3. **Void**: end a mistaken parcel. A new `Voided` status is added **last** in the enum, so existing status numbers do not change. The parcel and all its history stay on-chain; nothing more can be done with it. This is the fix for your leftover-parcel problem.

## 4. The life of a correction

```
Court proposes (order hash) ──► parcel FROZEN
        │
        ▼
Registrar approves (needs N different registrars; deadline 7 days)
        │                              └── not approved in time ──► anyone: expire ──► unfrozen
        ▼
Timelock runs (120 s locally, 600 s on Sepolia, 24–48 h in a real system)
        │            └── proposer or any registrar can cancel at any time ──► unfrozen
        ▼
Anyone executes ──► NEW version appended (reason = Correction), consents reset, parcel unfrozen
```

Checks worth knowing:

- Only **one open correction per parcel**.
- It works on parcels that are Submitted, SurveyVerified or Registered, **not** UnderSale (a sale in progress must finish or be cancelled first) and not Voided.
- At execution time the proposer must **still** be a court official and every approver **still** a registrar. If a key was revoked in between, the correction cannot run.
- Execution changes state **before** calling the registry (reentrancy-safe).
- A proposal can never freeze a parcel forever: it either gets its approvals, is cancelled, or anyone can expire it after 7 days.

## 5. What the freeze does

While a correction is pending, `LandRegistry.frozen[parcelId]` is true. That blocks survey verification, registrar approval, sale consent, and listing for sale. **`TitleEscrow` needs no code change**: `listParcel` calls `lockForSale`, and `lockForSale` refuses a frozen parcel. Your spec said TitleEscrow changes; the effect is achieved in the registry, which is the single place every path goes through.

## 6. What the document correction does to keys

The keys on-chain still open the OLD file. After a document correction is applied, an owner opens **Corrections → Your corrected documents**. Their vault unwraps the key from the manifest, decrypts the new file, and checks its SHA-256 against the hash the court recorded. Only if it matches does it call `rotateDocument` to grant access to every owner. If it does not match, nothing is sent.

## 7. How this answers threat A8

| Attack | Why it fails |
|---|---|
| A lone official forces a correction | Needs a court proposer **and** registrar approval(s). |
| Rushing it | Execution before the delay reverts. |
| A non-court wallet proposes | `NotCourt`. |
| One registrar approves "twice" to look like two | `AlreadyApproved`. |
| Sell the parcel while it is being corrected | Frozen; `lockForSale` refuses. |
| Correction with no legal basis | `MissingOrderHash` (zero hash refused). |
| Rewriting history | Corrections only append; versions 0..n stay readable. |
| An official benefits from their own correction | Conflict-of-interest checks at propose and approve. |

## 8. What was already done in your four zips (kept as is)

- **Zip 1**: `CorrectionManager.sol`, the `LandRegistry` / `RoleManager` / interfaces changes, and 47 contract tests.
- **Zip 2**: deploy scripts (`deployAll`, `deployPilot`, `deploy`, `deploy-sepolia`, `checkDeployment`) and 10 deployment tests.
- **Zip 3**: frontend helpers (`corrections.js`, `correctionDocs.js`, manifest keys, error messages, contracts wiring) and 25 tests.
- **Zip 4**: the Corrections page, hooks, actions, styles, and the `useParcels` / `PlotCard` / `App` changes.

## 9. What this final package adds

1. **Integration**: all four zips applied to your real repo layout (the zips were flat; this puts every file in its correct folder) with the full test suites passing.
2. **Audit trail**: the Audit tab now includes `CorrectionManager` events (proposed, approved, executed, cancelled, expired); applied corrections are highlighted as security events.
3. **Time-bomb fix** (the screenshot): see `LOG_READER_FIX.md`.
4. **Globe colours**: see section below.
5. **Stale test fixed**: `test/deployPilot.js` still described a 5.5M gas limit although `deployPilot.js` now uses 8M. It passed only because the 0.05 ETH floor hides the difference.
6. **Docs/env**: Step 7 section in `DOCUMENTATION.md`, A8 marked implemented, README note, `.env.example` variables.

## 10. Globe look

The "dull" look had two causes: the space behind the globe was flat near-black, and the OpenStreetMap tiles are pale. The fix is all in `maplibreLoader.js` (one `GLOBE_THEME` object) and `globe.css`:

- MapLibre's globe has a built-in physically based **atmosphere** (blue glow at the edge). It is **off unless `setSky` is called**; it is now on.
- `sky-color` paints the space behind the globe, now deep navy with a lighter horizon.
- A CSS starfield and navy gradient shows while loading.
- Saturation and contrast on the tile layer are raised slightly, so oceans are a richer blue.

I could not render WebGL in my environment, so I checked that the property names exist in your installed `maplibre-gl 6.17.0` but I have not seen the result. If you want it stronger or softer, change only the numbers in `GLOBE_THEME`. For a truly photographic look, set `VITE_MAP_TILE_URL` and `VITE_MAP_ATTRIBUTION` to a satellite tile provider (check its terms of use first).

## 11. Known limits (honest list)

- `CORRECTION_MANAGER_ROLE` is granted by the admin. A malicious admin key could grant it to a wallet they control. Your deploy scripts only grant it to the CorrectionManager contract. For a real system, use a multisig admin or renounce it after setup. An optional hardening (refuse to grant that role to a non-contract) is in the agent prompts.
- After an owners/shares correction, a removed owner may still hold an old wrapped document key until an owner rotates the document. Sales have the same limitation today.
- The current Sepolia deployment has **no court officials** (`courts: []`) and no CorrectionManager. Step 7 needs a fresh deployment with `PILOT_COURTS` set.
