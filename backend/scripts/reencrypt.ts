// Re-encrypts stored secrets with the active key (ENCRYPTION_KEYS first entry, or legacy ENCRYPTION_KEY).
//   npm run secrets:reencrypt              rewrite plaintext / v1 / old-kid values
//   npm run secrets:reencrypt -- --dry-run  only print counts
// Never prints secret values. Exits non-zero if any value fails to decrypt (ids are reported).
import "dotenv/config";
import { activeKeyId, decrypt, encrypt, isEncrypted, needsReencrypt } from "../src/lib/crypto.js";
import { errorMessage } from "../src/lib/errorInfo.js";
import { prisma } from "../src/lib/prisma.js";

type SecretModel = "environmentVariable" | "gitHubAccount" | "project";

interface Target {
  label: string;
  model: SecretModel;
  field: string;
  nullable?: boolean;
}

type SecretRow = { id: string } & Record<string, string | null | undefined>;

/** The two delegate methods used here, with the dynamic `field` key the typed delegates cannot express. */
interface SecretDelegate {
  findMany(args: {
    where: Record<string, unknown>;
    select: Record<string, boolean>;
    orderBy: { id: "asc" };
    take: number;
    skip?: number;
    cursor?: { id: string };
  }): Promise<SecretRow[]>;
  updateMany(args: { where: Record<string, unknown>; data: Record<string, string> }): Promise<{ count: number }>;
}

interface TargetStats {
  label: string;
  scanned: number;
  current: number;
  plaintext: number;
  rotated: number;
  written: number;
  failed: string[];
}

const BATCH_SIZE = 200;
// npm_config_dry_run: PowerShell strips a bare `--`, so npm swallows --dry-run itself; honor it anyway.
const dryRun = process.argv.includes("--dry-run") || process.env.npm_config_dry_run === "true";

const TARGETS: Target[] = [
  { label: "EnvironmentVariable.encryptedValue", model: "environmentVariable", field: "encryptedValue" },
  { label: "GitHubAccount.accessToken", model: "gitHubAccount", field: "accessToken" },
  { label: "Project.webhookSecret", model: "project", field: "webhookSecret", nullable: true },
];

async function processTarget({ label, model, field, nullable }: Target): Promise<TargetStats> {
  // Each model's typed delegate rejects a computed field key; SecretDelegate is the subset used below.
  const delegate = prisma[model] as unknown as SecretDelegate;
  const stats: TargetStats = { label, scanned: 0, current: 0, plaintext: 0, rotated: 0, written: 0, failed: [] };
  let cursor: string | undefined;

  for (;;) {
    const rows = await delegate.findMany({
      where: nullable ? { [field]: { not: null } } : {},
      select: { id: true, [field]: true },
      orderBy: { id: "asc" },
      take: BATCH_SIZE,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    });
    if (rows.length === 0) break;
    cursor = rows[rows.length - 1].id;

    for (const row of rows) {
      const value = row[field];
      if (value === null || value === undefined) continue;
      stats.scanned += 1;
      if (!needsReencrypt(value)) {
        stats.current += 1;
        continue;
      }

      let plaintext: string;
      if (isEncrypted(value)) {
        try {
          plaintext = decrypt(value);
        } catch {
          stats.failed.push(row.id);
          continue;
        }
        stats.rotated += 1;
      } else {
        plaintext = value;
        stats.plaintext += 1;
      }

      if (dryRun) continue;
      // Compare-and-swap on the old value so a concurrent write by the app isn't clobbered.
      const { count } = await delegate.updateMany({
        where: { id: row.id, [field]: value },
        data: { [field]: encrypt(plaintext) },
      });
      stats.written += count;
    }

    if (rows.length < BATCH_SIZE) break;
  }
  return stats;
}

async function main(): Promise<number> {
  console.log(`Active key id: ${activeKeyId()}${dryRun ? " (dry run, nothing will be written)" : ""}`);
  let failures = 0;
  for (const target of TARGETS) {
    const s = await processTarget(target);
    failures += s.failed.length;
    console.log(
      `${s.label}: scanned=${s.scanned} current=${s.current} plaintext=${s.plaintext} ` +
        `old-key=${s.rotated} ${dryRun ? "would-write" : "written"}=${dryRun ? s.plaintext + s.rotated : s.written} ` +
        `failed=${s.failed.length}`,
    );
    if (s.failed.length) console.error(`  decrypt failed for ids: ${s.failed.join(", ")}`);
  }
  return failures;
}

main()
  .then((failures) => {
    process.exitCode = failures > 0 ? 1 : 0;
  })
  .catch((error: unknown) => {
    console.error("Re-encryption aborted:", errorMessage(error));
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
