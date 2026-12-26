import { main } from "../dist/src/cli.js";

// This only observes a page. Set CCNEED_DIVE_MODEL and CCNEED_DIVE_ENDPOINT
// before using a model-backed task runtime.
await main(["observe", "https://example.com", "--json"]);
