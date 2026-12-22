// Envia mensagens SIA DC-09 de teste ao receptor do MonitSec, como o Hik IP Receiver Pro faria.
// Uso: node scripts/send-dc09.js [host=127.0.0.1] [porta=1025] [conta=1234] [url-imagem]
import net from 'node:net';
import { frame, parseFrame } from '../src/dc09.js';

const [host = '127.0.0.1', port = '1025', account = '1234', imageUrl] = process.argv.slice(2);
const now = new Date();
const pad = (n) => String(n).padStart(2, '0');
const ts = `_${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}:${pad(now.getUTCSeconds())},${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())}-${now.getUTCFullYear()}`;
const verify = imageUrl ? `[V${imageUrl}]` : '';

const messages = [
  `"NULL"0001R0L0#${account}[]`,
  `"ADM-CID"0002R0L0#${account}[#${account}|1130 01 003]${verify}[ICAMERA FRENTE]${ts}`,
  `"SIA-DCS"0003R0L0#${account}[#${account}|Nri1/TA05]${ts}`,
  `"ADM-CID"0004R0L0#${account}[#${account}|1602 00 000]${ts}`,
];

const sock = net.connect(Number(port), host);
let pending = messages.length;
sock.setEncoding('latin1');
sock.on('data', (d) => {
  for (const raw of d.split('\r').filter((s) => s.trim())) {
    const ack = parseFrame(raw);
    console.log('resposta:', ack?.token, 'seq', ack?.seq, 'CRC ok:', ack?.crcOk);
    if (--pending === 0) sock.end();
  }
});
sock.on('connect', () => messages.forEach((m) => sock.write(frame(m))));
sock.on('error', (err) => console.error('erro:', err.message));
