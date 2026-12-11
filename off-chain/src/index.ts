// Library entry point. Re-exports the framework-agnostic core so the package
// can be imported from a backend or a frontend:
//
//   import { Klok, ProtocolSettings, orderLimit } from "klok-off-chain";
//
// Node-only helpers (reading configuration from the environment, building a
// wallet from a mnemonic, reading and writing deployment records) live behind
// the "klok-off-chain/node" subpath so they never reach a browser bundle.
export * from "./klok.js";
export * from "./protocol.js";
export * from "./settings.js";
export * from "./solver.js";
