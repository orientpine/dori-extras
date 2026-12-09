// The 644d key has no-port-forwarding, so each local connection on 127.0.0.1:VC_RELAY_PORT (18780) is carried over one
// ssh command's stdin/stdout to 644d's 127.0.0.1:8780 only (lead OK hc:t5r: fixed target, no general proxy).
import './dvc-env.mjs';
import net from 'node:net';
import { spawn } from 'node:child_process';

const KEY = process.env.DVC_SSH_KEY;
const REMOTE = process.env.DVC_HOST_ANSWER;
const PIPE = "scratch/discord-voice-call/venv/bin/python -c \"import socket,sys,threading\ns=socket.create_connection(('127.0.0.1',8780))\ndef up():\n  while (b:=sys.stdin.buffer.read1(65536)): s.sendall(b)\n  s.shutdown(socket.SHUT_WR)\nthreading.Thread(target=up,daemon=True).start()\nwhile (b:=s.recv(65536)): sys.stdout.buffer.write(b); sys.stdout.buffer.flush()\"";

const live = new Set();
const quit = () => { for (const c of live) c.kill(); process.exit(0); };
process.on('SIGTERM', quit);
process.on('SIGINT', quit);

net.createServer((sock) => {
  const ssh = spawn('ssh', ['-i', KEY, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', REMOTE, PIPE], { stdio: ['pipe', 'pipe', 'ignore'] });
  live.add(ssh);
  ssh.on('exit', () => live.delete(ssh));
  sock.setNoDelay(true);
  sock.pipe(ssh.stdin);
  ssh.stdout.pipe(sock);
  const end = () => { sock.destroy(); ssh.kill(); };
  sock.on('close', end);
  sock.on('error', end);
  ssh.on('exit', end);
}).listen(Number(process.env.VC_RELAY_PORT ?? 18780), '127.0.0.1'); // a second install on this host (옥돌) takes its own port
