"use strict";

const FabricCAServices = require("fabric-ca-client");
const { Wallets } = require("fabric-network");
const fs = require("fs");
const path = require("path");

const APP_USER = "paithaniUser100"; // different name avoids the stuck registration

async function main() {
  try {
    const ccpPath =
      "C:\\Users\\KGD546\\fabric-samples\\test-network\\organizations\\peerOrganizations\\org1.example.com\\connection-org1.json";

    if (!fs.existsSync(ccpPath)) {
      throw new Error(`Connection profile not found at: ${ccpPath}`);
    }

    const ccp = JSON.parse(fs.readFileSync(ccpPath, "utf8"));
    const caInfo = ccp.certificateAuthorities["ca.org1.example.com"];
    const ca = new FabricCAServices(
      caInfo.url,
      { trustedRoots: caInfo.tlsCACerts.pem, verify: false },
      caInfo.caName,
    );

    const walletPath = path.join(__dirname, "wallet");
    const wallet = await Wallets.newFileSystemWallet(walletPath);
    console.log(`Wallet path: ${walletPath}`);

    // Enroll admin
    const adminExists = await wallet.get("admin");
    if (!adminExists) {
      console.log("Enrolling admin...");
      const enrollment = await ca.enroll({
        enrollmentID: "admin",
        enrollmentSecret: "adminpw",
      });
      await wallet.put("admin", {
        credentials: {
          certificate: enrollment.certificate,
          privateKey: enrollment.key.toBytes(),
        },
        mspId: "Org1MSP",
        type: "X.509",
      });
      console.log("Admin enrolled successfully");
    } else {
      console.log("Admin already enrolled");
    }

    // Register + enroll app user
    const userExists = await wallet.get(APP_USER);
    if (!userExists) {
      console.log(`Registering ${APP_USER}...`);

      const adminIdentity = await wallet.get("admin");
      const provider = wallet
        .getProviderRegistry()
        .getProvider(adminIdentity.type);
      const adminUser = await provider.getUserContext(adminIdentity, "admin");

      const secret = await ca.register(
        {
          affiliation: "org1.department1",
          enrollmentID: APP_USER,
          role: "client",
        },
        adminUser,
      );

      console.log(`${APP_USER} registered, enrolling...`);

      const enrollment = await ca.enroll({
        enrollmentID: APP_USER,
        enrollmentSecret: secret,
      });

      await wallet.put(APP_USER, {
        credentials: {
          certificate: enrollment.certificate,
          privateKey: enrollment.key.toBytes(),
        },
        mspId: "Org1MSP",
        type: "X.509",
      });

      console.log(`${APP_USER} enrolled successfully`);
    } else {
      console.log(`${APP_USER} already exists in wallet`);
    }

    console.log("\nEnrollment complete. You can now run: node server.js");
  } catch (err) {
    console.error("Enrollment failed:", err.message);
    process.exit(1);
  }
}

main();
