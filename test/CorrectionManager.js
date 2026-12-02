const { loadFixture } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

// Step 7: legal corrections. Covers threat A8 (override abuse): no single official can rewrite the record.
const KIND = { OwnersShares: 0, Document: 1, Void: 2 };
const STATUS = { None: 0, Submitted: 1, SurveyVerified: 2, Registered: 3, UnderSale: 4, Voided: 5 };
const REASON = { Initial: 0, Sale: 1, Correction: 2 };
const DELAY = 3600; // one hour
const DAY = 24 * 3600;
const DOC = ethers.id("original deed");
const NEW_DOC = ethers.id("corrected deed");
const ORDER = ethers.id("court order 2026/118");

describe("CorrectionManager (Step 7: legal corrections)", function () {
    async function fixture() {
        const [admin, registrar, registrar2, surveyor, court, court2, alice, bob, carol, dave, buyer, outsider] =
            await ethers.getSigners();

        const roleManager = await (await ethers.getContractFactory("RoleManager")).deploy(admin.address);
        const grant = async (role, who) => roleManager.connect(admin).grantRole(await roleManager[role](), who.address);
        await grant("REGISTRAR_ROLE", registrar);
        await grant("REGISTRAR_ROLE", registrar2);
        await grant("SURVEYOR_ROLE", surveyor);
        await grant("COURT_ROLE", court);
        await grant("COURT_ROLE", court2);

        const landRegistry = await (await ethers.getContractFactory("LandRegistry")).deploy(roleManager);
        const titleEscrow = await (await ethers.getContractFactory("TitleEscrow")).deploy(roleManager, landRegistry);
        const documentAccess = await (await ethers.getContractFactory("DocumentAccess")).deploy(landRegistry);
        await roleManager.connect(admin).grantRole(await roleManager.ESCROW_ROLE(), await titleEscrow.getAddress());

        const Corrections = await ethers.getContractFactory("CorrectionManager");
        const corrections = await Corrections.deploy(roleManager, landRegistry, 1, DELAY);
        await roleManager
            .connect(admin)
            .grantRole(await roleManager.CORRECTION_MANAGER_ROLE(), await corrections.getAddress());

        const input = (parcelId, kind, over = {}) => ({
            parcelId,
            kind,
            orderHash: ORDER,
            newOwners: [],
            newShares: [],
            newDocHash: ethers.ZeroHash,
            newCid: "",
            ...over,
        });

        // submit -> survey -> registrar approval, optionally stopping early
        async function parcel({ owners = [alice], shares = [100], upTo = "Registered" } = {}) {
            const id = await landRegistry.connect(owners[0]).submitParcel.staticCall(owners.map((o) => o.address), shares, DOC, "cid-0");
            await landRegistry.connect(owners[0]).submitParcel(owners.map((o) => o.address), shares, DOC, "cid-0");
            if (upTo === "Submitted") return id;
            await landRegistry.connect(surveyor).verifySurvey(id);
            if (upTo === "SurveyVerified") return id;
            await landRegistry.connect(registrar).approveRegistration(id);
            return id;
        }

        // the full happy path: propose, approve, wait, execute
        async function runCorrection(parcelId, kind, over = {}) {
            await corrections.connect(court).propose(input(parcelId, kind, over));
            const id = await corrections.proposalCount();
            await corrections.connect(registrar).approve(id);
            await time.increase(DELAY);
            await corrections.connect(outsider).execute(id);
            return id;
        }

        return {
            admin, registrar, registrar2, surveyor, court, court2, alice, bob, carol, dave, buyer, outsider,
            roleManager, landRegistry, titleEscrow, documentAccess, corrections, input, parcel, runCorrection,
        };
    }

    // ------------------------------------------------------------------ setup
    describe("setup and permissions", function () {
        it("refuses a bad configuration", async function () {
            const { roleManager, landRegistry } = await loadFixture(fixture);
            const C = await ethers.getContractFactory("CorrectionManager");
            await expect(C.deploy(ethers.ZeroAddress, landRegistry, 1, DELAY)).to.be.revertedWithCustomError(C, "ZeroAddress");
            await expect(C.deploy(roleManager, ethers.ZeroAddress, 1, DELAY)).to.be.revertedWithCustomError(C, "ZeroAddress");
            await expect(C.deploy(roleManager, landRegistry, 0, DELAY)).to.be.revertedWithCustomError(C, "InvalidConfig");
            await expect(C.deploy(roleManager, landRegistry, 6, DELAY)).to.be.revertedWithCustomError(C, "InvalidConfig");
            await expect(C.deploy(roleManager, landRegistry, 1, 59)).to.be.revertedWithCustomError(C, "InvalidConfig");
            await expect(C.deploy(roleManager, landRegistry, 1, 30 * DAY + 1)).to.be.revertedWithCustomError(C, "InvalidConfig");
            // the limits themselves are allowed
            await C.deploy(roleManager, landRegistry, 5, 60);
            await C.deploy(roleManager, landRegistry, 1, 30 * DAY);
        });

        it("exposes its settings", async function () {
            const { corrections, roleManager, landRegistry } = await loadFixture(fixture);
            expect(await corrections.approvalsRequired()).to.equal(1);
            expect(await corrections.delay()).to.equal(DELAY);
            expect(await corrections.roleManager()).to.equal(await roleManager.getAddress());
            expect(await corrections.registry()).to.equal(await landRegistry.getAddress());
            expect(await corrections.APPROVAL_WINDOW()).to.equal(7 * DAY);
        });

        it("CORRECTION_MANAGER_ROLE is held by the manager contract only", async function () {
            const { roleManager, corrections, admin, court, registrar } = await loadFixture(fixture);
            expect(await roleManager.isCorrectionManager(await corrections.getAddress())).to.equal(true);
            for (const who of [admin, court, registrar]) expect(await roleManager.isCorrectionManager(who.address)).to.equal(false);
        });

        it("nobody but the manager can freeze, unfreeze or apply: not the admin, the court, a registrar or an owner", async function () {
            const { landRegistry, parcel, admin, court, registrar, alice, outsider } = await loadFixture(fixture);
            const id = await parcel();
            for (const who of [admin, court, registrar, alice, outsider]) {
                const r = landRegistry.connect(who);
                await expect(r.freezeParcel(id)).to.be.revertedWithCustomError(landRegistry, "NotCorrectionManager");
                await expect(r.unfreezeParcel(id)).to.be.revertedWithCustomError(landRegistry, "NotCorrectionManager");
                await expect(r.applyCorrection(id, KIND.Void, [], [], ethers.ZeroHash, "")).to.be.revertedWithCustomError(landRegistry, "NotCorrectionManager");
            }
        });
    });

    // ---------------------------------------------------------------- propose
    describe("proposing", function () {
        it("only a court official can propose (not a registrar, surveyor, owner, admin or outsider)", async function () {
            const { corrections, input, parcel, registrar, surveyor, alice, admin, outsider } = await loadFixture(fixture);
            const id = await parcel();
            for (const who of [registrar, surveyor, alice, admin, outsider]) {
                await expect(corrections.connect(who).propose(input(id, KIND.Void))).to.be.revertedWithCustomError(corrections, "NotCourt");
            }
            expect(await corrections.proposalCount()).to.equal(0);
        });

        it("rejects a proposal with no court order hash", async function () {
            const { corrections, input, parcel, court } = await loadFixture(fixture);
            const id = await parcel();
            await expect(corrections.connect(court).propose(input(id, KIND.Void, { orderHash: ethers.ZeroHash })))
                .to.be.revertedWithCustomError(corrections, "MissingOrderHash");
        });

        it("records the proposal, freezes the parcel and emits an event", async function () {
            const { corrections, landRegistry, input, parcel, court } = await loadFixture(fixture);
            const id = await parcel();
            await expect(corrections.connect(court).propose(input(id, KIND.Void)))
                .to.emit(corrections, "CorrectionProposed").withArgs(1, id, KIND.Void, court.address, ORDER)
                .and.to.emit(landRegistry, "ParcelFrozen").withArgs(id);
            const p = await corrections.getProposal(1);
            expect(p.parcelId).to.equal(id);
            expect(p.kind).to.equal(KIND.Void);
            expect(p.state).to.equal(1); // Proposed
            expect(p.proposer).to.equal(court.address);
            expect(p.orderHash).to.equal(ORDER);
            expect(p.executableAt).to.equal(0);
            expect(p.approvers.length).to.equal(0);
            expect(p.approvalDeadline - p.proposedAt).to.equal(7n * BigInt(DAY));
            expect(await corrections.activeProposal(id)).to.equal(1);
            expect(await landRegistry.frozen(id)).to.equal(true);
        });

        it("allows only one open correction per parcel", async function () {
            const { corrections, input, parcel, court, court2 } = await loadFixture(fixture);
            const id = await parcel();
            await corrections.connect(court).propose(input(id, KIND.Void));
            await expect(corrections.connect(court2).propose(input(id, KIND.Void)))
                .to.be.revertedWithCustomError(corrections, "ProposalAlreadyOpen").withArgs(id, 1);
        });

        it("works on Submitted, SurveyVerified and Registered parcels", async function () {
            const { corrections, input, parcel, court } = await loadFixture(fixture);
            for (const upTo of ["Submitted", "SurveyVerified", "Registered"]) {
                const id = await parcel({ upTo });
                await corrections.connect(court).propose(input(id, KIND.Void));
            }
            expect(await corrections.proposalCount()).to.equal(3);
        });

        it("refuses unknown, on-sale and voided parcels", async function () {
            const { corrections, landRegistry, titleEscrow, input, parcel, runCorrection, court, alice } = await loadFixture(fixture);
            await expect(corrections.connect(court).propose(input(99, KIND.Void))).to.be.revertedWithCustomError(corrections, "ParcelNotCorrectable").withArgs(STATUS.None);

            const onSale = await parcel();
            await landRegistry.connect(alice).consentToSale(onSale);
            await titleEscrow.connect(alice).listParcel(onSale, ethers.parseEther("1"));
            await expect(corrections.connect(court).propose(input(onSale, KIND.Void))).to.be.revertedWithCustomError(corrections, "ParcelNotCorrectable").withArgs(STATUS.UnderSale);

            const voided = await parcel();
            await runCorrection(voided, KIND.Void);
            await expect(corrections.connect(court).propose(input(voided, KIND.Void))).to.be.revertedWithCustomError(corrections, "ParcelNotCorrectable").withArgs(STATUS.Voided);
        });

        it("rejects an invalid kind", async function () {
            const { corrections, input, parcel, court } = await loadFixture(fixture);
            const id = await parcel();
            await expect(corrections.connect(court).propose(input(id, 3))).to.be.reverted;
        });

        it("validates an ownership correction with the same rules as submitting a parcel", async function () {
            const { corrections, landRegistry, input, parcel, court, alice, bob, carol } = await loadFixture(fixture);
            const id = await parcel();
            const own = (newOwners, newShares) => input(id, KIND.OwnersShares, { newOwners, newShares });
            const a = alice.address, b = bob.address, c = carol.address;
            const e = (x) => expect(corrections.connect(court).propose(own(...x))).to.be.revertedWithCustomError(landRegistry, "");
            await expect(corrections.connect(court).propose(own([a, b], [60, 30]))).to.be.revertedWithCustomError(landRegistry, "SharesMustSumTo100");
            await expect(corrections.connect(court).propose(own([a, a], [50, 50]))).to.be.revertedWithCustomError(landRegistry, "DuplicateOwner");
            await expect(corrections.connect(court).propose(own([ethers.ZeroAddress, b], [50, 50]))).to.be.revertedWithCustomError(landRegistry, "ZeroAddress");
            await expect(corrections.connect(court).propose(own([a, b], [100, 0]))).to.be.revertedWithCustomError(landRegistry, "ZeroShare");
            await expect(corrections.connect(court).propose(own([a, b], [100]))).to.be.revertedWithCustomError(landRegistry, "LengthMismatch");
            await expect(corrections.connect(court).propose(own([], []))).to.be.revertedWithCustomError(landRegistry, "NoOwners");
            const eleven = Array.from({ length: 11 }, (_, i) => ethers.Wallet.createRandom().address);
            await expect(corrections.connect(court).propose(own(eleven, eleven.map(() => 1)))).to.be.revertedWithCustomError(landRegistry, "TooManyOwners");
            // none of the refused proposals froze the parcel
            expect(await landRegistry.frozen(id)).to.equal(false);
            // and a valid one passes
            await corrections.connect(court).propose(own([b, c], [70, 30]));
        });

        it("rejects payload that does not belong to the kind", async function () {
            const { corrections, input, parcel, court, bob } = await loadFixture(fixture);
            const id = await parcel();
            const eq = (over, k) => expect(corrections.connect(court).propose(input(id, k, over)));
            await eq({ newDocHash: NEW_DOC }, KIND.OwnersShares).to.be.revertedWithCustomError(corrections, "UnexpectedPayload");
            await eq({ newOwners: [bob.address], newShares: [100], newDocHash: NEW_DOC, newCid: "x" }, KIND.Document).to.be.revertedWithCustomError(corrections, "UnexpectedPayload");
            await eq({ newDocHash: NEW_DOC }, KIND.Void).to.be.revertedWithCustomError(corrections, "UnexpectedPayload");
            await eq({ newCid: "x" }, KIND.Void).to.be.revertedWithCustomError(corrections, "UnexpectedPayload");
            await eq({ newOwners: [bob.address], newShares: [100] }, KIND.Void).to.be.revertedWithCustomError(corrections, "UnexpectedPayload");
        });

        it("a document correction needs both the new hash and the new CID", async function () {
            const { corrections, input, parcel, court } = await loadFixture(fixture);
            const id = await parcel();
            await expect(corrections.connect(court).propose(input(id, KIND.Document, { newCid: "cid-1" }))).to.be.revertedWithCustomError(corrections, "EmptyDocHash");
            await expect(corrections.connect(court).propose(input(id, KIND.Document, { newDocHash: NEW_DOC }))).to.be.revertedWithCustomError(corrections, "EmptyCid");
        });

        it("refuses a proposal where the court official would benefit (is an owner, or a new owner)", async function () {
            const { corrections, input, parcel, court, court2, bob } = await loadFixture(fixture);
            const ownedByCourt = await parcel({ owners: [court2] });
            await expect(corrections.connect(court2).propose(input(ownedByCourt, KIND.Void)))
                .to.be.revertedWithCustomError(corrections, "ConflictOfInterest").withArgs(court2.address);
            const other = await parcel();
            await expect(corrections.connect(court).propose(input(other, KIND.OwnersShares, { newOwners: [bob.address, court.address], newShares: [50, 50] })))
                .to.be.revertedWithCustomError(corrections, "ConflictOfInterest").withArgs(court.address);
        });

        it("refuses to make the surveyor of record an owner (at proposal time, so nothing is frozen)", async function () {
            const { corrections, landRegistry, input, parcel, court, surveyor, bob } = await loadFixture(fixture);
            const id = await parcel();
            await expect(corrections.connect(court).propose(input(id, KIND.OwnersShares, { newOwners: [bob.address, surveyor.address], newShares: [50, 50] })))
                .to.be.revertedWithCustomError(corrections, "ConflictOfInterest").withArgs(surveyor.address);
            expect(await landRegistry.frozen(id)).to.equal(false);
        });
    });

    // ---------------------------------------------------------------- approve
    describe("approving", function () {
        async function proposed(f, kind = KIND.Void, over = {}) {
            const id = await f.parcel();
            await f.corrections.connect(f.court).propose(f.input(id, kind, over));
            return { parcelId: id, pid: await f.corrections.proposalCount() };
        }

        it("only a registrar can approve (not the court, the owner, the admin or an outsider)", async function () {
            const f = await loadFixture(fixture);
            const { pid } = await proposed(f);
            for (const who of [f.court, f.court2, f.alice, f.admin, f.outsider, f.surveyor]) {
                await expect(f.corrections.connect(who).approve(pid)).to.be.revertedWithCustomError(f.corrections, "NotRegistrar");
            }
        });

        it("a registrar's approval starts the timelock", async function () {
            const f = await loadFixture(fixture);
            const { pid } = await proposed(f);
            const tx = await f.corrections.connect(f.registrar).approve(pid);
            const ts = BigInt((await ethers.provider.getBlock(tx.blockNumber)).timestamp);
            await expect(tx).to.emit(f.corrections, "CorrectionApproved").withArgs(pid, f.registrar.address, 1, ts + BigInt(DELAY));
            const p = await f.corrections.getProposal(pid);
            expect(p.executableAt).to.equal(ts + BigInt(DELAY));
            expect(p.approvers).to.deep.equal([f.registrar.address]);
            expect(await f.corrections.hasApproved(pid, f.registrar.address)).to.equal(true);
        });

        it("an approver cannot approve twice", async function () {
            const f = await loadFixture(fixture);
            const { pid } = await proposed(f);
            await f.corrections.connect(f.registrar).approve(pid);
            await expect(f.corrections.connect(f.registrar).approve(pid))
                .to.be.revertedWithCustomError(f.corrections, "AlreadyApproved").withArgs(pid, f.registrar.address);
        });

        it("a second registrar cannot add to a correction that is already fully approved", async function () {
            const f = await loadFixture(fixture);
            const { pid } = await proposed(f);
            await f.corrections.connect(f.registrar).approve(pid);
            await expect(f.corrections.connect(f.registrar2).approve(pid)).to.be.revertedWithCustomError(f.corrections, "ApprovalsAlreadyComplete").withArgs(pid);
        });

        it("with two approvals required, one registrar approving twice never counts as two", async function () {
            const f = await loadFixture(fixture);
            const C = await ethers.getContractFactory("CorrectionManager");
            const two = await C.deploy(f.roleManager, f.landRegistry, 2, DELAY);
            await f.roleManager.connect(f.admin).grantRole(await f.roleManager.CORRECTION_MANAGER_ROLE(), await two.getAddress());
            const id = await f.parcel();
            await two.connect(f.court).propose(f.input(id, KIND.Void));

            await two.connect(f.registrar).approve(1);
            await expect(two.connect(f.registrar).approve(1)).to.be.revertedWithCustomError(two, "AlreadyApproved");
            expect((await two.getProposal(1)).executableAt).to.equal(0, "timelock has not started");
            await time.increase(DELAY * 2);
            await expect(two.execute(1)).to.be.revertedWithCustomError(two, "ApprovalsIncomplete").withArgs(1, 2);

            await two.connect(f.registrar2).approve(1);
            expect((await two.getProposal(1)).executableAt).to.be.gt(0);
            await expect(two.execute(1)).to.be.revertedWithCustomError(two, "TimelockNotElapsed");
            await time.increase(DELAY);
            await two.execute(1);
            expect(await f.landRegistry.status(id)).to.equal(STATUS.Voided);
        });

        it("cannot be approved after the approval window", async function () {
            const f = await loadFixture(fixture);
            const { pid } = await proposed(f);
            await time.increase(7 * DAY + 1);
            await expect(f.corrections.connect(f.registrar).approve(pid)).to.be.revertedWithCustomError(f.corrections, "ProposalExpired").withArgs(pid);
        });

        it("a registrar who owns the parcel, or would become an owner, cannot approve", async function () {
            const f = await loadFixture(fixture);
            const owned = await f.parcel({ owners: [f.registrar2] });
            await f.corrections.connect(f.court).propose(f.input(owned, KIND.Void));
            await expect(f.corrections.connect(f.registrar2).approve(1)).to.be.revertedWithCustomError(f.corrections, "ConflictOfInterest").withArgs(f.registrar2.address);

            const other = await f.parcel();
            await f.corrections.connect(f.court).propose(f.input(other, KIND.OwnersShares, { newOwners: [f.bob.address, f.registrar2.address], newShares: [50, 50] }));
            await expect(f.corrections.connect(f.registrar2).approve(2)).to.be.revertedWithCustomError(f.corrections, "ConflictOfInterest");
            await f.corrections.connect(f.registrar).approve(2); // a registrar with no stake can
        });

        it("rejects unknown, executed and cancelled proposals", async function () {
            const f = await loadFixture(fixture);
            await expect(f.corrections.connect(f.registrar).approve(7)).to.be.revertedWithCustomError(f.corrections, "UnknownProposal").withArgs(7);
            await expect(f.corrections.connect(f.registrar).approve(0)).to.be.revertedWithCustomError(f.corrections, "UnknownProposal");
            const { pid } = await proposed(f);
            await f.corrections.connect(f.court).cancel(pid);
            await expect(f.corrections.connect(f.registrar).approve(pid)).to.be.revertedWithCustomError(f.corrections, "WrongState");
        });
    });

    // ---------------------------------------------------------------- execute
    describe("executing", function () {
        it("a lone official cannot force a correction", async function () {
            const f = await loadFixture(fixture);
            const id = await f.parcel();
            // the court alone: proposes, but nothing can run without a registrar
            await f.corrections.connect(f.court).propose(f.input(id, KIND.Void));
            await time.increase(30 * DAY);
            await expect(f.corrections.connect(f.court).execute(1)).to.be.revertedWithCustomError(f.corrections, "ApprovalsIncomplete").withArgs(0, 1);
            await expect(f.corrections.connect(f.court).approve(1)).to.be.revertedWithCustomError(f.corrections, "NotRegistrar");
            // a registrar alone: cannot propose at all
            await expect(f.corrections.connect(f.registrar).propose(f.input(id, KIND.Void))).to.be.revertedWithCustomError(f.corrections, "NotCourt");
            // nothing changed on the parcel
            expect(await f.landRegistry.status(id)).to.equal(STATUS.Registered);
            expect(await f.landRegistry.versionCount(id)).to.equal(1);
        });

        it("execution before the delay fails; after the delay anyone can execute", async function () {
            const f = await loadFixture(fixture);
            const id = await f.parcel();
            await f.corrections.connect(f.court).propose(f.input(id, KIND.Void));
            await f.corrections.connect(f.registrar).approve(1);
            const at = (await f.corrections.getProposal(1)).executableAt;
            await expect(f.corrections.connect(f.outsider).execute(1)).to.be.revertedWithCustomError(f.corrections, "TimelockNotElapsed").withArgs(at);
            expect(await f.corrections.isExecutable(1)).to.equal(false);
            await time.increase(DELAY - 60);
            await expect(f.corrections.connect(f.outsider).execute(1)).to.be.revertedWithCustomError(f.corrections, "TimelockNotElapsed");
            await time.increaseTo(at);
            expect(await f.corrections.isExecutable(1)).to.equal(true);
            await expect(f.corrections.connect(f.outsider).execute(1)).to.emit(f.corrections, "CorrectionExecuted").withArgs(1, id, KIND.Void, f.outsider.address);
        });

        it("an ownership correction appends a new version; old versions and the document stay", async function () {
            const f = await loadFixture(fixture);
            const id = await f.parcel({ owners: [f.alice, f.bob], shares: [50, 50] });
            const before = await f.landRegistry.getVersion(id, 0);
            await expect(f.corrections.connect(f.court).propose(f.input(id, KIND.OwnersShares, { newOwners: [f.carol.address, f.dave.address], newShares: [30, 70] }))).to.not.be.reverted;
            await f.corrections.connect(f.registrar).approve(1);
            await time.increase(DELAY);
            await expect(f.corrections.execute(1))
                .to.emit(f.landRegistry, "CorrectionApplied").withArgs(id, KIND.OwnersShares, 1)
                .and.to.emit(f.landRegistry, "ParcelUnfrozen").withArgs(id);

            expect(await f.landRegistry.versionCount(id)).to.equal(2);
            const v0 = await f.landRegistry.getVersion(id, 0), v1 = await f.landRegistry.getVersion(id, 1);
            // history: version 0 is exactly as it was
            expect([...v0.owners]).to.deep.equal([...before.owners]);
            expect([...v0.shares]).to.deep.equal([50n, 50n]);
            expect(v0.reason).to.equal(REASON.Initial);
            // new version
            expect([...v1.owners]).to.deep.equal([f.carol.address, f.dave.address]);
            expect([...v1.shares]).to.deep.equal([30n, 70n]);
            expect(v1.reason).to.equal(REASON.Correction);
            expect(v1.docHash).to.equal(DOC);
            expect(v1.cid).to.equal("cid-0");
            // effects
            expect(await f.landRegistry.isOwner(id, f.carol.address)).to.equal(true);
            expect(await f.landRegistry.isOwner(id, f.alice.address)).to.equal(false);
            expect(await f.landRegistry.status(id)).to.equal(STATUS.Registered);
            expect(await f.landRegistry.frozen(id)).to.equal(false);
            expect(await f.corrections.activeProposal(id)).to.equal(0);
            expect((await f.corrections.getProposal(1)).state).to.equal(2); // Executed
        });

        it("a document correction swaps the document hash and CID but keeps the owners", async function () {
            const f = await loadFixture(fixture);
            const id = await f.parcel();
            await f.runCorrection(id, KIND.Document, { newDocHash: NEW_DOC, newCid: "cid-1" });
            const v0 = await f.landRegistry.getVersion(id, 0), v1 = await f.landRegistry.getVersion(id, 1);
            expect(v1.reason).to.equal(REASON.Correction);
            expect(v1.docHash).to.equal(NEW_DOC);
            expect(v1.cid).to.equal("cid-1");
            expect([...v1.owners]).to.deep.equal([f.alice.address]);
            expect(v0.docHash).to.equal(DOC, "the original is still on record");
            expect(await f.landRegistry.verifyDocument(id, NEW_DOC)).to.equal(true);
            expect(await f.landRegistry.verifyDocument(id, DOC)).to.equal(false);
        });

        it("voiding a mistaken submission ends the parcel but keeps its history", async function () {
            const f = await loadFixture(fixture);
            const id = await f.parcel({ upTo: "Submitted" });
            await f.runCorrection(id, KIND.Void);
            expect(await f.landRegistry.status(id)).to.equal(STATUS.Voided);
            expect(await f.landRegistry.versionCount(id)).to.equal(2);
            expect((await f.landRegistry.getVersion(id, 0)).reason).to.equal(REASON.Initial);
            expect((await f.landRegistry.getVersion(id, 1)).reason).to.equal(REASON.Correction);
            // a voided parcel cannot go any further
            await expect(f.landRegistry.connect(f.surveyor).verifySurvey(id)).to.be.revertedWithCustomError(f.landRegistry, "InvalidStatus");
            await expect(f.landRegistry.connect(f.alice).consentToSale(id)).to.be.revertedWithCustomError(f.landRegistry, "InvalidStatus");
            await expect(f.titleEscrow.connect(f.alice).listParcel(id, 1)).to.be.reverted;
        });

        it("voiding works on a registered parcel too, and on a survey-verified one", async function () {
            const f = await loadFixture(fixture);
            for (const upTo of ["SurveyVerified", "Registered"]) {
                const id = await f.parcel({ upTo });
                await f.runCorrection(id, KIND.Void);
                expect(await f.landRegistry.status(id)).to.equal(STATUS.Voided);
            }
        });

        it("a correction resets sale consents (what the owners agreed to has changed)", async function () {
            const f = await loadFixture(fixture);
            const id = await f.parcel({ owners: [f.alice, f.bob], shares: [50, 50] });
            await f.landRegistry.connect(f.alice).consentToSale(id);
            expect(await f.landRegistry.consentCount(id)).to.equal(1);
            const round = await f.landRegistry.consentRound(id);
            await f.runCorrection(id, KIND.Document, { newDocHash: NEW_DOC, newCid: "cid-1" });
            expect(await f.landRegistry.consentCount(id)).to.equal(0);
            expect(await f.landRegistry.consentRound(id)).to.equal(round + 1n);
        });

        it("cannot be executed twice, and an executed correction cannot be cancelled", async function () {
            const f = await loadFixture(fixture);
            const id = await f.parcel();
            await f.runCorrection(id, KIND.Document, { newDocHash: NEW_DOC, newCid: "cid-1" });
            await expect(f.corrections.execute(1)).to.be.revertedWithCustomError(f.corrections, "WrongState").withArgs(1, 2);
            await expect(f.corrections.connect(f.court).cancel(1)).to.be.revertedWithCustomError(f.corrections, "WrongState");
            expect(await f.landRegistry.versionCount(id)).to.equal(2);
        });

        it("does not run if the proposing court official lost their role in the meantime", async function () {
            const f = await loadFixture(fixture);
            const id = await f.parcel();
            await f.corrections.connect(f.court).propose(f.input(id, KIND.Void));
            await f.corrections.connect(f.registrar).approve(1);
            await f.roleManager.connect(f.admin).revokeRole(await f.roleManager.COURT_ROLE(), f.court.address);
            await time.increase(DELAY);
            await expect(f.corrections.execute(1)).to.be.revertedWithCustomError(f.corrections, "ProposerNoLongerCourt").withArgs(f.court.address);
            // a registrar can cancel it, which unfreezes the parcel
            await f.corrections.connect(f.registrar2).cancel(1);
            expect(await f.landRegistry.frozen(id)).to.equal(false);
        });

        it("does not run if an approving registrar lost their role in the meantime", async function () {
            const f = await loadFixture(fixture);
            const id = await f.parcel();
            await f.corrections.connect(f.court).propose(f.input(id, KIND.Void));
            await f.corrections.connect(f.registrar).approve(1);
            await f.roleManager.connect(f.admin).revokeRole(await f.roleManager.REGISTRAR_ROLE(), f.registrar.address);
            await time.increase(DELAY);
            await expect(f.corrections.execute(1)).to.be.revertedWithCustomError(f.corrections, "ApproverNoLongerRegistrar").withArgs(f.registrar.address);
        });
    });

    // --------------------------------------------------------- cancel / expire
    describe("cancelling and expiring", function () {
        it("the proposer or any registrar can cancel; nobody else can", async function () {
            const f = await loadFixture(fixture);
            const id = await f.parcel();
            await f.corrections.connect(f.court).propose(f.input(id, KIND.Void));
            for (const who of [f.alice, f.outsider, f.court2, f.admin, f.surveyor]) {
                await expect(f.corrections.connect(who).cancel(1)).to.be.revertedWithCustomError(f.corrections, "NotAllowedToCancel");
            }
            await expect(f.corrections.connect(f.registrar).cancel(1)).to.emit(f.corrections, "CorrectionCancelled").withArgs(1, f.registrar.address);
            expect((await f.corrections.getProposal(1)).state).to.equal(3); // Cancelled
            expect(await f.landRegistry.frozen(id)).to.equal(false);
            expect(await f.corrections.activeProposal(id)).to.equal(0);
        });

        it("the proposer can cancel their own proposal, even after approval, and a new one can then be made", async function () {
            const f = await loadFixture(fixture);
            const id = await f.parcel();
            await f.corrections.connect(f.court).propose(f.input(id, KIND.Void));
            await f.corrections.connect(f.registrar).approve(1);
            await f.corrections.connect(f.court).cancel(1);
            await f.corrections.connect(f.court2).propose(f.input(id, KIND.Document, { newDocHash: NEW_DOC, newCid: "cid-1" }));
            expect(await f.corrections.activeProposal(id)).to.equal(2);
        });

        it("anyone can expire a proposal that missed its approval window, which unfreezes the parcel", async function () {
            const f = await loadFixture(fixture);
            const id = await f.parcel();
            await f.corrections.connect(f.court).propose(f.input(id, KIND.Void));
            await expect(f.corrections.connect(f.outsider).expire(1)).to.be.revertedWithCustomError(f.corrections, "NotExpired").withArgs(1);
            await time.increase(7 * DAY - 10);
            await expect(f.corrections.connect(f.outsider).expire(1)).to.be.revertedWithCustomError(f.corrections, "NotExpired");
            await time.increase(20);
            await expect(f.corrections.connect(f.outsider).expire(1)).to.emit(f.corrections, "CorrectionExpired").withArgs(1);
            expect(await f.landRegistry.frozen(id)).to.equal(false);
            expect((await f.corrections.getProposal(1)).state).to.equal(3);
            await expect(f.corrections.connect(f.outsider).expire(1)).to.be.revertedWithCustomError(f.corrections, "WrongState");
        });

        it("a fully approved correction cannot be expired away (it waits for execution)", async function () {
            const f = await loadFixture(fixture);
            const id = await f.parcel();
            await f.corrections.connect(f.court).propose(f.input(id, KIND.Void));
            await f.corrections.connect(f.registrar).approve(1);
            await time.increase(30 * DAY);
            await expect(f.corrections.connect(f.outsider).expire(1)).to.be.revertedWithCustomError(f.corrections, "NotExpired");
            await f.corrections.connect(f.outsider).execute(1);
            expect(await f.landRegistry.status(id)).to.equal(STATUS.Voided);
        });
    });

    // ----------------------------------------------------------------- freezing
    describe("a pending correction freezes the parcel", function () {
        it("blocks survey verification, registrar approval and sale consent", async function () {
            const f = await loadFixture(fixture);
            const submitted = await f.parcel({ upTo: "Submitted" });
            const surveyed = await f.parcel({ upTo: "SurveyVerified" });
            const registered = await f.parcel();
            for (const id of [submitted, surveyed, registered]) await f.corrections.connect(f.court).propose(f.input(id, KIND.Void));
            await expect(f.landRegistry.connect(f.surveyor).verifySurvey(submitted)).to.be.revertedWithCustomError(f.landRegistry, "ParcelIsFrozen").withArgs(submitted);
            await expect(f.landRegistry.connect(f.registrar).approveRegistration(surveyed)).to.be.revertedWithCustomError(f.landRegistry, "ParcelIsFrozen").withArgs(surveyed);
            await expect(f.landRegistry.connect(f.alice).consentToSale(registered)).to.be.revertedWithCustomError(f.landRegistry, "ParcelIsFrozen").withArgs(registered);
        });

        it("a frozen parcel cannot be listed for sale, even if every owner had already consented", async function () {
            const f = await loadFixture(fixture);
            const id = await f.parcel();
            await f.landRegistry.connect(f.alice).consentToSale(id); // consent given BEFORE the freeze
            await f.corrections.connect(f.court).propose(f.input(id, KIND.Void));
            await expect(f.titleEscrow.connect(f.alice).listParcel(id, ethers.parseEther("1")))
                .to.be.revertedWithCustomError(f.landRegistry, "ParcelIsFrozen").withArgs(id);
            expect((await f.titleEscrow.getDeal(id)).status).to.equal(0, "no deal was saved");
            expect(await f.landRegistry.status(id)).to.equal(STATUS.Registered);
        });

        it("after the proposal is cancelled the parcel can be sold again", async function () {
            const f = await loadFixture(fixture);
            const id = await f.parcel();
            await f.landRegistry.connect(f.alice).consentToSale(id);
            await f.corrections.connect(f.court).propose(f.input(id, KIND.Void));
            await f.corrections.connect(f.court).cancel(1);
            await f.titleEscrow.connect(f.alice).listParcel(id, ethers.parseEther("1"));
            expect(await f.landRegistry.status(id)).to.equal(STATUS.UnderSale);
        });

        it("a correction cannot start while a sale is in progress, and can after it completes", async function () {
            const f = await loadFixture(fixture);
            const id = await f.parcel();
            const price = ethers.parseEther("1");
            await f.landRegistry.connect(f.alice).consentToSale(id);
            await f.titleEscrow.connect(f.alice).listParcel(id, price);
            await f.titleEscrow.connect(f.buyer).deposit(id, { value: price });
            await f.titleEscrow.connect(f.alice).approveAsSeller(id);
            await expect(f.corrections.connect(f.court).propose(f.input(id, KIND.Void))).to.be.revertedWithCustomError(f.corrections, "ParcelNotCorrectable").withArgs(STATUS.UnderSale);
            await f.titleEscrow.connect(f.registrar).approveAsRegistrar(id);
            expect(await f.landRegistry.isOwner(id, f.buyer.address)).to.equal(true);
            await f.corrections.connect(f.court).propose(f.input(id, KIND.Void)); // now it can
        });

        it("the sale flow works normally after a correction (new owners can sell)", async function () {
            const f = await loadFixture(fixture);
            const id = await f.parcel();
            await f.runCorrection(id, KIND.OwnersShares, { newOwners: [f.bob.address], newShares: [100] });
            const price = ethers.parseEther("2");
            await expect(f.landRegistry.connect(f.alice).consentToSale(id)).to.be.reverted; // alice is no longer an owner
            await f.landRegistry.connect(f.bob).consentToSale(id);
            await f.titleEscrow.connect(f.bob).listParcel(id, price);
            await f.titleEscrow.connect(f.buyer).deposit(id, { value: price });
            await f.titleEscrow.connect(f.bob).approveAsSeller(id);
            await f.titleEscrow.connect(f.registrar).approveAsRegistrar(id);
            expect(await f.landRegistry.isOwner(id, f.buyer.address)).to.equal(true);
            // history: Initial, Correction, Sale
            const reasons = [];
            for (let i = 0; i < Number(await f.landRegistry.versionCount(id)); i++) reasons.push(Number((await f.landRegistry.getVersion(id, i)).reason));
            expect(reasons).to.deep.equal([REASON.Initial, REASON.Correction, REASON.Sale]);
        });
    });

    // ----------------------------------------------------------------- history
    describe("history stays intact", function () {
        it("several corrections in a row never change earlier versions", async function () {
            const f = await loadFixture(fixture);
            const id = await f.parcel({ owners: [f.alice, f.bob], shares: [50, 50] });
            const snapshot = async () => {
                const out = [];
                for (let i = 0; i < Number(await f.landRegistry.versionCount(id)); i++) {
                    const v = await f.landRegistry.getVersion(id, i);
                    out.push(JSON.stringify([[...v.owners], [...v.shares].map(String), v.docHash, v.cid, String(v.timestamp), Number(v.reason)]));
                }
                return out;
            };
            const v0 = (await snapshot())[0];
            await f.runCorrection(id, KIND.OwnersShares, { newOwners: [f.carol.address], newShares: [100] });
            const afterOne = await snapshot();
            await f.runCorrection(id, KIND.Document, { newDocHash: NEW_DOC, newCid: "cid-1" });
            const afterTwo = await snapshot();
            expect(afterTwo.length).to.equal(3);
            expect(afterTwo[0]).to.equal(v0);
            expect(afterTwo[1]).to.equal(afterOne[1]);
            expect((await f.landRegistry.getVersion(id, 2)).reason).to.equal(REASON.Correction);
            expect((await f.landRegistry.getVersion(id, 2)).owners[0]).to.equal(f.carol.address, "ownership correction carried forward");
        });

        it("after a document correction the owner re-issues access with the existing rotation", async function () {
            const f = await loadFixture(fixture);
            const id = await f.parcel();
            await f.runCorrection(id, KIND.Document, { newDocHash: NEW_DOC, newCid: "cid-1" });
            await f.documentAccess.connect(f.alice).registerEncryptionKey("0x" + "11".repeat(64));
            await f.documentAccess.connect(f.alice).rotateDocument(id, "ciphertext-cid-1", [f.alice.address], ["0x" + "22".repeat(32)]);
            expect(await f.documentAccess.rotatedCidOf(id)).to.equal("ciphertext-cid-1");
            expect(await f.documentAccess.getWrappedKey(id, f.alice.address)).to.equal("0x" + "22".repeat(32));
        });
    });

    // -------------------------------------------------------------- registry rules
    describe("owner-set rules match submitParcel", function () {
        it("checkOwnerSet and submitParcel refuse the same bad inputs with the same errors", async function () {
            const { landRegistry, alice, bob } = await loadFixture(fixture);
            const a = alice.address, b = bob.address;
            const eleven = Array.from({ length: 11 }, () => ethers.Wallet.createRandom().address);
            const cases = [
                [[a, b], [60, 30], "SharesMustSumTo100"],
                [[a, a], [50, 50], "DuplicateOwner"],
                [[ethers.ZeroAddress, b], [50, 50], "ZeroAddress"],
                [[a, b], [100, 0], "ZeroShare"],
                [[a, b], [100], "LengthMismatch"],
                [[], [], "NoOwners"],
                [eleven, eleven.map(() => 1), "TooManyOwners"],
            ];
            for (const [owners, shares, name] of cases) {
                await expect(landRegistry.checkOwnerSet(owners, shares)).to.be.revertedWithCustomError(landRegistry, name);
                await expect(landRegistry.connect(alice).submitParcel(owners, shares, DOC, "c")).to.be.revertedWithCustomError(landRegistry, name);
            }
            await landRegistry.checkOwnerSet([a, b], [40, 60]);
        });
    });

    // ----------------------------------------------------------------------- gas
    describe("gas", function () {
        it("reports the cost of each step", async function () {
            const f = await loadFixture(fixture);
            const id = await f.parcel();
            const used = async (tx) => (await (await tx).wait()).gasUsed;
            const propose = await used(f.corrections.connect(f.court).propose(f.input(id, KIND.Void)));
            const approve = await used(f.corrections.connect(f.registrar).approve(1));
            await time.increase(DELAY);
            const execute = await used(f.corrections.execute(1));
            console.log(`        gas: propose ${propose}, approve ${approve}, execute ${execute}`);
            expect(propose).to.be.lt(400000n);
            expect(execute).to.be.lt(400000n);
        });
    });
});
