// Mostra a paginação crua da lista de equipamentos do Hik-Partner Pro (usa as credenciais salvas no painel).
import { DatabaseSync } from 'node:sqlite';
import { HppClient, ENDPOINTS } from '../src/hikcloud.js';

const db = new DatabaseSync('data/monitsec.db');
const get = (k) => db.prepare('SELECT value FROM settings WHERE key = ?').get(k)?.value;
const hpp = new HppClient({ appKey: get('hpp.appKey'), secretKey: get('hpp.secretKey'), baseUrl: get('hpp.baseUrl') });

const seen = new Set();
for (let page = 1; page <= 3; page++) {
  const data = await hpp.call(ENDPOINTS.deviceList, { page, pageSize: 100 });
  const list = data?.deviceList || data?.list || data?.devices || data?.rows || (Array.isArray(data) ? data : []);
  const keys = Object.keys(data || {}).filter((k) => !Array.isArray(data[k]));
  const serials = list.map((d) => d.deviceSerial || d.serial || d.devSerial);
  const repeated = serials.filter((s) => seen.has(s)).length;
  serials.forEach((s) => seen.add(s));
  console.log(`página ${page}: ${list.length} itens, ${repeated} repetidos, campos:`, JSON.stringify(Object.fromEntries(keys.map((k) => [k, data[k]]))));
  if (!list.length) break;
}
console.log('únicos:', seen.size);
console.log('listDevices():', (await hpp.listDevices()).length);
