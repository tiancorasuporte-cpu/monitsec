// Simula um DVR Hikvision enviando e-mails de alarme/exceção para o MonitSec.
// Uso: npm run test:send            (envia um de cada tipo)
//      npm run test:send -- disconnect
import nodemailer from 'nodemailer';

const port = Number(process.env.SMTP_PORT) || 2525;
const transport = nodemailer.createTransport({
  host: '127.0.0.1',
  port,
  secure: false,
  ignoreTLS: true,
  ...(process.env.SMTP_USER && { auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } }),
});

// Gera um BMP 320x180 com faixas coloridas para servir de "snapshot".
function fakeSnapshot(seed) {
  const w = 320, h = 180, row = w * 3, size = 54 + row * h;
  const buf = Buffer.alloc(size);
  buf.write('BM', 0);
  buf.writeUInt32LE(size, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(w, 18);
  buf.writeInt32LE(h, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  buf.writeUInt32LE(row * h, 34);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = 54 + y * row + x * 3;
      buf[o] = (x + seed * 40) % 256;
      buf[o + 1] = (y * 2 + seed * 70) % 256;
      buf[o + 2] = ((x ^ y) + seed * 25) % 256;
    }
  }
  return buf;
}

const SAMPLES = {
  disconnect: { subject: 'Network Disconnected', type: 'Network Disconnected', camera: null, image: false },
  invalid_channel: { subject: 'Exception', type: 'Video Input/Output Standard Mismatch', camera: 'Camera 03(A3)', image: false },
  video_loss: { subject: 'Video Loss Alarm', type: 'Video Signal Loss', camera: 'Camera 02(A2)', image: true },
  motion: { subject: 'Motion Detection Alarm', type: 'Motion Detected', camera: 'Entrada(D1)', image: true },
  hdd: { subject: 'Exception', type: 'HDD Error', camera: null, image: false },
  pt_motion: { subject: 'Alarme de movimento', type: 'Detecção de movimento', camera: 'Garagem(D4)', image: true, pt: true },
  pt_disconnect: { subject: 'Exceção', type: 'Rede desconectada', camera: null, image: false, pt: true },
};

function hikTime(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())},${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

async function send(name, s, i) {
  const lines = s.pt
    ? [
        'Este é um e-mail gerado automaticamente pelo seu DVR.',
        '',
        `TIPO DE EVENTO:      ${s.type}`,
        `HORA DO EVENTO:      ${hikTime()}`,
        'NOME DO DVR:         DVR Recepcao',
        'N/S DO DVR:          DS-7216HQHI-K20120200202CCWRE87654321WCVU',
        ...(s.camera ? [`NOME DA CÂMERA(NÚM): ${s.camera}`] : []),
      ]
    : [
        'This is an automatically generated e-mail from your DVR.',
        '',
        `EVENT TYPE:        ${s.type}`,
        `EVENT TIME:        ${hikTime()}`,
        'DVR NAME:          Embedded Net DVR',
        'DVR S/N:           DS-7208HQHI-K10820190101CCWRD12345678WCVU',
        ...(s.camera ? [`CAMERA NAME(NUM):  ${s.camera}`] : []),
      ];

  await transport.sendMail({
    from: 'dvr@local',
    to: 'monitsec@local',
    subject: s.subject,
    text: lines.join('\r\n'),
    attachments: s.image
      ? [1, 2, 3].map((n) => ({ filename: `ch${n}_${Date.now()}.bmp`, content: fakeSnapshot(i + n), contentType: 'image/bmp' }))
      : [],
  });
  console.log(`enviado: ${name}`);
}

const only = process.argv[2];
const entries = Object.entries(SAMPLES).filter(([k]) => !only || k === only);
for (const [i, [name, s]] of entries.entries()) await send(name, s, i);
