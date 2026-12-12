// Preload for the dori image CLI subprocess: every request is written to DORI_TEST_FETCH_LOG and fails, so a test can
// count requests (none may leave before a login refusal) and no request reaches the network.
import { appendFileSync } from "node:fs";

const log = process.env["DORI_TEST_FETCH_LOG"];
if (!log) throw new Error("image-fetch-counter needs DORI_TEST_FETCH_LOG");
const counting = async (input: string | Request | URL): Promise<Response> => {
  appendFileSync(log, `${String(input)}\n`);
  throw new Error("IMAGE_TEST_NO_NETWORK");
};
globalThis.fetch = Object.assign(counting, { preconnect: fetch.preconnect });
