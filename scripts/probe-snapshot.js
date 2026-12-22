// Testa a captura de snapshot de um canal e, opcionalmente, a foto do evento (bkgUrl).
// Uso: node scripts/probe-snapshot.js <host> <usuario> <senha> <canal> [caminho-da-bkgUrl]
import { IsapiClient } from '../src/isapi.js';

const [host, username, password, channel = '1', bkgPath] = process.argv.slice(2);
const client = new IsapiClient({ host, username, password });

async function probe(label, fn) {
  const t = Date.now();
  try {
    const r = await fn();
    console.log(`${label} -> ${r ? `${r.mime} ${r.content.length} bytes` : 'null'} em ${Date.now() - t}ms`);
  } catch (err) {
    console.log(`${label} -> ERRO ${err.name}: ${err.message} em ${Date.now() - t}ms`);
  }
}

await probe(`snapshot canal ${channel}`, () => client.snapshot(channel));
if (bkgPath) {
  await probe('bkgUrl', async () => {
    const res = await client.request(bkgPath, { timeout: 20000 });
    const content = Buffer.from(await res.arrayBuffer());
    console.log(`  HTTP ${res.status} ${res.headers.get('content-type')}`);
    return { mime: res.headers.get('content-type'), content };
  });
}
