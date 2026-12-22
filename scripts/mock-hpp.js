// Simulador local do Hik-Partner Pro OpenAPI para testes sem AK/SK reais.
// Repassa o ISAPI "transparente" para um DVR acessível pela rede.
// Uso: node scripts/mock-hpp.js <host-dvr> <usuario> <senha> [porta=9099]
// Disparar alarme de teste: POST http://localhost:9099/mock/alarm {"channelNo":2}
import { createCipheriv, createHash } from 'node:crypto';
import express from 'express';
import { IsapiClient } from '../src/isapi.js';

const [host, username, password, port = '9099'] = process.argv.slice(2);
const dvr = new IsapiClient({ host, username, password });
const info = await dvr.deviceInfo();
const queue = [];
const app = express();
const ok = (data = {}) => ({ errorCode: '0', data });
const authed = (req, res, next) => (req.headers.authorization === 'Bearer mock-token' ? next() : res.json({ errorCode: 'LAP500004' }));

app.post('/api/hpcgw/v1/token/get', express.json(), (req, res) => {
  if (!req.body?.appKey || !req.body?.secretKey) return res.json({ errorCode: 'OPEN000001', message: 'AK/SK inválidos' });
  res.json(ok({ accessToken: 'mock-token', expireTime: Math.floor(Date.now() / 1000) + 7 * 86400, areaDomain: `http://localhost:${port}` }));
});

app.post('/api/hpcgw/v1/device/list', authed, (_req, res) => {
  res.json(ok({ totalCount: 1, deviceList: [{ deviceSerial: info.serial, deviceName: info.name, deviceModel: info.model, onlineStatus: 1, siteName: 'Simulador' }] }));
});

const pictures = new Map();
const confirmed = [];

app.post('/api/hpcgw/v1/mq/subscribe', authed, express.json(), (req, res) => {
  if (req.body?.subType !== 1 || !['all', 'list'].includes(req.body?.subMode)) return res.json({ errorCode: 'LAP000001', message: 'subType/subMode' });
  res.json(ok());
});
app.post('/api/hpcgw/v1/mq/offset', authed, express.json(), (req, res) => {
  confirmed.push(req.body?.batchId);
  res.json(ok());
});
app.post('/api/hpcgw/v1/mq/messages', authed, (_req, res) => res.json(ok({ batchId: String(Date.now()), list: queue.splice(0) })));
app.get('/mock/confirmed', (_req, res) => res.json(confirmed));

// Imagem cifrada como a plataforma faz (cabeçalho hikencodepicture + AES-128-CBC a partir do byte 48).
app.post('/api/hpcgw/v1/alarm/pictureurl', authed, express.json(), (req, res) => {
  const id = [...pictures.keys()].find((k) => req.body?.filePath?.includes(k));
  res.json(ok({ pictureUrl: id ? `http://localhost:${port}/mock/pic/${id}` : '', encrypt: true }));
});
app.get('/mock/pic/:id', (req, res) => res.type('application/octet-stream').send(pictures.get(req.params.id)));

app.post('/mock/alarm', express.json(), async (req, res) => {
  const ch = req.body?.channelNo ?? 1;
  const id = `${Date.now()}`;
  const timestamp = new Date().toISOString().slice(0, 19);
  const checksum = createHash('md5').update(id).digest('hex');
  const jpeg = Buffer.from(await (await dvr.request(`/ISAPI/Streaming/channels/${ch}01/picture`)).arrayBuffer());
  const key = Buffer.from(createHash('sha256').update(checksum + timestamp).digest('hex').slice(0, 16), 'latin1');
  const cipher = createCipheriv('aes-128-cbc', key, Buffer.from([48, 49, 50, 51, 52, 53, 54, 55, 0, 0, 0, 0, 0, 0, 0, 0]));
  pictures.set(id, Buffer.concat([Buffer.from('hikencodepicture'), Buffer.alloc(32), cipher.update(jpeg), cipher.final()]));
  const filePath = `ISAPI_FILES/${info.serial}_${ch}/${id}-${ch}-10000-2$encrypt=2,${timestamp},${checksum}`;
  queue.push({
    formatType: 'XML',
    accountNumber: 'mock',
    deviceSerial: info.serial,
    alarmData: `<?xml version="1.0" encoding="utf-8"?><EventNotificationAlert version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema"><deviceSerial>${info.serial}</deviceSerial><channelID>${ch}</channelID><triggerTime>${timestamp}</triggerTime><eventType>${req.body?.eventType ?? 'VMD'}</eventType><eventDescription>Motion alarm</eventDescription><channelName>Canal ${ch}</channelName><pictureURL>${filePath}</pictureURL></EventNotificationAlert>`,
  });
  res.json({ queued: queue.length });
});

app.all('/api/hpcgw/v1/device/transparent/*', authed, express.raw({ type: '*/*', limit: '10mb' }), async (req, res) => {
  if (req.headers['x-devserial'] !== info.serial) return res.status(404).json({ errorCode: 'DEV404', message: 'device not found' });
  const path = req.originalUrl.replace('/api/hpcgw/v1/device/transparent', '');
  try {
    const r = await dvr.request(path, {
      method: req.method,
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : req.body,
      headers: req.headers['content-type'] ? { 'Content-Type': req.headers['content-type'] } : {},
      timeout: 45000,
    });
    res.status(r.status).type(r.headers.get('content-type') || 'application/octet-stream').send(Buffer.from(await r.arrayBuffer()));
  } catch (err) {
    res.status(502).json({ errorCode: 'DEV_OFFLINE', message: err.message });
  }
});

app.listen(Number(port), () => console.log(`[mock-hpp] simulando Hik-Partner Pro em http://localhost:${port} (DVR ${info.name}, S/N ${info.serial})`));
