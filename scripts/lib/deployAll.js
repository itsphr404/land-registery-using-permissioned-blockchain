const { ethers } = require("hardhat");

const ACCOUNT_LABELS = [
    "Admin",
    "Registrar",
    "Surveyor",
    "Court",
    "Alice",
    "Bob",
    "Carol",
    "Dave",
    "Issuer",
    "Eve"
];

async function deployAll() {
    const signers = await ethers.getSigners();

    // Deploy RoleManager
    const RoleManager = await ethers.getContractFactory("RoleManager");
    const roleManager = await RoleManager.deploy(signers[0].address);
    await roleManager.waitForDeployment();

    // Deploy LandRegistry
    const LandRegistry = await ethers.getContractFactory("LandRegistry");
    const registry = await LandRegistry.deploy(roleManager);
    await registry.waitForDeployment();

    // Deploy TitleEscrow
    const TitleEscrow = await ethers.getContractFactory("TitleEscrow");
    const escrow = await TitleEscrow.deploy(roleManager, registry);
    await escrow.waitForDeployment();

    // Deploy DocumentAccess
    const DocumentAccess = await ethers.getContractFactory("DocumentAccess");
    const documentAccess = await DocumentAccess.deploy(registry);
    await documentAccess.waitForDeployment();

    // Deploy CorrectionManager (Step 7). Short timelock locally so corrections can be tried quickly;
    // scripts/time-travel.js can fast-forward it.
    const CorrectionManager = await ethers.getContractFactory("CorrectionManager");
    const corrections = await CorrectionManager.deploy(
        roleManager,
        registry,
        Number(process.env.CORRECTION_APPROVALS || 1),
        Number(process.env.CORRECTION_DELAY_SECONDS || 120)
    );
    await corrections.waitForDeployment();

    // Grant roles
    const registrarRole = await roleManager.REGISTRAR_ROLE();
    const surveyorRole = await roleManager.SURVEYOR_ROLE();
    const courtRole = await roleManager.COURT_ROLE();
    const issuerRole = await roleManager.ISSUER_ROLE();
    const escrowRole = await roleManager.ESCROW_ROLE();

    const tx1 = await roleManager.connect(signers[0]).grantRole(registrarRole, signers[1].address);
    await tx1.wait();

    const tx2 = await roleManager.connect(signers[0]).grantRole(surveyorRole, signers[2].address);
    await tx2.wait();

    const tx3 = await roleManager.connect(signers[0]).grantRole(courtRole, signers[3].address);
    await tx3.wait();

    const tx4 = await roleManager.connect(signers[0]).grantRole(issuerRole, signers[8].address);
    await tx4.wait();

    const escrowAddress = await escrow.getAddress();
    const tx5 = await roleManager.connect(signers[0]).grantRole(escrowRole, escrowAddress);
    await tx5.wait();

    const tx6 = await roleManager
        .connect(signers[0])
        .grantRole(await roleManager.CORRECTION_MANAGER_ROLE(), await corrections.getAddress());
    await tx6.wait();

    return { roleManager, registry, escrow, documentAccess, corrections, signers };
}

module.exports = { deployAll, ACCOUNT_LABELS };