const { expect } = require("chai");
const hre = require("hardhat");
const { ethers, artifacts } = hre;
const fs = require("fs"), os = require("os"), path = require("path");
const { deployPilot } = require("../scripts/lib/deployPilot");
const { checkDeployment } = require("../scripts/lib/checkDeployment");
const { deployAll } = require("../scripts/lib/deployAll");

// Step 7: the CorrectionManager is deployed, wired and verified like every other contract.
describe("CorrectionManager deployment", function () {
  this.timeout(60000);

  async function pilot(options = {}) {
    const signers = await ethers.getSigners();
    const dirs = [fs.mkdtempSync(path.join(os.tmpdir(), "cm-"))];
    await deployPilot({
      ethers, artifacts, signer: signers[0], expectedChainId: 31337,
      roles: { registrars: [signers[1].address], surveyors: [signers[2].address], courts: [signers[3].address] },
      outDirs: dirs, ...options,
    });
    const deployment = JSON.parse(fs.readFileSync(path.join(dirs[0], "sepolia.json"), "utf8"));
    return { signers, deployment };
  }
  const check = (deployment) => checkDeployment({ ethers, provider: ethers.provider, deployment, expectedChainId: 31337 });

  it("pilot deployment: deploys it, wires it to the right contracts and gives it the role", async () => {
    const { deployment } = await pilot();
    const entry = deployment.contracts.CorrectionManager;
    expect(ethers.isAddress(entry.address)).to.equal(true);
    expect(entry.abi).to.be.an("array").that.is.not.empty;
    const cm = await ethers.getContractAt("CorrectionManager", entry.address);
    expect(await cm.roleManager()).to.equal(deployment.contracts.RoleManager.address);
    expect(await cm.registry()).to.equal(deployment.contracts.LandRegistry.address);
    expect(await cm.approvalsRequired()).to.equal(1);
    expect(await cm.delay()).to.equal(600); // 10 minutes by default on a testnet
    const roleManager = await ethers.getContractAt("RoleManager", deployment.contracts.RoleManager.address);
    expect(await roleManager.isCorrectionManager(entry.address)).to.equal(true);
  });

  it("pilot deployment: the delay and the number of approvals are configurable", async () => {
    const { deployment } = await pilot({ correctionDelaySeconds: 86400, correctionApprovals: 2 });
    const cm = await ethers.getContractAt("CorrectionManager", deployment.contracts.CorrectionManager.address);
    expect(await cm.delay()).to.equal(86400);
    expect(await cm.approvalsRequired()).to.equal(2);
  });

  it("pilot deployment: a nonsense delay is refused by the contract, so no half-finished deployment is written", async () => {
    await expect(pilot({ correctionDelaySeconds: 5 })).to.be.rejected;
  });

  it("local deployment (deployAll) deploys and wires it too", async () => {
    const { corrections, roleManager, registry } = await deployAll();
    expect(await roleManager.isCorrectionManager(await corrections.getAddress())).to.equal(true);
    expect(await corrections.registry()).to.equal(await registry.getAddress());
    expect(await corrections.delay()).to.equal(Number(process.env.CORRECTION_DELAY_SECONDS || 120));
  });

  it("checkDeployment verifies it (code, wiring, role and rules)", async () => {
    const { deployment } = await pilot();
    const res = await check(deployment);
    expect(res.ok, JSON.stringify(res.lines.filter((l) => !l.ok))).to.equal(true);
    const text = res.lines.map((l) => l.text).join("\n");
    expect(text).to.match(/CorrectionManager\s+0x/);
    expect(text).to.match(/CorrectionManager uses this RoleManager/);
    expect(text).to.match(/CorrectionManager uses this LandRegistry/);
    expect(text).to.match(/CorrectionManager holds the correction-manager role/);
    expect(text).to.match(/1 registrar approval\(s\), 600 second timelock/);
  });

  it("checkDeployment still passes for an older deployment file with no CorrectionManager", async () => {
    const { deployment } = await pilot();
    delete deployment.contracts.CorrectionManager;
    const res = await check(deployment);
    expect(res.ok).to.equal(true);
    expect(res.lines.map((l) => l.text).join("\n")).to.match(/CorrectionManager: not in this deployment file/);
  });

  it("checkDeployment fails if the manager lacks its role", async () => {
    const { deployment, signers } = await pilot();
    const roleManager = await ethers.getContractAt("RoleManager", deployment.contracts.RoleManager.address);
    await roleManager.connect(signers[0]).revokeRole(await roleManager.CORRECTION_MANAGER_ROLE(), deployment.contracts.CorrectionManager.address);
    const res = await check(deployment);
    expect(res.ok).to.equal(false);
    expect(res.lines.some((l) => !l.ok && /holds the correction-manager role/.test(l.text))).to.equal(true);
  });

  it("checkDeployment fails if the manager points at a different registry", async () => {
    const { deployment } = await pilot();
    const other = await pilot();
    deployment.contracts.CorrectionManager = other.deployment.contracts.CorrectionManager;
    const res = await check(deployment);
    expect(res.ok).to.equal(false);
    expect(res.lines.some((l) => !l.ok && /CorrectionManager uses this (RoleManager|LandRegistry)/.test(l.text))).to.equal(true);
  });

  it("checkDeployment fails if the file points the manager at an address with no code", async () => {
    const { deployment } = await pilot();
    deployment.contracts.CorrectionManager.address = ethers.Wallet.createRandom().address;
    const res = await check(deployment);
    expect(res.ok).to.equal(false);
    expect(res.lines.some((l) => !l.ok && /NO CODE/.test(l.text))).to.equal(true);
  });
});
