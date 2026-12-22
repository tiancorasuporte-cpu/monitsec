// Mostra por N segundos os alertas ativos que o DVR publica no alertStream.
// Uso: node scripts/watch-alerts.js <host> <usuario> <senha> [segundos]
import { IsapiClient } from '../src/isapi.js';

const [host, username, password, seconds = '60'] = process.argv.slice(2);
const client = new IsapiClient({ host, username, password });
const abort = new AbortController();
setTimeout(() => abort.abort(), Number(seconds) * 1000);

try {
  await client.alertStream(
    (a) => {
      if (a.eventState === 'active') console.log(new Date().toLocaleTimeString(), a.eventType, 'canal', a.channel, a.channelName || '');
    },
    { signal: abort.signal }
  );
} catch (err) {
  if (!abort.signal.aborted) console.error(err.message);
}
console.log('fim');
