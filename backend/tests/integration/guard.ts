/**
 * Preloaded by `npm run test:integration` (node --import) in the runner process and in every test
 * child process. Refuses to run unless TEST_DATABASE_URL points at a database whose name contains
 * "test", then flags the process tree as an integration run (setup.ts checks the flag, so the same
 * files are skipped when `npm test` picks them up through its glob).
 */

function fail(message: string): never {
  console.error(`\n[test:integration] ${message}\n`);
  process.exit(1);
}

const raw = process.env.TEST_DATABASE_URL?.trim();
if (!raw) {
  fail(
    "TEST_DATABASE_URL is not set. Point it at a dedicated, migrated test database, e.g.\n" +
      "  TEST_DATABASE_URL=postgresql://user:pass@localhost:5433/devforge_test npm run test:integration",
  );
}

let dbName: string;
try {
  dbName = decodeURIComponent(new URL(raw).pathname.replace(/^\//, ""));
} catch {
  fail("TEST_DATABASE_URL is not a valid URL.");
}

if (!dbName || !dbName.toLowerCase().includes("test")) {
  fail(`Refusing to run: database name "${dbName || "(none)"}" does not contain "test". Integration tests TRUNCATE every table.`);
}

process.env.DEVFORGE_INTEGRATION = "1";
