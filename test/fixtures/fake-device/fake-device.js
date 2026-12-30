// A fake fleet-dash device as a real program. It prints spec 4.5 lines on standard output.
//
//   node fake-device.js '<json options>'      or      FLEET_FAKE_DEVICE='<json options>' node fake-device.js
//
// The options are the FakeOptions of core.js (kind, series, values, failed, ...) plus:
//   watchStdin: true  -> end when standard input ends, like the real Windows collector does when
//                        the SSH client goes away (default false)
// It reads nothing else and writes nothing but its standard output / error.

import { FakeDeviceCore } from './core.js';

const raw = process.env.FLEET_FAKE_DEVICE ?? process.argv[2] ?? '{}';
let options;
try {
  options = JSON.parse(raw);
} catch {
  process.stderr.write('fake-device: options are not JSON\n');
  process.exit(2);
}

const core = new FakeDeviceCore(options, {
  write: (line) => process.stdout.write(`${line}\n`),
  writeErr: (text) => process.stderr.write(text),
  exit: (code) => process.stderr.write('', () => process.exit(code)),
});

if (options.watchStdin) {
  process.stdin.on('end', () => { core.stop(); process.exit(0); });
  process.stdin.on('error', () => { core.stop(); process.exit(0); });
  process.stdin.resume();
}
process.stdout.on('error', () => process.exit(0)); // the reader went away
process.on('SIGTERM', () => { core.stop(); process.exit(0); });
process.on('SIGHUP', () => { core.stop(); process.exit(0); });
core.start();
