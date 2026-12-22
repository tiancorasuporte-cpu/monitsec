// Alarmes com foto pelas contas Hik-Connect (a mesma API do aplicativo; não há API oficial).
// Login como o app 7.0: POST /v3/users/login/v6 com a senha md5 cifrada pela chave pública do servidor;
// código 1100 indica a região (loginArea.apiDomain). A sessão é renovada por PUT /v3/apigateway/login.
// Alarmes: GET /v3/alarms/v2/advanced -> alarms[{ alarmId, deviceSerial, channelNo, alarmName (câmera),
//   sampleName (tipo, ex.: "Intrusion Detection"), alarmStartTime (ms), picUrl (assinada), isEncrypt }]
import crypto from 'node:crypto';
import { CATEGORIES } from './parser.js';

const API = 'https://api.hik-connect.com';
const FEATURE_CODE = '4f41243847da693a4f356c0486114bc6';
const POLL_MS = 10_000;
const PAGE = 50;
const MAX_PAGES = 4;
const OVERLAP_MS = 120_000;

const BASE_HEADERS = {
  clientType: '55',
  clientVersion: '7.0.220.1028',
  osVersion: '14',
  netType: 'WIFI',
  clientNo: '',
  appChannel: 'googlePlay',
  customno: '1000002',
  lang: 'en-US',
  featureCode: FEATURE_CODE,
  appId: 'HikConnect2022',
};

const LOGIN_ERRORS = {
  1013: 'usuário ou senha incorretos',
  1014: 'usuário ou senha incorretos',
  1226: 'usuário ou senha incorretos',
  1015: 'o Hik-Connect pediu um código de verificação (captcha); entre uma vez pelo aplicativo e tente de novo',
  6002: 'a conta exige confirmar um novo aparelho; desative a "vinculação de terminal" no aplicativo Hik-Connect',
};

export class HikConnectClient {
  constructor({ account, password }) {
    this.account = account;
    this.password = password;
    this.base = API;
    this.headers = { ...BASE_HEADERS };
    this.refreshId = null;
    this.expiresAt = 0;
  }

  async request(method, path, form, { auth = true } = {}) {
    const headers = { ...this.headers };
    if (!auth) delete headers.sessionId;
    if (form) headers['Content-Type'] = 'application/x-www-form-urlencoded';
    const res = await fetch(this.base + path, {
      method,
      headers,
      body: form ? new URLSearchParams(form) : undefined,
      signal: AbortSignal.timeout(20000),
    });
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`HTTP ${res.status} do Hik-Connect: ${text.slice(0, 120)}`);
    }
  }

  setSession(sessionId, refreshId) {
    this.headers.sessionId = sessionId;
    this.refreshId = refreshId;
    try {
      this.expiresAt = JSON.parse(Buffer.from(sessionId.split('.')[1], 'base64url')).exp * 1000;
    } catch {
      this.expiresAt = Date.now() + 3600_000;
    }
  }

  async login(redirect = '') {
    const md5 = crypto.createHash('md5').update(this.password).digest('hex');
    const { publicKey } = await this.request('GET', '/v3/users/publickey', null, { auth: false });
    const key = crypto.createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
    const password = crypto
      .publicEncrypt({ key, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(`${md5},${Math.floor(Date.now() / 1000)}`))
      .toString('base64');
    const r = await this.request(
      'POST',
      '/v3/users/login/v6',
      {
        account: this.account,
        password,
        featureCode: FEATURE_CODE,
        cuName: Buffer.from('MonitSec').toString('base64'),
        longitude: '',
        latitude: '',
        smsToken: '',
        redirect,
        pushRegisterJson: '[{"channel":99}]',
        pushExtJson: '{"language":"default"}',
        msgType: '0',
        supportSelectRegion: 'false',
        checkSign: 'true',
      },
      { auth: false }
    );
    const code = r.meta?.code;
    if (code === 1100 && r.loginArea?.apiDomain && !redirect) {
      this.base = `https://${r.loginArea.apiDomain}`;
      return this.login('1');
    }
    if (!r.loginSession) {
      const err = new Error(`Hik-Connect recusou o login: ${LOGIN_ERRORS[code] || `código ${code} ${r.meta?.message || ''}`}`);
      err.code = code;
      err.fatal = code in LOGIN_ERRORS;
      throw err;
    }
    if (r.loginArea?.apiDomain && this.base === API) this.base = `https://${r.loginArea.apiDomain}`;
    if (r.loginUser?.userId) this.headers.userId = r.loginUser.userId;
    this.setSession(r.loginSession.sessionId, r.loginSession.rfSessionId);
    return { apiDomain: this.base };
  }

  async ensureSession() {
    if (this.headers.sessionId && Date.now() < this.expiresAt - 600_000) return;
    if (this.refreshId) {
      const r = await this.request(
        'PUT',
        '/v3/apigateway/login',
        {
          refreshSessionId: this.refreshId,
          featureCode: FEATURE_CODE,
          checkRedirect: 'true',
          cuName: Buffer.from('MonitSec').toString('base64'),
          pushRegisterJson: '[{"channel":99}]',
          pushExtJson: '{"language":"default"}',
        },
        { auth: false }
      ).catch(() => null);
      if (r?.sessionInfo?.sessionId) return this.setSession(r.sessionInfo.sessionId, r.sessionInfo.refreshSessionId);
    }
    await this.login();
  }

  // Repete uma vez com sessão nova se o servidor recusar a atual.
  async get(path) {
    await this.ensureSession();
    let r = await this.request('GET', path);
    if (r.meta?.code !== 200) {
      this.headers.sessionId = null;
      this.refreshId = null;
      await this.ensureSession();
      r = await this.request('GET', path);
    }
    if (r.meta?.code !== 200) throw new Error(`Hik-Connect: código ${r.meta?.code} ${r.meta?.message || ''}`);
    return r;
  }

  async listDevices() {
    // O servidor devolve menos itens que o limit pedido (hoje 8), então o offset avança pelo que veio.
    const out = new Map();
    for (let offset = 0, guard = 0; guard < 500; guard++) {
      const r = await this.get(`/v3/userdevices/v1/devices/pagelist?groupId=-1&limit=50&offset=${offset}&filter=CONNECTION,STATUS`);
      const list = r.deviceInfos || [];
      for (const d of list) out.set(d.deviceSerial, { serial: d.deviceSerial, name: d.name, model: d.deviceType, online: d.status === 1 });
      if (!list.length || !r.page?.hasNext) break;
      offset += list.length;
    }
    return [...out.values()];
  }

  // Câmeras do DVR. signalStatus 2 é canal sem sinal (vaga vazia); os demais estão habilitados.
  async cameras(serial) {
    const r = await this.get(`/v3/userdevices/v1/cameras/info?deviceSerial=${encodeURIComponent(serial)}`);
    return (r.cameraInfos || [])
      .filter((c) => c.channelNo && c.isShow !== 0 && c.deviceChannelInfo?.signalStatus !== 2)
      .map((c) => ({ channel: c.channelNo, name: c.cameraName || '' }))
      .sort((a, b) => a.channel - b.channel);
  }

  async alarms(offset = 0, limit = PAGE) {
    const q = new URLSearchParams({ deviceSerials: '', queryType: '-1', limit: String(limit), stype: '-1', offset: String(offset) });
    return (await this.get(`/v3/alarms/v2/advanced?${q}`)).alarms || [];
  }
}

const TYPE_RULES = [
  [/motion|pir/i, 'motion', 'Detecção de movimento'],
  [/line[- ]?crossing/i, 'intrusion', 'Cruzamento de linha'],
  [/intrusion/i, 'intrusion', 'Detecção de intrusão'],
  [/region entr/i, 'intrusion', 'Entrada em região'],
  [/region exit/i, 'intrusion', 'Saída de região'],
  [/human|vehicle|person|loiter|unattended|object/i, 'intrusion', null],
  [/video ?loss/i, 'video_loss', 'Perda de vídeo'],
  [/tamper|occlu|block/i, 'tamper', 'Sabotagem de vídeo'],
  [/hdd|disk|storage/i, 'hdd', null],
  [/offline|disconnect/i, 'disconnect', null],
  [/alarm input|zone|panic|burglar|fire|smoke/i, 'alarm_input', null],
];

// alarmStartTime vem com o horário local do servidor gravado como se fosse UTC; o relationId
// ("20261218170108-<serial>-<canal>-<tipo>") traz o horário real em UTC.
export function alarmTime(a) {
  const m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)-/.exec(a.relationId || '');
  if (m) return new Date(Date.UTC(m[1], m[2] - 1, m[3], m[4], m[5], m[6])).toISOString();
  return a.alarmStartTime ? new Date(a.alarmStartTime).toISOString() : null;
}

export function classifyHcAlarm(a) {
  const text = a.sampleName || a.alarmMessage || '';
  const [, category, label] = TYPE_RULES.find(([re]) => re.test(text)) || [null, 'other', null];
  return { category, label: label || text || `Alarme ${a.alarmType}` };
}

export function createHikConnectService({ db, bus, saveEvent, log, lookupName }) {
  const load = () => {
    try {
      return JSON.parse(db.getSetting('hc.accounts') || '[]');
    } catch {
      return [];
    }
  };
  const settings = {
    enabled: db.getSetting('hc.enabled') === '1',
    includeMotion: db.getSetting('hc.includeMotion') === '1',
    accounts: load(),
  };
  // Estado por conta: cliente, alarmes já vistos e o horário do último alarme lido.
  const sessions = new Map();
  let timer = null;
  let running = false;
  let generation = 0;

  const sessionFor = (acc) => {
    let s = sessions.get(acc.account);
    if (!s || s.client.password !== acc.password) {
      s = {
        client: new HikConnectClient(acc),
        seen: new Map(),
        cursor: Number(db.getSetting(`hc.cursor.${acc.account}`)) || 0,
        account: acc.account,
        names: new Map(),
        namesAt: 0,
        state: { connected: false, error: null, devices: null, imported: 0, lastEventAt: null },
      };
      sessions.set(acc.account, s);
    }
    return s;
  };

  const status = () => ({
    enabled: settings.enabled,
    includeMotion: settings.includeMotion,
    accounts: settings.accounts.map((a) => ({ account: a.account, hasPassword: Boolean(a.password), ...(sessions.get(a.account)?.state || {}) })),
  });
  const changed = () => bus.emit('hikconnect', status());

  async function deviceName(s, serial) {
    if (!s.names.has(serial) && Date.now() - s.namesAt > 600_000) {
      s.namesAt = Date.now();
      try {
        const list = await s.client.listDevices();
        s.names = new Map(list.map((d) => [d.serial, d]));
        s.state.devices = list.length;
      } catch (err) {
        log.warn(`[hikconnect] lista de equipamentos indisponível (${err.message})`);
      }
    }
    return s.names.get(serial)?.name || (await lookupName?.(serial)) || null;
  }

  async function save(s, a) {
    const { category, label } = classifyHcAlarm(a);
    if (category === 'motion' && !settings.includeMotion) return false;
    let device = db.findIprpDevice(a.deviceSerial);
    if (!device) {
      device = db.createHikConnectDevice({ serial: a.deviceSerial, name: await deviceName(s, a.deviceSerial), account: s.account });
      log.info(`[hikconnect] novo equipamento: ${device.name} (S/N ${a.deviceSerial})`);
    } else if (!device.hc_account) {
      db.setDeviceHcAccount(device.id, s.account);
    }
    db.touchDeviceSeen(device.id);

    const images = [];
    if (a.picUrl && !a.isEncrypt && !a.crypt) {
      try {
        const res = await fetch(a.picUrl, { signal: AbortSignal.timeout(20000) });
        const content = Buffer.from(await res.arrayBuffer());
        if (res.ok && content[0] === 0xff && content[1] === 0xd8) images.push({ content, mime: 'image/jpeg', filename: `alarme_canal${a.channelNo}.jpg` });
        else log.warn(`[hikconnect] foto do alarme ${a.alarmId} indisponível (HTTP ${res.status})`);
      } catch (err) {
        log.warn(`[hikconnect] foto do alarme ${a.alarmId} indisponível (${err.message})`);
      }
    }

    saveEvent(
      {
        deviceId: device.id,
        eventType: label,
        category: CATEGORIES[category] ? category : 'other',
        channel: a.channelNo ? `D${a.channelNo}` : null,
        cameraName: a.alarmName || null,
        eventTime: alarmTime(a),
        eventTimeRaw: a.alarmStartTimeStr,
        subject: a.alarmMessage || label,
        body: [`${a.sampleName || label} · tipo ${a.alarmType} · S/N ${a.deviceSerial} · canal ${a.channelNo}`,
          a.isEncrypt || a.crypt ? 'Foto criptografada no equipamento (precisa do código de verificação).' : null,
          `Conta Hik-Connect: ${s.client.account}`].filter(Boolean).join('\n'),
        senderIp: null,
      },
      images
    );
    return true;
  }

  // alarmStartTime e o cursor ficam na escala do próprio Hik-Connect, sem comparar com o relógio local.
  async function pollAccount(acc, gen) {
    const s = sessionFor(acc);
    const fresh = [];
    let first = false;
    let from = 0;
    for (let page = 0; page < MAX_PAGES; page++) {
      const list = await s.client.alarms(page * PAGE);
      if (gen !== generation) return;
      if (page === 0) {
        const top = list.reduce((m, a) => ((a.alarmStartTime || 0) > (m?.alarmStartTime || 0) ? a : m), null);
        s.state.newestAlarmAt = top ? alarmTime(top) : null;
        s.state.lastPollAt = new Date().toISOString();
        const newest = top?.alarmStartTime || 0;
        // Cursor à frente do alarme mais novo só acontece se ele foi gravado em outra escala de horário.
        first = Boolean(newest) && (!s.cursor || newest - s.cursor > 6 * 3600_000 || s.cursor > newest);
        if (first) s.cursor = newest;
        from = s.cursor - OVERLAP_MS;
      }
      const recent = list.filter((a) => a.alarmStartTime >= from);
      const unseen = recent.filter((a) => !s.seen.has(a.alarmId));
      fresh.push(...unseen);
      if (list.length < PAGE || recent.length < list.length || !unseen.length) break;
    }
    s.state.connected = true;
    s.state.error = null;
    s.state.apiDomain = s.client.base;

    fresh.sort((a, b) => a.alarmStartTime - b.alarmStartTime);
    for (const a of fresh) {
      s.seen.set(a.alarmId, a.alarmStartTime);
      if (a.alarmStartTime > s.cursor) s.cursor = a.alarmStartTime;
      if (first) continue;
      try {
        if (await save(s, a)) {
          s.state.imported++;
          s.state.lastEventAt = alarmTime(a);
        }
      } catch (err) {
        log.error(`[hikconnect] falha ao salvar o alarme ${a.alarmId}: ${err.message}`);
      }
    }
    if (first) {
      log.info(`[hikconnect] ${acc.account}: conectado (${s.client.base}); lendo alarmes novos a partir de agora`);
      if (s.state.devices === null) deviceName(s, '');
    }
    if (fresh.length || first) db.setSetting(`hc.cursor.${acc.account}`, String(s.cursor));
    for (const [id, t] of s.seen) if (t < s.cursor - 2 * OVERLAP_MS) s.seen.delete(id);
  }

  let statusAt = 0;

  async function refreshDeviceStatus() {
    if (Date.now() - statusAt < 60_000) return;
    statusAt = Date.now();
    for (const acc of settings.accounts) {
      const s = sessionFor(acc);
      if (s.state.fatal) continue;
      try {
        const list = await s.client.listDevices();
        s.names = new Map(list.map((d) => [d.serial, d]));
        s.namesAt = Date.now();
        s.state.devices = list.length;
        for (const item of list) {
          const device = db.findIprpDevice(item.serial);
          if (!device) continue;
          db.setDeviceStatus(device.id, item.online ? 'online' : 'offline', item.online ? 'Online no Hik-Connect' : 'Desconectado no Hik-Connect');
        }
      } catch (err) {
        log.warn(`[hikconnect] status dos equipamentos de ${acc.account}: ${err.message}`);
      }
    }
    bus.emit('device', { status: true });
  }

  async function loop() {
    if (running || !settings.enabled) return;
    running = true;
    const gen = generation;
    try {
      for (const acc of settings.accounts) {
        if (gen !== generation) break;
        const s = sessionFor(acc);
        if (s.state.fatal) continue;
        try {
          await pollAccount(acc, gen);
        } catch (err) {
          s.state.connected = false;
          if (s.state.error !== err.message) log.warn(`[hikconnect] ${acc.account}: ${err.message}`);
          s.state.error = err.message;
          // Senha errada ou verificação pendente: não insistir para não bloquear a conta.
          if (err.fatal) s.state.fatal = true;
        }
      }
      if (gen === generation) await refreshDeviceStatus();
    } finally {
      running = false;
      if (gen === generation) changed();
    }
  }

  function stop() {
    generation++;
    clearInterval(timer);
    timer = null;
  }

  function start() {
    stop();
    if (!settings.enabled || !settings.accounts.length) return;
    timer = setInterval(loop, POLL_MS);
    loop();
  }

  const cameraCache = new Map();

  function accountSession(account) {
    const acc = settings.accounts.find((a) => a.account === account);
    if (!acc) throw new Error('Conta não cadastrada');
    return sessionFor(acc);
  }

  return {
    status,
    start,
    async cameras(serial) {
      if (!serial) return [];
      const hit = cameraCache.get(serial);
      if (hit && Date.now() - hit.at < 10 * 60_000) return hit.list;
      for (const acc of settings.accounts) {
        try {
          const list = await sessionFor(acc).client.cameras(serial);
          if (list.length) {
            cameraCache.set(serial, { at: Date.now(), list });
            return list;
          }
        } catch (err) {
          log.warn(`[hikconnect] canais de ${serial} na conta ${acc.account}: ${err.message}`);
        }
      }
      return [];
    },
    async devices(account) {
      const s = accountSession(account);
      const list = await s.client.listDevices();
      s.names = new Map(list.map((d) => [d.serial, d]));
      s.namesAt = Date.now();
      s.state.devices = list.length;
      return list.map((d) => {
        const device = db.findIprpDevice(d.serial);
        if (device && device.hc_account !== account) db.setDeviceHcAccount(device.id, account);
        return { ...d, deviceId: device?.id ?? null };
      });
    },
    // Coloca no painel os equipamentos da conta que ainda não estão lá.
    async addDevices(account, serials) {
      const s = accountSession(account);
      if (!s.names.size) await this.devices(account);
      let added = 0;
      for (const serial of serials?.length ? serials : [...s.names.keys()]) {
        if (db.findIprpDevice(serial)) continue;
        db.createHikConnectDevice({ serial, name: s.names.get(serial)?.name, account });
        added++;
      }
      if (added) bus.emit('device', { added });
      return { added };
    },
    // Busca os equipamentos da conta (ou de todas) e cria no painel os que ainda não existem.
    async sync(account) {
      const list = await this.devices(account);
      const { added } = await this.addDevices(account, list.map((d) => d.serial));
      changed();
      log.info(`[hikconnect] ${account}: sincronizada, ${added} equipamento(s) novo(s) de ${list.length}`);
      return { account, added, total: list.length };
    },
    // Atualiza em cada equipamento do painel a conta Hik-Connect em que ele aparece.
    async membership() {
      const accounts = [];
      for (const acc of settings.accounts) {
        try {
          const list = await this.devices(acc.account);
          accounts.push({ account: acc.account, total: list.length });
        } catch (err) {
          accounts.push({ account: acc.account, total: 0, error: err.message });
        }
      }
      return accounts;
    },
    async syncAll() {
      const results = [];
      for (const acc of settings.accounts) {
        try {
          results.push(await this.sync(acc.account));
        } catch (err) {
          results.push({ account: acc.account, added: 0, total: 0, error: err.message });
          log.warn(`[hikconnect] falha ao sincronizar ${acc.account}: ${err.message}`);
        }
      }
      return results;
    },
    async configure({ enabled, includeMotion, accounts }) {
      const previous = new Map(settings.accounts.map((a) => [a.account, a]));
      const next = [];
      for (const a of accounts || []) {
        const account = String(a.account || '').trim();
        if (!account) continue;
        const password = a.password ? String(a.password) : previous.get(account)?.password;
        if (!password) throw new Error(`Informe a senha da conta ${account}`);
        next.push({ account, password });
      }
      if (enabled && !next.length) throw new Error('Cadastre pelo menos uma conta Hik-Connect');

      stop();
      for (const acc of next) {
        const old = previous.get(acc.account);
        const s = sessionFor(acc);
        if (old?.password === acc.password && s.state.connected) continue;
        try {
          await s.client.login();
          s.state = { ...s.state, connected: true, error: null, fatal: false };
        } catch (err) {
          s.state.error = err.message;
          s.state.fatal = Boolean(err.fatal);
          changed();
          start();
          throw new Error(`${acc.account}: ${err.message}`);
        }
      }
      for (const account of sessions.keys()) if (!next.some((a) => a.account === account)) sessions.delete(account);

      Object.assign(settings, { enabled: Boolean(enabled), includeMotion: Boolean(includeMotion), accounts: next });
      db.setSetting('hc.enabled', settings.enabled ? '1' : '0');
      db.setSetting('hc.includeMotion', settings.includeMotion ? '1' : '0');
      db.setSetting('hc.accounts', JSON.stringify(next));
      log.info(`[hikconnect] ${settings.enabled ? `ativo com ${next.length} conta(s)` : 'desativado'}`);
      start();
      changed();
      return status();
    },
  };
}
