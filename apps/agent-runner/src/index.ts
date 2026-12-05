import { installProviderDispatcher } from "@orgops/llm";
import { loop } from "./runner";
import { pathToFileURL } from "node:url";

const entryHref = process.argv[1]
  ? pathToFileURL(process.argv[1]).href
  : "";

if (import.meta.url === entryHref) {
  // Keep provider (and API) connections open between turns; Node's default idle
  // timeout (~4 s) makes most turns pay a fresh TCP + TLS handshake.
  installProviderDispatcher();
  void loop().finally(() => process.exit(0));
}
