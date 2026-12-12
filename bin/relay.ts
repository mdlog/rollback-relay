// relay - the CLI in src/cli.ts, run through vite-node by ./bin/relay.
import { runCli } from '../src/cli.ts';

process.exitCode = runCli(process.argv.slice(2));
