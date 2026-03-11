import "dotenv/config";
import { formatConfigIssues, getConfigIssues, loadConfig } from "../src/config";

const issues = getConfigIssues();

if (issues.length > 0) {
  process.stderr.write(`${formatConfigIssues(issues)}\n`);
  process.exit(1);
}

const config = loadConfig();

const warnings: string[] = [];

if (config.feishuMode === "long_connection") {
  if (config.feishuVerificationToken) {
    warnings.push(
      "FEISHU_VERIFICATION_TOKEN is set but not required in long_connection mode.",
    );
  }

  if (config.feishuEncryptKey) {
    warnings.push(
      "FEISHU_ENCRYPT_KEY is set but not required in long_connection mode.",
    );
  }
}

if (config.feishuMode === "webhook" && !config.feishuVerificationToken) {
  warnings.push(
    "FEISHU_VERIFICATION_TOKEN is recommended in webhook mode for request validation.",
  );
}

if (config.mcpAuthToken.length < 24) {
  warnings.push("MCP_AUTH_TOKEN is too short; use a stronger random token.");
}

if (config.feishuAppSecret.length < 12) {
  warnings.push("FEISHU_APP_SECRET length looks too short.");
}

if (config.postgresUrl.includes("postgres:postgres@")) {
  warnings.push("POSTGRES_URL appears to use a default weak password.");
}

process.stdout.write(
  `${[
    "Configuration OK.",
    `Feishu mode: ${config.feishuMode}.`,
    `Feishu app: ${mask(config.feishuAppId)}.`,
    `App port: ${config.appPort}.`,
    `MCP port: ${config.mcpPort}.`,
  ].join(" ")}\n`,
);

if (warnings.length > 0) {
  for (const warning of warnings) {
    process.stdout.write(`[warn] ${warning}\n`);
  }
}

function mask(value: string) {
  if (value.length <= 8) {
    return "***";
  }

  return `${value.slice(0, 4)}***${value.slice(-4)}`;
}
