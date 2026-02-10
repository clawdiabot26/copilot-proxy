#!/usr/bin/env node
/**
 * GitHub Device Flow Login — get a GitHub OAuth token for Copilot
 * 
 * Run this once, follow the instructions, and save the token.
 * Then use it with the proxy:
 *   GITHUB_TOKEN=ghu_xxx node proxy.mjs
 */

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

const CLIENT_ID = "Iv1.b507a08c87ecfe98"; // GitHub Copilot VS Code client ID

async function login() {
  console.log("🔑 Starting GitHub Device Flow login...\n");

  // Step 1: Request device code
  let codeRes;
  try {
    codeRes = await fetch("https://github.com/login/device/code", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        client_id: CLIENT_ID,
        scope: "read:user",
      }),
    });
  } catch (err) {
    console.error("❌ Failed to connect to github.com");
    console.error(`   Error: ${err.message}`);
    if (err.cause) console.error(`   Cause: ${err.cause.message || JSON.stringify(err.cause)}`);
    console.error("\n   Possible fixes:");
    console.error("   - Check your internet connection");
    console.error("   - If behind a corporate proxy/VPN, set HTTPS_PROXY:");
    console.error("     export HTTPS_PROXY=http://your-proxy:8080");
    console.error("   - Or run login on a machine without firewall restrictions");
    process.exit(1);
  }

  if (!codeRes.ok) {
    const errText = await codeRes.text();
    console.error(`❌ GitHub returned HTTP ${codeRes.status}: ${errText}`);
    process.exit(1);
  }

  const codeData = await codeRes.json();
  const { device_code, user_code, verification_uri, interval } = codeData;

  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  console.log(`  1. Abra: ${verification_uri}`);
  console.log(`  2. Cole o código: ${user_code}`);
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n");
  console.log("Esperando autorização...");

  // Step 2: Poll for token
  while (true) {
    await new Promise(r => setTimeout(r, (interval || 5) * 1000));

    let tokenRes;
    try {
      tokenRes = await fetch("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          client_id: CLIENT_ID,
          device_code,
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        }),
      });
    } catch (err) {
      console.error(`\n❌ Failed to poll token: ${err.message}`);
      if (err.cause) console.error(`   Cause: ${err.cause.message || JSON.stringify(err.cause)}`);
      continue;
    }

    const tokenData = await tokenRes.json();

    if (tokenData.access_token) {
      console.log("\n✅ Login successful!\n");
      console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
      console.log(`  Your token: ${tokenData.access_token}`);
      console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n");
      console.log("Agora rode o proxy:");
      console.log(`  GITHUB_TOKEN=${tokenData.access_token} node proxy.mjs\n`);
      console.log("E configure o Claude Code:");
      console.log("  export ANTHROPIC_BASE_URL=http://localhost:4100");
      console.log("  export ANTHROPIC_API_KEY=dummy");
      console.log("  claude");
      process.exit(0);
    }

    if (tokenData.error === "authorization_pending") {
      process.stdout.write(".");
      continue;
    }

    if (tokenData.error === "slow_down") {
      await new Promise(r => setTimeout(r, 5000));
      continue;
    }

    console.error("\n❌ Error:", tokenData.error_description || tokenData.error);
    process.exit(1);
  }
}

login().catch(err => {
  console.error("❌", err.message);
  process.exit(1);
});
