// Ask the PostgreSQL at $TEST_POSTGRES_URL whether it speaks TLS, which only a
// running PostgreSQL answers: one byte, "S" or "N". Prints the byte and exits
// 0, or prints why and exits 1. Copied into the repository the sandbox tests
// check out, so it runs inside seatbelt() as the agent's own test would.
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { connect } from 'node:net';
import process from 'node:process';
import { URL } from 'node:url';

const url = new URL(process.env.TEST_POSTGRES_URL ?? '');
const socket = connect({ host: url.hostname, port: Number(url.port) });
const fail = (why) => {
  console.log(`no answer from ${url.host}: ${why}`);
  process.exit(1);
};
socket.setTimeout(5000, () => fail('timeout'));
socket.on('error', (error) => fail(error.code ?? error.message));
socket.on('connect', () => {
  // SSLRequest: length 8, then the code 80877103.
  const request = Buffer.alloc(8);
  request.writeInt32BE(8, 0);
  request.writeInt32BE(80877103, 4);
  socket.write(request);
});
socket.on('data', (data) => {
  const reply = data.toString('latin1', 0, 1);
  if (reply !== 'S' && reply !== 'N') fail(`unexpected reply ${JSON.stringify(reply)}`);
  console.log(reply);
  process.exit(0);
});
socket.on('end', () => fail('closed'));
