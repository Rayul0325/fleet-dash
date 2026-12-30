// hub/connect: connection and collection manager. See README.md.
export { createConnectionManager, ConnectionManager, MANAGER_EVENTS } from './manager.js';
export { makeHostNames, readSshHostNames } from './sshconfig.js';
export { buildSshArgs, classifySshFailure, parseProbeOutput, PROBE_COMMAND, SSH_BINARY } from './ssh.js';
export { nextRetryDelay, isFastName } from './runner.js';
export { HELPER_REASONS } from './helper.js';
