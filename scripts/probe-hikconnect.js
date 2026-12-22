// Uso: node scripts/probe-hikconnect.js <conta> <senha> [serial canal]
// Entra na conta Hik-Connect como o aplicativo e lista os equipamentos (somente leitura).
// Com serial e canal, também pede uma foto da câmera pela nuvem.
import crypto from 'node:crypto';
import fs from 'node:fs';

const [account, password, snapSerial, snapChannel] = process.argv.slice(2);
const FEATURE_CODE = '4f41243847da693a4f356c0486114bc6';
const headers = {
  clientType: '55',
  clientVersion: '7.0.220.1028',
  osVersion: '14',
  netType: 'WIFI',
  clientNo: '',
  appChannel: 'googlePlay',
  customno: '1000002',
  lang: 'en-US',
  featureCode: FEATURE_CODE,
  appId: 'HikConnect2022',
};
let base = 'https://api.hik-connect.com';

async function call(method, path, form) {
  const res = await fetch(base + path, {
    method,
    headers: form ? { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' } : headers,
    body: form ? new URLSearchParams(form) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
}

async function login(redirect = '') {
  const md5 = crypto.createHash('md5').update(password).digest('hex');
  const { publicKey } = await call('GET', '/v3/users/publickey');
  const key = crypto.createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
  const enc = crypto.publicEncrypt({ key, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(`${md5},${Math.floor(Date.now() / 1000)}`));
  const r = await call('POST', '/v3/users/login/v6', {
    account,
    password: enc.toString('base64'),
    featureCode: FEATURE_CODE,
    cuName: Buffer.from('MonitSec').toString('base64'),
    longitude: '',
    latitude: '',
    smsToken: '',
    redirect,
    pushRegisterJson: '[{"channel":99}]',
    pushExtJson: '{"language":"default"}',
    msgType: '0',
    supportSelectRegion: 'false',
    checkSign: 'true',
  });
  const code = r.meta?.code;
  if (code === 1100 && r.loginArea?.apiDomain) {
    base = `https://${r.loginArea.apiDomain}`;
    console.log('região:', base);
    return login('1');
  }
  if (!r.loginSession) throw new Error(`login recusado: código ${code} ${r.meta?.message || ''}`);
  if (r.loginArea?.apiDomain && base === 'https://api.hik-connect.com') base = `https://${r.loginArea.apiDomain}`;
  headers.sessionId = r.loginSession.sessionId;
  if (r.loginUser?.userId) headers.userId = r.loginUser.userId;
  console.log(`login ok (${base})`);
}

await login();
const devices = [];
for (let offset = 0; ; offset += 50) {
  const r = await call('GET', `/v3/userdevices/v1/devices/pagelist?groupId=-1&limit=50&offset=${offset}&filter=CONNECTION,STATUS,KMS`);
  if (r.meta?.code !== 200) throw new Error(`lista: código ${r.meta?.code} ${r.meta?.message || ''}`);
  for (const d of r.deviceInfos || []) {
    const st = r.statusInfos?.[d.deviceSerial] || r.STATUS?.[d.deviceSerial] || {};
    devices.push({ serial: d.deviceSerial, name: d.name, model: d.deviceType, online: d.status === 1, encrypted: st.isEncrypt === 1, channels: d.channelNumber });
  }
  if (!r.page?.hasNext) break;
}
console.log(`${devices.length} equipamento(s):`);
for (const d of devices) console.log(` - ${d.name} | ${d.model} | S/N ${d.serial} | ${d.online ? 'online' : 'offline'}${d.encrypted ? ' | imagem criptografada' : ''} | ${d.channels ?? '?'} canais`);

const alarms = await call('GET', `/v3/alarms/v2/advanced?${new URLSearchParams({ deviceSerials: snapSerial || '', queryType: '-1', limit: '5', stype: '-1' })}`);
console.log('alarmes:', alarms.meta?.code, alarms.meta?.message || '');
for (const a of alarms.alarms || []) console.log(`${a.alarmStartTimeStr} | ${a.deviceSerial} canal ${a.channelNo} ${a.alarmName} | tipo ${a.alarmType} | foto: ${a.picUrl ? 'sim' : 'não'}`);
if (process.env.HC_RAW) console.log(JSON.stringify(alarms.alarms?.[0], null, 1), Object.keys(alarms).filter((k) => k !== 'alarms'), alarms.page);
const first = (alarms.alarms || []).find((a) => a.picUrl);
if (first) {
  const res = await fetch(first.picUrl, { signal: AbortSignal.timeout(20000) });
  const img = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync('tmp/hc_alarme.jpg', img);
  console.log(`foto do alarme: HTTP ${res.status}, ${img.length} bytes, ${img[0] === 0xff && img[1] === 0xd8 ? 'jpeg' : img.subarray(0, 16).toString('latin1')}`);
}

if (snapSerial && snapChannel) {
  const d = devices.find((x) => x.serial === snapSerial);
  const q = new URLSearchParams({ deviceSerial: snapSerial, channelNo: snapChannel || '1', isEncrypted: d?.encrypted ? '1' : '0' });
  const r = await call('PUT', `/v3/devices/security/capture?${q}`);
  const url = r.captureInfo?.picUrl;
  if (r.meta?.code !== 200 || !url) throw new Error(`foto: código ${r.meta?.code} ${r.meta?.message || ''}`);
  const img = Buffer.from(await (await fetch(url)).arrayBuffer());
  const file = `tmp/hc_${snapSerial}_${snapChannel || 1}.jpg`;
  fs.writeFileSync(file, img);
  console.log(`foto salva em ${file} (${img.length} bytes, ${img.subarray(0, 9).toString('latin1') === 'hikencode' ? 'CRIPTOGRAFADA' : 'jpeg'})`);
}
