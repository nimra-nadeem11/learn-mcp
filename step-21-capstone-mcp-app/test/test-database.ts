// Where the tests' throwaway Postgres listens (see test/global-setup.ts).
// A fixed, unusual port, so it never collides with a real Postgres on 5432.
export const TEST_DATABASE_PORT = 54329;
export const TEST_DATABASE_URL = `postgresql://postgres:postgres@127.0.0.1:${TEST_DATABASE_PORT}/postgres`;
// A company that global-setup seeds with the distributor sample data, for tests that
// read a known stock picture without signing anyone up into it.
export const TEST_SEEDED_ORG_ID = "org_test_seeded_company";
