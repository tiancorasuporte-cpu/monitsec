// Testa caminhos ISAPI (somente GET) em um equipamento pelo repasse do Hik-Partner Pro.
// Uso: node scripts/probe-cloud-isapi.js <serial> [/ISAPI/caminho ...]
import { DatabaseSync } from 'node:sqlite';
import { HppClient, CloudIsapiClient } from '../src/hikcloud.js';

const [serial, ...paths] = process.argv.slice(2);
const db = new DatabaseSync('data/monitsec.db');
const get = (k) => db.prepare('SELECT value FROM settings WHERE key = ?').get(k)?.value;
const hpp = new HppClient({ appKey: get('hpp.appKey'), secretKey: get('hpp.secretKey'), baseUrl: get('hpp.baseUrl') });
const client = new CloudIsapiClient(hpp, serial);

for (const path of paths.length ? paths : [
  '/ISAPI/System/deviceInfo',
  '/ISAPI/ContentMgmt/InputProxy/channels/status',
  '/ISAPI/System/Video/inputs/channels',
  '/ISAPI/Streaming/channels',
]) {
  try {
    const text = await client.text(path);
    console.log(`\n=== ${path} (${text.length} bytes)\n${text.slice(0, 1500)}`);
  } catch (err) {
    console.log(`\n=== ${path} -> ERRO ${err.message}`);
  }
}
