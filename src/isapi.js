// Cliente mínimo para a API ISAPI da Hikvision (HTTP com autenticação Digest).
import crypto from 'node:crypto';

const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');

export class IsapiAuthError extends Error {}

function parseChallenge(header) {
  const out = {};
  for (const m of header.matchAll(/(\w+)=(?:"([^"]*)"|([^,\s]*))/g)) out[m[1].toLowerCase()] = m[2] ?? m[3];
  return out;
}

export class IsapiClient {
  constructor({ host, port = 80, username, password, https = false }) {
    this.base = `${https ? 'https' : 'http'}://${host}:${port}`;
    this.username = username;
    this.password = password;
    this.nc = 0;
  }

  authHeader(method, uri, challengeHeader) {
    if (/^basic/i.test(challengeHeader)) {
      return `Basic ${Buffer.from(`${this.username}:${this.password}`).toString('base64')}`;
    }
    const c = parseChallenge(challengeHeader);
    const nc = (++this.nc).toString(16).padStart(8, '0');
    const cnonce = crypto.randomBytes(8).toString('hex');
    const ha1 = md5(`${this.username}:${c.realm}:${this.password}`);
    const ha2 = md5(`${method}:${uri}`);
    const qop = c.qop ? 'auth' : null;
    const response = qop ? md5(`${ha1}:${c.nonce}:${nc}:${cnonce}:${qop}:${ha2}`) : md5(`${ha1}:${c.nonce}:${ha2}`);
    return [
      `Digest username="${this.username}"`,
      `realm="${c.realm}"`,
      `nonce="${c.nonce}"`,
      `uri="${uri}"`,
      'algorithm=MD5',
      `response="${response}"`,
      c.opaque !== undefined && `opaque="${c.opaque}"`,
      qop && `qop=${qop}`,
      qop && `nc=${nc}`,
      qop && `cnonce="${cnonce}"`,
    ]
      .filter(Boolean)
      .join(', ');
  }

  async request(path, { method = 'GET', body, headers = {}, timeout = 15000, signal } = {}) {
    const url = this.base + path;
    const mkSignal = () => (signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout));
    let res = await fetch(url, { method, body, headers, signal: mkSignal() });
    if (res.status !== 401) return res;

    const challenge = res.headers.get('www-authenticate') || '';
    await res.body?.cancel();
    res = await fetch(url, {
      method,
      body,
      headers: { ...headers, Authorization: this.authHeader(method, path, challenge) },
      signal: mkSignal(),
    });
    if (res.status === 401) {
      await res.body?.cancel();
      throw new IsapiAuthError('Usuário ou senha inválidos');
    }
    return res;
  }

  async text(path, opts) {
    const res = await this.request(path, opts);
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status} em ${path}: ${xmlValue(text, 'statusString') || text.slice(0, 120)}`);
    return text;
  }

  async deviceInfo() {
    const xml = await this.text('/ISAPI/System/deviceInfo');
    return {
      name: xmlValue(xml, 'deviceName'),
      model: xmlValue(xml, 'model'),
      serial: xmlValue(xml, 'serialNumber'),
      firmware: xmlValue(xml, 'firmwareVersion'),
      type: xmlValue(xml, 'deviceType'),
    };
  }

  // Status dos canais IP de um NVR. Retorna null em DVRs analógicos (sem InputProxy).
  async channelStatus() {
    const res = await this.request('/ISAPI/ContentMgmt/InputProxy/channels/status', { timeout: 45000 });
    const xml = await res.text();
    if (res.status === 404 || res.status === 403) return null;
    if (!res.ok) throw new Error(`HTTP ${res.status} ao ler status dos canais`);
    return [...xml.matchAll(/<InputProxyChannelStatus[\s\S]*?<\/InputProxyChannelStatus>/g)].map(([block]) => ({
      id: xmlValue(block, 'id'),
      ip: xmlValue(block, 'ipAddress'),
      online: xmlValue(block, 'online') === 'true',
      detail: xmlValue(block, 'chanDetectResult') || xmlValue(block, 'status'),
    }));
  }

  // Entradas analógicas de um DVR. O firmware não informa o sinal de cada uma, só nome e se está habilitada.
  async analogInputs() {
    const res = await this.request('/ISAPI/System/Video/inputs/channels', { timeout: 45000 });
    if (!res.ok) return [];
    const xml = await res.text();
    return [...xml.matchAll(/<VideoInputChannel\b[\s\S]*?<\/VideoInputChannel>/g)].map(([block]) => ({
      id: xmlValue(block, 'id'),
      name: xmlValue(block, 'name'),
      enabled: xmlValue(block, 'videoInputEnabled') !== 'false',
    }));
  }

  async snapshot(channel) {
    const ch = Number.parseInt(String(channel).replace(/\D/g, ''), 10);
    if (!ch) return null;
    return this.image(`/ISAPI/Streaming/channels/${ch}01/picture`);
  }

  // Baixa uma imagem do equipamento. Aceita caminho ou URL completa (o host da URL é ignorado,
  // porque o NVR informa o próprio IP interno, que pode não ser acessível através de NAT).
  async image(pathOrUrl, timeout = 15000) {
    const path = /^https?:\/\//i.test(pathOrUrl) ? (({ pathname, search }) => pathname + search)(new URL(pathOrUrl)) : pathOrUrl;
    const res = await this.request(path, { timeout });
    const mime = res.headers.get('content-type') || '';
    if (!res.ok || !mime.startsWith('image/')) {
      const text = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status} ${mime}: ${xmlValue(text, 'statusString') || xmlValue(text, 'subStatusCode') || text.slice(0, 80)}`);
    }
    return { content: Buffer.from(await res.arrayBuffer()), mime };
  }

  // Abre o alertStream e chama onAlert para cada <EventNotificationAlert>. Resolve quando a conexão cai.
  async alertStream(onAlert, { signal, onOpen, idleTimeout = 90000 } = {}) {
    const res = await this.request('/ISAPI/Event/notification/alertStream', { signal, timeout: 2 ** 31 - 1 });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`alertStream HTTP ${res.status}`);
    }
    onOpen?.();
    const reader = res.body.getReader();
    let buf = Buffer.alloc(0);
    let idle;
    const resetIdle = () => {
      clearTimeout(idle);
      idle = setTimeout(() => reader.cancel(new Error('alertStream sem dados')).catch(() => {}), idleTimeout);
    };
    resetIdle();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        resetIdle();
        buf = Buffer.concat([buf, value]);
        const view = buf.toString('latin1');
        let consumed = 0;
        const re = /<EventNotificationAlert[\s\S]*?<\/EventNotificationAlert>/g;
        let m;
        while ((m = re.exec(view))) {
          const xml = buf.subarray(m.index, m.index + m[0].length).toString('utf8');
          consumed = m.index + m[0].length;
          try {
            await onAlert(parseAlert(xml));
          } catch (err) {
            console.error('[isapi] erro ao tratar alerta:', err);
          }
        }
        if (consumed) buf = buf.subarray(consumed);
        else if (buf.length > 4 * 1024 * 1024) buf = Buffer.alloc(0);
      }
    } finally {
      clearTimeout(idle);
    }
  }
}

export function xmlValue(xml, tag) {
  const m = xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([^<]*)</${tag}>`));
  return m ? m[1].trim() : null;
}

export function parseAlert(xml) {
  return {
    eventType: xmlValue(xml, 'eventType'),
    eventState: xmlValue(xml, 'eventState'),
    description: xmlValue(xml, 'eventDescription'),
    channel: xmlValue(xml, 'dynChannelID') || xmlValue(xml, 'channelID') || xmlValue(xml, 'inputIOPortID'),
    channelName: xmlValue(xml, 'channelName'),
    dateTime: xmlValue(xml, 'dateTime'),
    activePostCount: Number(xmlValue(xml, 'activePostCount') || 1),
    pictureUrls: [...xml.matchAll(/<(?:bkgUrl|pictureURL|picUrl|imageUrl)>([^<]+)</gi)].map((m) => m[1].trim().replace(/&amp;/g, '&')),
    xml,
  };
}
