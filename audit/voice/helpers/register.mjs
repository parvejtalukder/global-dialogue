// Registers the test-only loader (run with: node --import ./audit/voice/helpers/register.mjs ...)
import { register } from "node:module";
register("./aliasLoader.mjs", import.meta.url);
