// Conector Hik-Partner Pro OpenAPI V2.15 (nuvem Hikvision): equipamentos autorizados pelos clientes ao parceiro.
//   - POST {base}/api/hpcgw/v1/token/get {appKey, secretKey} -> data.accessToken / expireTime / areaDomain
//   - chamadas seguintes no areaDomain com "Authorization: Bearer <token>"; token expirado -> LAP500004
//   - ISAPI repassado ao equipamento: {areaDomain}/api/hpcgw/v1/device/transparent/ISAPI/... + header X-Devserial
//     (só as URIs da lista oficial; /Streaming/channels/N/picture não é aceita)
//   - alarmes: mq/subscribe -> mq/messages (long polling) -> mq/offset {batchId}
import { createDecipheriv, createHash } from 'node:crypto';
import { IsapiClient, parseAlert } from './isapi.js';

const LOGIN_ERRORS = {
  LAP300001: 'AppKey não encontrada.',
  LAP300002: 'a AppKey existe, mas a SecretKey não confere.',
};

export const ENDPOINTS = {
  token: '/api/hpcgw/v1/token/get',
  transparent: '/api/hpcgw/v1/device/transparent',
  mqMessages: '/api/hpcgw/v1/mq/messages',
  mqOffset: '/api/hpcgw/v1/mq/offset',
  deviceList: '/api/hpcgw/v1/device/list',
  alarmSubscribe: '/api/hpcgw/v1/mq/subscribe',
  alarmPictureUrl: '/api/hpcgw/v1/alarm/pictureurl',
};

const TOKEN_EXPIRED = new Set(['LAP500004', 'OPEN000003', 'OPEN000004']);

export class HikCloudError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

export class HppClient {
  constructor({ appKey, secretKey, baseUrl = 'https://api.hik-proconnect.com' }) {
    this.appKey = appKey;
    this.secretKey = secretKey;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = null;
    this.expiresAt = 0;
    this.areaDomain = null;
    this.pending = null;
  }

  get configured() {
    return Boolean(this.appKey && this.secretKey);
  }

  async login() {
    const res = await fetch(this.baseUrl + ENDPOINTS.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appKey: this.appKey, secretKey: this.secretKey }),
      signal: AbortSignal.timeout(20000),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || String(json.errorCode) !== '0' || !json.data?.accessToken) {
      const hint = LOGIN_ERRORS[json.errorCode];
      throw new HikCloudError(`Falha no login do Hik-Partner Pro: ${hint ? `${hint} ` : ''}(${json.errorCode || res.status} ${json.message || json.msg || ''})`.trim(), json.errorCode);
    }
    this.token = json.data.accessToken;
    // expireTime vem em segundos (epoch). Renova com 1 dia de folga.
    const exp = Number(json.data.expireTime) || 0;
    this.expiresAt = (exp > 1e12 ? exp : exp * 1000) || Date.now() + 6 * 86400e3;
    const domain = json.data.areaDomain || this.baseUrl;
    this.areaDomain = (/^https?:\/\//.test(domain) ? domain : `https://${domain}`).replace(/\/+$/, '');
    return { areaDomain: this.areaDomain, expiresAt: new Date(this.expiresAt).toISOString() };
  }

  async ensureToken(force = false) {
    if (!force && this.token && Date.now() < this.expiresAt - 86400e3) return;
    this.pending ??= this.login().finally(() => (this.pending = null));
    await this.pending;
  }

  // Chamada JSON à OpenAPI. Renova o token automaticamente se expirar.
  async call(path, body = {}, { method = 'POST', retry = true, timeout = 20000 } = {}) {
    await this.ensureToken();
    const res = await fetch(this.areaDomain + path, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.token}`, Token: this.token },
      body: method === 'GET' ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
    const json = await res.json().catch(() => ({}));
    const code = String(json.errorCode ?? json.code ?? (res.ok ? '0' : res.status));
    if (TOKEN_EXPIRED.has(code) && retry) {
      await this.ensureToken(true);
      return this.call(path, body, { method, retry: false, timeout });
    }
    if (code !== '0') throw new HikCloudError(`OpenAPI ${path}: ${code} ${json.message || json.msg || ''}`.trim(), code);
    return json.data;
  }

  // Requisição ISAPI repassada pela nuvem ao equipamento (retorna o Response bruto).
  async transparent(serial, isapiPath, { method = 'GET', body, headers = {}, timeout = 30000, signal } = {}) {
    await this.ensureToken();
    const send = () =>
      fetch(this.areaDomain + ENDPOINTS.transparent + isapiPath, {
        method,
        body,
        headers: { ...headers, Authorization: `Bearer ${this.token}`, 'X-Devserial': serial },
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
      });
    let res = await send();
    if (res.status === 401) {
      await res.body?.cancel();
      await this.ensureToken(true);
      res = await send();
    }
    return res;
  }

  async listDevices() {
    const bySerial = new Map();
    for (let page = 1; page <= 50; page++) {
      const data = await this.call(ENDPOINTS.deviceList, { page, pageSize: 100 });
      const list = data?.deviceList || data?.list || data?.devices || data?.rows || (Array.isArray(data) ? data : []);
      const before = bySerial.size;
      for (const raw of list) {
        const d = normalizeCloudDevice(raw);
        bySerial.set(d.serial || `${bySerial.size}`, d);
      }
      const totalPages = Number(data?.totalPage) || Infinity;
      // Para também se a API ignorar a paginação e repetir a mesma página.
      if (!list.length || page >= totalPages || bySerial.size === before) break;
    }
    return [...bySerial.values()];
  }

  subscribeAlarms() {
    return this.call(ENDPOINTS.alarmSubscribe, { subType: 1, subMode: 'all' });
  }

  // Long polling: sem alarmes, a nuvem segura a resposta por ~20 s.
  async pullMessages() {
    const data = await this.call(ENDPOINTS.mqMessages, {}, { timeout: 40000 });
    return { list: data?.list || [], batchId: data?.batchId ?? null };
  }

  completeMessages(batchId) {
    if (!batchId) return null;
    return this.call(ENDPOINTS.mqOffset, { batchId });
  }

  // Imagens "ISAPI_FILES/..." da fila não são baixáveis direto; a nuvem devolve uma URL válida por 2 h.
  async alarmPictureUrl(filePath) {
    const data = await this.call(ENDPOINTS.alarmPictureUrl, { filePath });
    return { url: data?.pictureUrl, encrypted: Boolean(data?.encrypt) };
  }
}

// Imagens cifradas pela plataforma: AES-128-CBC a partir do byte 48, chave = 16 primeiros caracteres
// do SHA-256 (hex) de checksum + timestamp. Cabeçalho fixo "hikencodepicture" nos bytes 0-16.
export function decryptPlatformPicture(buf, checksum, timestamp) {
  if (buf.subarray(0, 16).toString('latin1') !== 'hikencodepicture') return buf;
  const key = Buffer.from(createHash('sha256').update(`${checksum}${timestamp}`).digest('hex').slice(0, 16), 'latin1');
  const iv = Buffer.from([48, 49, 50, 51, 52, 53, 54, 55, 0, 0, 0, 0, 0, 0, 0, 0]);
  const decipher = createDecipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([decipher.update(buf.subarray(48)), decipher.final()]);
}

// Adapta um equipamento da nuvem à interface do IsapiClient (deviceInfo, channelStatus, snapshot, image).
export class CloudIsapiClient extends IsapiClient {
  constructor(hpp, serial) {
    super({ host: 'cloud', username: '', password: '' });
    this.hpp = hpp;
    this.serial = serial;
  }

  request(path, opts = {}) {
    return this.hpp.transparent(this.serial, path, opts);
  }

  // O repasse da nuvem não aceita /Streaming/channels/N/picture; a imagem vem só com o alarme.
  async snapshot() {
    return null;
  }

  // Imagens de alarme: "ISAPI_FILES/..." (pede a URL à nuvem) ou URL pública assinada.
  async image(pathOrUrl, timeout = 20000) {
    let url = pathOrUrl;
    let key = null;
    if (/^ISAPI_FILES\//.test(pathOrUrl)) {
      ({ url } = await this.hpp.alarmPictureUrl(pathOrUrl));
      if (!url) throw new Error('a nuvem não devolveu a URL da imagem');
      // Sufixo "$encrypt=2,<timestamp>,<checksum>" quando a plataforma cifra a imagem.
      const [, mode, timestamp, checksum] = pathOrUrl.match(/\$encrypt=(\d+),([^,]+),([0-9a-f]+)/i) || [];
      if (mode === '2') key = { timestamp, checksum };
    } else if (!/^https?:\/\//i.test(pathOrUrl) || /^https?:\/\/(10|127|172\.(1[6-9]|2\d|3[01])|192\.168)\./.test(pathOrUrl)) {
      return super.image(pathOrUrl, timeout);
    }
    const res = await fetch(url, { signal: AbortSignal.timeout(timeout) });
    if (!res.ok) throw new Error(`HTTP ${res.status} ao baixar a imagem do alarme`);
    let content = Buffer.from(await res.arrayBuffer());
    if (key) content = decryptPlatformPicture(content, key.checksum, key.timestamp);
    if (content.subarray(0, 16).toString('latin1') === 'hikencodepicture') throw new Error('imagem cifrada pelo equipamento (chave de stream)');
    if (content[0] !== 0xff || content[1] !== 0xd8) throw new Error(`conteúdo não é JPEG (${res.headers.get('content-type') || '?'})`);
    return { content, mime: 'image/jpeg' };
  }
}

function pick(obj, ...keys) {
  for (const k of keys) if (obj?.[k] !== undefined && obj[k] !== null && obj[k] !== '') return obj[k];
  return null;
}

export function normalizeCloudDevice(d) {
  return {
    serial: pick(d, 'deviceSerial', 'devSerial', 'serialNo', 'ezvizSerialNo', 'serial'),
    cloudId: pick(d, 'deviceId', 'id'),
    name: pick(d, 'deviceName', 'name', 'alias'),
    model: pick(d, 'deviceModel', 'model', 'deviceType'),
    online: (() => {
      const s = pick(d, 'onlineStatus', 'online', 'status', 'deviceStatus');
      return s === null ? null : s === true || s === 1 || /^(1|true|online)$/i.test(String(s));
    })(),
    site: pick(d, 'siteName', 'areaName', 'site'),
    raw: d,
  };
}

// Converte uma mensagem da fila ({formatType, deviceSerial, alarmData}) para o formato de alerta do sistema.
// alarmData chega como string (XML ou JSON serializado) ou já como objeto.
export function cloudMessageToAlert(m) {
  let data = m.alarmData ?? m;
  if (typeof data === 'string') {
    const text = data.trim();
    if (text.startsWith('<')) {
      return { ...parseAlert(text), serial: m.deviceSerial || xmlTag(text, 'deviceSerial'), eventState: 'active' };
    }
    try {
      data = JSON.parse(text);
    } catch {
      data = { eventDescription: text };
    }
  }
  const pics = [data.pictureURL, data.pictureUrl, data.bkgUrl, data.pictureList, data.pictureInfoList]
    .flat()
    .filter(Boolean)
    .map((p) => (typeof p === 'string' ? p : p.url || p.pictureURL || p.picUrl))
    .filter(Boolean)
    .map((u) => u.replace(/&amp;/g, '&'));
  return {
    serial: m.deviceSerial || pick(data, 'deviceSerial', 'devSerial'),
    eventType: String(pick(data, 'eventType') ?? ''),
    eventState: 'active',
    description: pick(data, 'eventDescription', 'description') || data.CIDEvent?.description,
    channel: pick(data, 'channelID', 'channelId', 'channelNo', 'dynChannelID') ?? data.CIDEvent?.ipcChannel ?? null,
    channelName: pick(data, 'channelName') || data.CIDEvent?.zoneName || null,
    dateTime: pick(data, 'triggerTime', 'dateTime'),
    activePostCount: 1,
    pictureUrls: pics,
    xml: JSON.stringify(m, null, 2),
  };
}

const xmlTag = (xml, tag) => xml.match(new RegExp(`<${tag}>([^<]*)</${tag}>`))?.[1]?.trim() || null;
