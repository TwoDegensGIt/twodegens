// Reads .env (next to package.json) into process.env, if there is one, so
// settings and secrets like DEV_WALLET_SECRET can live in a file that is
// never committed (.gitignore lists it). Anything already set in the
// environment wins over the file. ENV_FILE points at another file;
// ENV_FILE=off skips it (the tests do, so a real key is never loaded there).
// Import it first: other modules read process.env as they load.

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const file = process.env.ENV_FILE || fileURLToPath(new URL('../.env', import.meta.url));
if (process.env.ENV_FILE !== 'off' && existsSync(file)) process.loadEnvFile(file);
