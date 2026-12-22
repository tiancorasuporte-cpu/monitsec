// Teste do fluxo da fila de alarmes contra o simulador (scripts/mock-hpp.js na porta 9099).
import { writeFileSync } from 'node:fs';
import { HppClient, CloudIsapiClient, cloudMessageToAlert } from '../src/hikcloud.js';

const base = 'http://localhost:9099';
const hpp = new HppClient({ appKey: 'teste', secretKey: 'teste', baseUrl: base });
await hpp.subscribeAlarms();
console.log('assinatura ok');

await fetch(`${base}/mock/alarm`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"channelNo":2}' });
const { list, batchId } = await hpp.pullMessages();
const alert = cloudMessageToAlert(list[0]);
console.log('alerta:', { serial: alert.serial, eventType: alert.eventType, channel: alert.channel, channelName: alert.channelName, pictureUrls: alert.pictureUrls });

const client = new CloudIsapiClient(hpp, alert.serial);
const img = await client.image(alert.pictureUrls[0]);
writeFileSync('data/test-hpp-decrypt.jpg', img.content);
console.log('imagem decifrada:', img.mime, img.content.length, 'bytes');

await hpp.completeMessages(batchId);
console.log('confirmados no simulador:', await (await fetch(`${base}/mock/confirmed`)).json(), 'batchId', batchId);

const json = cloudMessageToAlert({ formatType: 'JSON', deviceSerial: 'K49784531', alarmData: '{"deviceSerial":"K49784531","dateTime":"2026-12-18T10:00:00Z","eventType":"deviceoffline","eventDescription":"offline"}' });
console.log('JSON deviceoffline:', json.serial, json.eventType, json.dateTime);
