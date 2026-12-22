// Receptor HTTP: o DVR/NVR envia cada alerta (XML/JSON + imagens) para http(s)://<público>/hik/<token>.
// Como a conexão parte do DVR, funciona com o cliente atrás de NAT, sem IP fixo nem VPN.
import http from 'node:http';
import { parseAlert, xmlValue } from './isapi.js';

const MAX_BODY = 30 * 1024 * 1024;
const WATCHDOG_INTERVAL = 30_000;
const SEEN_WRITE_INTERVAL = 30_000;

function parseHeaders(raw) {
  const headers = {};
  for (const line of raw.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return headers;
}

export function parseMultipart(buf, boundary) {
  const delim = Buffer.from(`--${boundary}`);
  const parts = [];
  let pos = buf.indexOf(delim);
  while (pos !== -1) {
    let start = pos + delim.length;
    if (buf[start] === 0x2d && buf[start + 1] === 0x2d) break;
    while (buf[start] === 0x0d || buf[start] === 0x0a) start++;
    const next = buf.indexOf(delim, start);
    const end = next === -1 ? buf.length : next;
    const part = buf.subarray(start, end);
    let headerEnd = part.indexOf('\r\n\r\n');
    let sep = 4;
    if (headerEnd === -1) { headerEnd = part.indexOf('\n\n'); sep = 2; }
    if (headerEnd !== -1) {
      let body = part.subarray(headerEnd + sep);
      if (body.at(-2) === 0x0d && body.at(-1) === 0x0a) body = body.subarray(0, -2);
      else if (body.at(-1) === 0x0a) body = body.subarray(0, -1);
      parts.push({ headers: parseHeaders(part.subarray(0, headerEnd).toString('utf8')), body });
    }
    if (next === -1) break;
    pos = next;
  }
  return parts;
}

function alertFromJson(text) {
  const j = JSON.parse(text);
  const a = j.EventNotificationAlert || j;
  return {
    eventType: a.eventType,
    eventState: a.eventState,
    description: a.eventDescription,
    channel: a.dynChannelID ?? a.channelID ?? a.inputIOPortID ?? null,
    channelName: a.channelName,
    dateTime: a.dateTime,
    activePostCount: Number(a.activePostCount || 1),
    pictureUrls: [],
    xml: JSON.stringify(j, null, 2),
  };
}

// Separa o corpo enviado pelo DVR em alertas e imagens.
export function parsePushBody(contentType, body) {
  const alerts = [];
  const images = [];
  const add = (type, data, filename) => {
    const t = (type || '').toLowerCase();
    if (t.startsWith('image/') || /\.(jpe?g|png|bmp)$/i.test(filename || '')) {
      images.push({ content: data, mime: t.startsWith('image/') ? t : 'image/jpeg', filename });
      return;
    }
    const text = data.toString('utf8').trim();
    if (text.startsWith('{')) alerts.push(alertFromJson(text));
    else for (const m of text.matchAll(/<EventNotificationAlert[\s\S]*?<\/EventNotificationAlert>/g)) alerts.push(parseAlert(m[0]));
  };

  const boundary = contentType.match(/boundary="?([^";]+)"?/i)?.[1];
  if (/multipart\//i.test(contentType) && boundary) {
    for (const p of parseMultipart(body, boundary)) {
      const filename = p.headers['content-disposition']?.match(/filename="?([^";]+)"?/i)?.[1];
      add(p.headers['content-type'], p.body, filename);
    }
  } else {
    add(contentType, body);
  }
  return { alerts, images };
}

export function startPushReceiver(cfg, ctx) {
  const { db, bus, alerts, saveEvent, log } = ctx;
  const lastContact = new Map();
  const keepAliveSeen = new Set();
  const lastSeenWrite = new Map();

  function markContact(device, senderIp) {
    const now = Date.now();
    lastContact.set(device.id, now);
    if (now - (lastSeenWrite.get(device.id) || 0) > SEEN_WRITE_INTERVAL) {
      lastSeenWrite.set(device.id, now);
      db.touchDeviceSeen(device.id);
      db.updateDeviceInfo(device.id, { ip: senderIp });
    }
    if (device.status === 'offline') {
      saveEvent({
        deviceId: device.id, eventType: 'DVR voltou a se comunicar', category: 'reconnect',
        subject: 'Receptor HTTP', body: `O equipamento voltou a enviar dados (IP ${senderIp}).`, senderIp,
      });
    }
    if (device.status !== 'online') {
      db.setDeviceStatus(device.id, 'online', 'Enviando eventos pela internet');
      bus.emit('device', { id: device.id });
    }
  }

  const server = http.createServer((req, res) => {
    const m = req.url.match(/^\/hik\/([a-f0-9]{32})\/?(?:\?.*)?$/i);
    if (req.method !== 'POST' || !m) {
      res.writeHead(404).end();
      return;
    }
    const device = db.findByPushToken(m[1]);
    if (!device) {
      res.writeHead(404).end();
      return;
    }

    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) req.destroy();
      else chunks.push(c);
    });
    req.on('end', async () => {
      res.writeHead(200, { 'Content-Type': 'text/plain' }).end('OK');
      const senderIp = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')
        .split(',')[0].trim().replace(/^::ffff:/, '');
      try {
        const { alerts: list, images } = parsePushBody(req.headers['content-type'] || '', Buffer.concat(chunks));
        markContact(device, senderIp);
        for (const a of list) {
          if (a.eventState !== 'active') keepAliveSeen.add(device.id);
          const cls = alerts.accept(device.id, a);
          if (!cls) continue;
          alerts.save(device, a, cls, images, senderIp);
        }
        if (!list.length) log.warn(`[push] ${device.alias || device.id}: envio sem alerta reconhecido (${req.headers['content-type']}, ${size} bytes)`);
      } catch (err) {
        log.error(`[push] erro ao processar envio de ${senderIp}:`, err);
      }
    });
  });

  // Só gera "sem comunicação" para DVRs que mandam keep-alive; os demais só falam quando há evento.
  setInterval(() => {
    const limit = cfg.offlineAfterMinutes * 60_000;
    for (const device of db.pushDevices()) {
      const last = lastContact.get(device.id);
      if (!last || !keepAliveSeen.has(device.id) || device.status !== 'online' || Date.now() - last < limit) continue;
      db.setDeviceStatus(device.id, 'offline', `Sem contato há mais de ${cfg.offlineAfterMinutes} min`);
      saveEvent({
        deviceId: device.id, eventType: 'DVR sem comunicação', category: 'disconnect', severity: 'critical',
        subject: 'Receptor HTTP', body: `O equipamento parou de enviar dados (nem keep-alive) há mais de ${cfg.offlineAfterMinutes} minutos.`,
        senderIp: device.ip,
      });
      bus.emit('device', { id: device.id });
    }
  }, WATCHDOG_INTERVAL).unref();

  server.on('connection', (socket) => {
    if (process.env.PUSH_DEBUG) log.info(`[push] conexão de ${socket.remoteAddress}`);
  });
  server.on('error', (err) => log.error('[push] erro:', err.message));
  server.listen(cfg.port, () => log.info(`[push] receptor HTTP dos DVRs na porta ${cfg.port}${cfg.publicUrl ? ` (público: ${cfg.publicUrl})` : ''}`));
  return server;
}

// Aponta o "host de notificação HTTP" do DVR para o receptor. url = endereço completo com /hik/<token>.
export async function configureHttpHost(client, url) {
  const u = new URL(url);
  const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(u.hostname);
  const https = u.protocol === 'https:';
  const port = u.port || (https ? 443 : 80);
  const body =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<HttpHostNotificationList version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema"><HttpHostNotification>' +
    `<id>1</id><url>${u.pathname}</url><protocolType>${https ? 'HTTPS' : 'HTTP'}</protocolType>` +
    '<parameterFormatType>XML</parameterFormatType>' +
    (isIp
      ? `<addressingFormatType>ipaddress</addressingFormatType><ipAddress>${u.hostname}</ipAddress>`
      : `<addressingFormatType>hostname</addressingFormatType><hostName>${u.hostname}</hostName>`) +
    `<portNo>${port}</portNo><httpAuthenticationMethod>none</httpAuthenticationMethod>` +
    '</HttpHostNotification></HttpHostNotificationList>';
  const res = await client.request('/ISAPI/Event/notification/httpHosts', {
    method: 'PUT',
    body,
    headers: { 'Content-Type': 'application/xml' },
  });
  const text = await res.text();
  if (!res.ok && https) {
    throw new Error(
      'Este DVR não aceita HTTPS no envio de eventos. Use uma URL http:// — no túnel Cloudflare, desative ' +
        '"Always Use HTTPS" para o subdomínio do receptor (regra de configuração), ou use IP/DDNS com porta redirecionada.'
    );
  }
  if (!res.ok) throw new Error(`O DVR recusou a configuração: ${xmlValue(text, 'statusString') || res.status} ${xmlValue(text, 'subStatusCode') || ''}`);
  return { protocol: https ? 'HTTPS' : 'HTTP', host: u.hostname, port, path: u.pathname };
}
