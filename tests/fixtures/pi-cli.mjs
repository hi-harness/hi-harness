import { fileURLToPath } from 'node:url';

export const piCli = process.env.HH_TEST_PI_COMMAND
  ? { command: process.env.HH_TEST_PI_COMMAND, commandArgs: [] }
  : {
      command: process.execPath,
      commandArgs: [
        fileURLToPath(
          new URL(
            '../../packages/harness-driver-pi/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js',
            import.meta.url,
          ),
        ),
      ],
    };

export const piInstallations = {
  async discover(kind) {
    if (kind === 'pi') return { command: piCli.command, args: piCli.commandArgs };
  },
};
