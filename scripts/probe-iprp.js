// Uso: node scripts/probe-iprp.js <host> <usuario> <senha> [horas]
// Lê o histórico do Event Monitor do Hik IP Receiver Pro (somente leitura).
import { IsapiClient } from '../src/isapi.js';

const [host, username, password, hours = '24'] = process.argv.slice(2);
const client = new IsapiClient({ host, username, password });

const pad = (n) => String(n).padStart(2, '0');
// A interface envia o horário local com sufixo fixo "+08:00"; o valor em si é o relógio do servidor.
const local = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}+08:00`;
const now = new Date();
const body = {
  SearchDescription: {
    position: 0,
    maxResult: 5,
    accountID: '',
    devSerial: '',
    startTime: local(new Date(now - Number(hours) * 3600e3)),
    stopTime: local(new Date(now.getTime() + 3600e3)),
  },
};

const res = await client.request('/ISAPI/System/ProtocolMgmt/eventMonitor/alarmInfo?format=json', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});
console.log(res.status);
console.log(JSON.stringify(JSON.parse(await res.text()), null, 2).slice(0, 6000));
