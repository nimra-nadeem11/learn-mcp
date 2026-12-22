// Where the tests' throwaway Postgres listens (see test/global-setup.ts).
// A fixed, unusual port, so it never collides with a real Postgres on 5432.
export const TEST_DATABASE_PORT = 54329;
export const TEST_DATABASE_URL = `postgresql://postgres:postgres@127.0.0.1:${TEST_DATABASE_PORT}/postgres`;
// A second company that global-setup seeds with a copy of the demo data.
export const TEST_SEEDED_ORG_ID = "org_test_seeded_company";

// The dedicated database of the test run's one enterprise company: a second, separate Postgres.
export const TEST_DEDICATED_PORT = 54330;
export const TEST_DEDICATED_URL = `postgresql://postgres:postgres@127.0.0.1:${TEST_DEDICATED_PORT}/postgres`;
