// Receptor SIA DC-09 (SIA-DCS / ADM-CID) por TCP: recebe os alarmes que o Hik IP Receiver Pro (ou outro
// receptor/painel) repassa à central e os grava como eventos. Mensagens cifradas ("*SIA-DCS") não são suportadas.
import net from 'node:net';
import { CATEGORIES } from './parser.js';

// CRC-16/ARC (polinômio 0xA001 refletido, início 0), usado pelo DC-07/DC-09.
export function crc16(str) {
  let crc = 0;
  for (const byte of Buffer.from(str, 'latin1')) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = crc & 1 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

export function frame(body) {
  return `\n${crc16(body)}0${body.length.toString(16).toUpperCase().padStart(3, '0')}${body}\r`;
}

const FRAME_RE = /^([0-9A-Fa-f]{4})0([0-9A-Fa-f]{3})("(\*?)([A-Z0-9-]+)"(\d{4})(R[0-9A-Fa-f]{0,6})?(L[0-9A-Fa-f]{0,6})?#([0-9A-Fa-f]{3,16})\[(.*)$)/s;

export function parseFrame(raw) {
  const m = raw.replace(/^\n/, '').match(FRAME_RE);
  if (!m) return null;
  const [, crc, len, body, encrypted, token, seq, rcvr = '', pref = '', account, rest] = m;
  const tail = `[${rest}`;
  const ts = tail.match(/_(\d\d:\d\d:\d\d,\d\d-\d\d-\d{4})$/);
  const blocks = [...(ts ? tail.slice(0, ts.index) : tail).matchAll(/\[([^\]]*)\]/g)].map((b) => b[1]);
  const extended = {};
  for (const b of blocks.slice(1)) {
    const id = b[0];
    if (/[G-Z]/.test(id)) (extended[id] ||= []).push(b.slice(1));
  }
  return {
    crcOk: crc.toUpperCase() === crc16(body) && parseInt(len, 16) === body.length,
    encrypted: Boolean(encrypted),
    token, seq, rcvr, pref, account,
    data: blocks[0] ?? '',
    extended,
    timestamp: ts?.[1] ?? null,
  };
}

export function ackFor(msg, type = 'ACK') {
  return frame(`"${type}"${msg.seq}${msg.rcvr}${msg.pref}#${msg.account}[]`);
}

// Contact ID (ADM-CID): <q><eee> <gg> <zzz>, q = 1 novo / 3 restauração / 6 status anterior.
// Em sobreposição, vale a última regra que casar (as mais específicas ficam depois).
const CID = [
  [/^11[0-8]/, ['alarm_input', 'Incêndio']],
  [/^12[0-9]/, ['intrusion', 'Pânico / coação']],
  [/^13[0-9]/, ['intrusion', 'Intrusão (zona)']],
  [/^14[0-9]/, ['alarm_input', 'Alarme geral']],
  [/^15[0-9]|^16[0-9]/, ['alarm_input', 'Alarme 24 h']],
  [/^14[45]|^383|^137/, ['tamper', 'Sabotagem / tamper']],
  [/^30[0-9]/, ['other', 'Falha no sistema']],
  [/^301/, ['other', 'Falta de energia (AC)']],
  [/^302|^309|^384/, ['other', 'Bateria baixa']],
  [/^35[0-9]|^37[0-9]/, ['disconnect', 'Falha de comunicação']],
  [/^38[0-9]/, ['other', 'Falha de sensor']],
  [/^40[0-9]|^44[0-9]/, ['other', 'Arme / desarme']],
  [/^57[0-9]/, ['other', 'Zona anulada (bypass)']],
  [/^60[0-9]/, ['test', 'Teste periódico']],
];

function classifyCid(code) {
  let found = null;
  for (const [re, val] of CID) if (re.test(code)) found = val;
  return found;
}

// SIA (DC-03): duas letras; a segunda costuma indicar alarme (A), restauração (R), falha (T) ou anulação (B).
const SIA = {
  BA: ['intrusion', 'Intrusão'], BR: ['reconnect', 'Intrusão restaurada'], BT: ['other', 'Falha de zona'],
  FA: ['alarm_input', 'Incêndio'], PA: ['intrusion', 'Pânico'], HA: ['intrusion', 'Coação / assalto'], MA: ['alarm_input', 'Emergência médica'],
  TA: ['tamper', 'Sabotagem / tamper'], TR: ['reconnect', 'Tamper restaurado'], UA: ['alarm_input', 'Alarme'],
  AT: ['other', 'Falta de energia (AC)'], AR: ['reconnect', 'Energia restaurada'], YT: ['other', 'Bateria baixa'], YR: ['reconnect', 'Bateria restaurada'],
  YC: ['disconnect', 'Falha de comunicação'], YK: ['reconnect', 'Comunicação restaurada'], YS: ['disconnect', 'Falha de comunicação'],
  OP: ['other', 'Desarme'], CL: ['other', 'Arme'], RP: ['test', 'Teste periódico'], RX: ['test', 'Teste manual'], BB: ['other', 'Zona anulada (bypass)'],
};

export function describe(msg) {
  const payload = msg.data.replace(/^#[0-9A-Fa-f]+\|/, '');
  if (msg.token === 'ADM-CID') {
    const m = payload.match(/([136])(\d{3})\s*(\d{2})\s*(\d{3})/);
    if (!m) return { category: 'other', label: `Contact ID ${payload}`, code: payload };
    const [, q, code, group, zone] = m;
    const [category, label] = classifyCid(code) || ['other', `Evento Contact ID ${code}`];
    const restore = q === '3';
    return {
      category: restore && category !== 'test' ? 'reconnect' : category,
      label: restore ? `${label} (restaurado)` : label,
      code: `${q}${code}`, group, zone: String(Number(zone)),
    };
  }
  const m = payload.replace(/^N/, '').match(/(?:ri(\d+))?\/?([A-Z]{2})(\d*)/);
  if (!m) return { category: 'other', label: `SIA ${payload}`, code: payload };
  const [, group, code, zone] = m;
  const [category, label] = SIA[code] || [code.endsWith('R') ? 'reconnect' : 'other', `Evento SIA ${code}`];
  return { category, label, code, group, zone: zone ? String(Number(zone)) : null };
}

// Serviço do receptor: servidor TCP (cada conexão pode mandar várias mensagens, separadas por CR),
// com estado para o painel. Porta e ativação ficam salvas no banco e podem mudar sem reiniciar.
export function createDc09Service(cfg, { db, bus, saveEvent, log }) {
  const saved = db.getSetting('dc09.port');
  const settings = {
    enabled: db.getSetting('dc09.enabled') !== '0' && Boolean(Number(saved ?? cfg.port)),
    port: Number(saved ?? cfg.port) || 1025,
  };
  const state = { listening: false, error: null, received: 0, lastMessageAt: null, lastMessage: null, peers: new Map() };
  let server = null;
  let onHttp = null;

  const status = () => ({
    ...settings,
    listening: state.listening,
    error: state.error,
    received: state.received,
    lastMessageAt: state.lastMessageAt,
    lastMessage: state.lastMessage,
    connections: [...state.peers.values()],
  });
  const changed = () => bus.emit('dc09', status());

  function onConnection(sock) {
    const ip = sock.remoteAddress?.replace(/^::ffff:/, '');
    const peer = `${ip}:${sock.remotePort}`;
    state.peers.set(peer, { ip, connectedAt: new Date().toISOString(), lastMessageAt: null });
    changed();
    let buffer = '';
    let mode = '';
    sock.setEncoding('latin1');
    sock.setTimeout(10 * 60e3, () => sock.destroy());
    sock.on('error', () => {});
    sock.on('close', () => {
      state.peers.delete(peer);
      changed();
    });
    sock.on('data', (chunk) => {
      if (!mode) mode = /^(GET|POST|PUT|HEAD|DELETE|OPTIONS) /.test(chunk) ? 'http' : 'sia';
      if (mode === 'http') {
        buffer += chunk;
        const split = buffer.indexOf('\r\n\r\n');
        if (split < 0) return;
        const head = buffer.slice(0, split);
        const body = buffer.slice(split + 4);
        const length = Number(head.match(/content-length:\s*(\d+)/i)?.[1] || 0);
        if (body.length < length) return;
        const [requestLine] = head.split('\r\n');
        const [method, url] = requestLine.split(' ');
        log.info(`[dc09] HTTP ${method} ${url} de ${peer}`);
        const req = { method, url, originalUrl: url, socket: sock, headers: {} };
        let status = 200;
        let headers = { 'Content-Type': 'application/json; charset=utf-8' };
        const res = {
          writeHead(code, extra) {
            status = code;
            headers = { ...headers, ...(extra || {}) };
          },
          end(payload) {
            const data = Buffer.from(payload || '');
            const lines = [`HTTP/1.1 ${status} OK`];
            const sent = { ...headers, 'Content-Length': data.length };
            for (const [key, value] of Object.entries(sent)) lines.push(`${key}: ${value}`);
            sock.end(`${lines.join('\r\n')}\r\n\r\n${data.toString('latin1')}`);
          },
        };
        const done = onHttp || ((_req, response) => {
          response.end('{"errorCode":1,"errorMsg":"ok","statusCode":1,"statusString":"OK","subStatusCode":"ok"}');
        });
        Promise.resolve(done(req, res, body.slice(0, length))).catch((err) => {
          log.warn(`[dc09] comando HTTP de ${peer}: ${err.message}`);
          if (!sock.writableEnded) sock.end('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n');
        });
        mode = 'http-done';
        return;
      }
      if (mode !== 'sia') return;
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\r')) >= 0) {
        const raw = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (raw.trim()) handle(raw, sock, peer).catch((err) => log.error('[dc09] erro ao tratar mensagem:', err));
      }
      if (buffer.length > 64 * 1024) buffer = '';
    });
  }

  async function handle(raw, sock, peer) {
    const msg = parseFrame(raw);
    const now = new Date().toISOString();
    state.received++;
    state.lastMessageAt = now;
    state.lastMessage = raw.replace(/^\n/, '').slice(0, 300);
    if (state.peers.has(peer)) state.peers.get(peer).lastMessageAt = now;
    changed();
    if (!msg) {
      log.warn(`[dc09] mensagem inválida de ${peer}: ${JSON.stringify(raw.slice(0, 120))}`);
      return;
    }
    if (!msg.crcOk) {
      log.warn(`[dc09] CRC/tamanho inválido de ${peer} (conta ${msg.account}); respondendo NAK`);
      sock.write(ackFor(msg, 'NAK'));
      return;
    }
    if (msg.encrypted) {
      log.warn(`[dc09] mensagem cifrada de ${peer} (conta ${msg.account}): desative a criptografia no emissor`);
      sock.write(ackFor(msg, 'DUH'));
      return;
    }
    sock.write(ackFor(msg));
    const device = db.deviceForArcAccount(msg.account, msg.extended.I?.[0]);
    db.touchDeviceSeen(device.id);
    if (msg.token === 'NULL') return;

    const info = describe(msg);
    if (info.category === 'test') return;

    const links = (msg.extended.V || []).flatMap((v) => v.split(/,(?=https?:)/)).map((u) => u.trim()).filter(Boolean);
    const images = [];
    for (const url of links) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
        const mime = res.headers.get('content-type') || '';
        if (res.ok && mime.startsWith('image/')) images.push({ content: Buffer.from(await res.arrayBuffer()), mime });
        else await res.body?.cancel();
      } catch (err) {
        log.warn(`[dc09] link de verificação indisponível (${err.message}): ${url}`);
      }
    }

    const text = [msg.extended.I?.[0], msg.extended.L?.[0]].filter(Boolean).join(' · ');
    saveEvent(
      {
        deviceId: device.id,
        eventType: info.label,
        category: CATEGORIES[info.category] ? info.category : 'other',
        channel: info.zone ? `Z${info.zone}` : null,
        cameraName: text || null,
        eventTime: msg.timestamp ? dc09Time(msg.timestamp) : null,
        eventTimeRaw: msg.timestamp,
        subject: `${msg.token} conta ${msg.account}`,
        body: [`Código ${info.code}${info.group ? ` · partição ${Number(info.group)}` : ''}${info.zone ? ` · zona ${info.zone}` : ''}`,
          `Mensagem: ${msg.data}`, ...links.map((u) => `Verificação: ${u}`)].join('\n'),
        senderIp: peer.split(':')[0],
      },
      images
    );
  }

  function stop() {
    if (!server) return Promise.resolve();
    const s = server;
    server = null;
    state.listening = false;
    return new Promise((resolve) => s.close(() => resolve()));
  }

  function start() {
    if (!settings.enabled || server) return;
    server = net.createServer(onConnection);
    server.on('error', (err) => {
      state.listening = false;
      state.error = err.code === 'EADDRINUSE' ? `A porta ${settings.port} já está em uso por outro programa` : err.message;
      log.error(`[dc09] não foi possível escutar na porta ${settings.port}: ${err.message}`);
      server = null;
      changed();
    });
    server.listen(settings.port, '0.0.0.0', () => {
      state.listening = true;
      state.error = null;
      log.info(`[dc09] receptor SIA DC-09 na porta ${settings.port}`);
      changed();
    });
  }

  return {
    status,
    setHttpHandler(fn) {
      onHttp = fn;
    },
    start,
    async configure({ enabled, port }) {
      const p = Number(port ?? settings.port);
      if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error('Porta inválida');
      settings.enabled = Boolean(enabled);
      settings.port = p;
      db.setSetting('dc09.enabled', settings.enabled ? '1' : '0');
      db.setSetting('dc09.port', String(p));
      await stop();
      state.error = null;
      if (settings.enabled) {
        start();
        await new Promise((r) => setTimeout(r, 300));
      } else {
        log.info('[dc09] receptor desativado');
      }
      changed();
      return status();
    },
  };
}

// "HH:MM:SS,MM-DD-YYYY" em GMT.
function dc09Time(ts) {
  const m = ts.match(/(\d\d):(\d\d):(\d\d),(\d\d)-(\d\d)-(\d{4})/);
  return m ? `${m[6]}-${m[4]}-${m[5]}T${m[1]}:${m[2]}:${m[3]}Z` : null;
}
