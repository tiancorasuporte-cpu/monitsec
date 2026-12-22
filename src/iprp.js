// Leitura dos alarmes do Hik IP Receiver Pro pelo histórico do Event Monitor (somente leitura).
// Não mexe na saída de automação, então o software de monitoramento que a usa (ex.: Moni) continua recebendo.
//
// POST /ISAPI/System/ProtocolMgmt/eventMonitor/alarmInfo?format=json  (Digest)
//   { SearchDescription: { position, maxResult, accountID, devSerial, startTime, stopTime } }
//   -> { SearchResult: { totalMatches, numOfMatches, AlarmInfoList: [{ eventID, time, accountID, devName,
//        devSerial, channelNo, eventCode, eventDescription, addition, source }] } }   (mais recentes primeiro)
// startTime/stopTime são lidos pelo valor do relógio do servidor; o sufixo "+08:00" é ignorado (a própria interface o envia fixo).
import { IsapiClient, IsapiAuthError } from './isapi.js';
import { CATEGORIES } from './parser.js';

const PATH = '/ISAPI/System/ProtocolMgmt/eventMonitor/alarmInfo?format=json';
const PAGE = 100;
const MAX_PAGES = 20;
const POLL_MS = 5000;
const OVERLAP_MS = 120_000;
const RESUME_LIMIT_MS = 6 * 3600_000;

const LABELS = {
  'Intrusion Detection Alarm': 'Detecção de intrusão',
  'Line Crossing Detection Alarm': 'Cruzamento de linha',
  'Motion Detection Alarm': 'Detecção de movimento',
  'Region Entrance Detection Alarm': 'Entrada em região',
  'Region Exiting Detection Alarm': 'Saída de região',
  'Video Loss Alarm': 'Perda de vídeo',
  'Video Tampering Alarm': 'Sabotagem de vídeo',
};

const RULES = [
  [/motion/i, 'motion'],
  [/intrusion|line crossing|region (entr|exit)|perimeter|loiter|unattended|object removal/i, 'intrusion'],
  [/video ?loss/i, 'video_loss'],
  [/tamper|blocked|obstruct|occlu/i, 'tamper'],
  [/hdd|disk|storage/i, 'hdd'],
  [/offline|disconnect/i, 'disconnect'],
  [/online|reconnect/i, 'reconnect'],
  [/illegal|login/i, 'illegal_access'],
  [/zone|alarm input|panic|fire|burglar/i, 'alarm_input'],
];

export function categorize(a) {
  const desc = a.eventDescription || '';
  if (/^R/i.test(a.eventCode || '') && !/motion|intrusion|line crossing/i.test(desc)) return 'reconnect';
  return RULES.find(([re]) => re.test(desc))?.[1] ?? 'other';
}

const pad = (n) => String(n).padStart(2, '0');
const serverTime = (d) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}+08:00`;

export function createIprpService({ db, bus, saveEvent, log }) {
  const settings = {
    enabled: db.getSetting('iprp.enabled') === '1',
    host: db.getSetting('iprp.host') || '',
    username: db.getSetting('iprp.username') || '',
    password: db.getSetting('iprp.password') || '',
    includeMotion: db.getSetting('iprp.includeMotion') === '1',
    onlyKnown: db.getSetting('iprp.onlyKnown') === '1',
  };
  const state = { connected: false, error: null, lastPollAt: null, lastEventAt: null, imported: 0, skipped: 0 };
  const seen = new Map();
  let cursor = Number(db.getSetting('iprp.cursor')) || 0;
  let timer = null;
  let running = false;
  let generation = 0;

  const status = () => ({
    enabled: settings.enabled,
    host: settings.host,
    username: settings.username,
    hasPassword: Boolean(settings.password),
    includeMotion: settings.includeMotion,
    onlyKnown: settings.onlyKnown,
    ...state,
  });
  const changed = () => bus.emit('iprp', status());
  const client = () => new IsapiClient({ host: settings.host, username: settings.username, password: settings.password });

  async function search(c, from, position) {
    const res = await c.request(PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        SearchDescription: {
          position,
          maxResult: PAGE,
          accountID: '',
          devSerial: '',
          startTime: serverTime(new Date(from)),
          stopTime: serverTime(new Date(Date.now() + 3600_000)),
        },
      }),
      timeout: 20000,
    });
    const text = await res.text();
    if (!res.ok) {
      let detail = text.slice(0, 120);
      try { detail = JSON.parse(text).subStatusCode || JSON.parse(text).statusString || detail; } catch {}
      throw new Error(`HTTP ${res.status}: ${detail}`);
    }
    return JSON.parse(text).SearchResult?.AlarmInfoList || [];
  }

  function save(a) {
    const category = categorize(a);
    if (category === 'motion' && !settings.includeMotion) return false;
    let device = db.findIprpDevice(a.devSerial, a.accountID);
    if (!device) {
      if (settings.onlyKnown) return false;
      device = db.createIprpDevice({ serial: a.devSerial, name: a.devName, account: a.accountID });
      log.info(`[iprp] novo equipamento: ${a.devName} (S/N ${a.devSerial}, conta ${a.accountID})`);
    }
    db.touchDeviceSeen(device.id);
    const desc = a.eventDescription || a.eventCode;
    saveEvent(
      {
        deviceId: device.id,
        eventType: LABELS[a.eventDescription] || desc,
        category: CATEGORIES[category] ? category : 'other',
        channel: a.channelNo ? `D${a.channelNo}` : null,
        cameraName: a.devName || null,
        eventTime: a.time ? new Date(a.time).toISOString() : null,
        eventTimeRaw: a.showTime || a.time,
        subject: `${desc} · ${a.devName || a.devSerial}`,
        body: [`Código ${a.eventCode} · conta ${a.accountID} · S/N ${a.devSerial}`, a.addition, `Origem: ${a.source || '-'} via IP Receiver Pro`]
          .filter(Boolean).join('\n'),
        senderIp: settings.host,
      },
      []
    );
    return true;
  }

  async function poll() {
    const gen = generation;
    const c = client();
    const now = Date.now();
    const first = !cursor || now - cursor > RESUME_LIMIT_MS;
    const from = (first ? now : cursor) - OVERLAP_MS;
    const fresh = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const list = await search(c, from, page * PAGE);
      if (gen !== generation) return;
      const unseen = list.filter((a) => a.eventID && !seen.has(a.eventID));
      fresh.push(...unseen);
      if (list.length < PAGE || !unseen.length) break;
    }
    state.connected = true;
    state.error = null;
    state.lastPollAt = new Date().toISOString();

    fresh.sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
    for (const a of fresh) {
      const t = Date.parse(a.time) || now;
      seen.set(a.eventID, t);
      if (t > cursor) cursor = t;
      if (first) continue;
      try {
        if (save(a)) {
          state.imported++;
          state.lastEventAt = new Date(t).toISOString();
        } else {
          state.skipped++;
        }
      } catch (err) {
        log.error(`[iprp] falha ao salvar evento ${a.eventID}: ${err.message}`);
      }
    }
    if (first && !fresh.length) cursor = now - OVERLAP_MS;
    if (fresh.length || first) db.setSetting('iprp.cursor', String(cursor));
    for (const [id, t] of seen) if (t < cursor - 2 * OVERLAP_MS) seen.delete(id);
    if (first) log.info(`[iprp] conectado ao IP Receiver Pro em ${settings.host}; lendo alarmes novos a partir de agora`);
  }

  async function loop() {
    if (running || !settings.enabled) return;
    running = true;
    const gen = generation;
    try {
      await poll();
    } catch (err) {
      if (gen !== generation) return;
      state.connected = false;
      if (err instanceof IsapiAuthError) {
        // O IP Receiver Pro bloqueia o usuário após poucas falhas; não insistir até a senha ser corrigida.
        state.error = 'Usuário ou senha recusados pelo IP Receiver Pro. Leitura pausada para não bloquear o usuário; corrija e salve.';
        settings.enabled = false;
        db.setSetting('iprp.enabled', '0');
        log.error(`[iprp] ${state.error}`);
      } else {
        const msg = err.cause?.code || err.message;
        if (state.error !== msg) log.warn(`[iprp] falha ao ler o Event Monitor: ${msg}`);
        state.error = msg;
      }
    } finally {
      running = false;
      if (gen === generation) changed();
    }
  }

  function stop() {
    generation++;
    clearInterval(timer);
    timer = null;
    state.connected = false;
  }

  function start() {
    stop();
    if (!settings.enabled || !settings.host || !settings.username || !settings.password) return;
    timer = setInterval(loop, POLL_MS);
    loop();
  }

  return {
    status,
    start,
    async configure({ enabled, host, username, password, includeMotion, onlyKnown }) {
      const next = {
        host: String(host ?? settings.host).trim(),
        username: String(username ?? settings.username).trim(),
        password: password ? String(password) : settings.password,
      };
      if (enabled && (!next.host || !next.username || !next.password)) throw new Error('Informe endereço, usuário e senha do IP Receiver Pro');
      const credsChanged = next.host !== settings.host || next.username !== settings.username || next.password !== settings.password;

      if (enabled && (credsChanged || !state.connected)) {
        stop();
        try {
          await search(new IsapiClient(next), Date.now() - 60_000, 0);
        } catch (err) {
          state.error = err instanceof IsapiAuthError ? 'Usuário ou senha recusados pelo IP Receiver Pro' : err.cause?.code || err.message;
          changed();
          throw new Error(state.error);
        }
      }
      Object.assign(settings, next, {
        enabled: Boolean(enabled),
        includeMotion: Boolean(includeMotion),
        onlyKnown: Boolean(onlyKnown),
      });
      db.setSetting('iprp.enabled', settings.enabled ? '1' : '0');
      db.setSetting('iprp.host', settings.host);
      db.setSetting('iprp.username', settings.username);
      db.setSetting('iprp.password', settings.password);
      db.setSetting('iprp.includeMotion', settings.includeMotion ? '1' : '0');
      db.setSetting('iprp.onlyKnown', settings.onlyKnown ? '1' : '0');
      state.error = null;
      if (settings.enabled) start();
      else {
        stop();
        log.info('[iprp] leitura do IP Receiver Pro desativada');
      }
      changed();
      return status();
    },
  };
}
