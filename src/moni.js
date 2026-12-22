// Envia os eventos dos equipamentos vinculados para o Moni (Moni Integração: INSERT em EventosNaoProcessados).
// A API não recebe imagem: o link da foto no MonitSec vai no campo COMPLEMENTO.
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';

const CODIGO_MAQUINA = 897;
const COMPLEMENTO_MAX = 100;
const RETRY_MS = 30_000;
const GIVE_UP_MS = 2 * 3600_000;
// Com a conta desarmada no Moni, estes tipos não são enviados; falhas técnicas (desconexão, perda de vídeo) continuam.
const ARMED_ONLY = new Set(['intrusion', 'motion']);
const ARMED_CACHE_MS = 15_000;
const CONNECTION_MS = 60_000;
const CONNECTION_MARK = 'MONITSEC';
const SEEN_ONLINE_MS = 5 * 60_000;
// Fotos do mesmo setor só entram no mesmo evento dentro desta janela, contada desde a primeira foto.
export const PHOTO_GROUP_MS = 30_000;

// Código de ocorrência por categoria do MonitSec; vazio = não envia.
export const DEFAULT_CODES = { intrusion: '130', line_crossing: '', alarm_input: '130', tamper: '144', motion: '', video_loss: '', other: '' };

const LINE_CROSSING = /cruzamento de linha|line[- ]?crossing/i;

export function occurrenceCode(event, codes = {}) {
  if (LINE_CROSSING.test(`${event?.event_type || ''} ${event?.eventType || ''}`)) {
    return codes.line_crossing || codes.intrusion || '';
  }
  return codes[event?.category] || '';
}

const sql = (v) => `'${String(v ?? '').replace(/'/g, "''")}'`;
// Contas hexadecimais (AC37, 5D0B) não podem ser comparadas com CODIGOCENTRAL, que é numérico.
const accountWhere = (cliente, alias = '') => {
  const prefix = alias ? `${alias}.` : '';
  const conta = sql(cliente);
  return /^\d+$/.test(String(cliente || ''))
    ? `(${prefix}SEGUNDOCODIGO = ${conta} OR ${prefix}CODIGOCENTRAL = ${conta})`
    : `${prefix}SEGUNDOCODIGO = ${conta}`;
};

// D4 vira setor 4, salvo se o equipamento tiver um setor diferente cadastrado para esse canal.
export function setorOf(device, channel) {
  const canal = Number(String(channel || '').replace(/\D/g, '')) || 0;
  let map = {};
  try {
    map = JSON.parse(device?.moni_setores || '{}');
  } catch {}
  const custom = map[String(canal)];
  return custom == null || custom === '' ? canal : Number(custom);
}

function moniRequest(baseUrl, path, body, { username, password }) {
  const url = new URL(path, baseUrl.replace(/\/*$/, '/'));
  const payload = Buffer.from(JSON.stringify(body ?? {}), 'utf8');
  const lib = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(hard);
      if (err) reject(err);
      else resolve(value);
    };
    const req = lib.request(
      url,
      {
        method: 'POST',
        // O Moni usa o certificado próprio (certmoni.pem), normalmente autoassinado.
        rejectUnauthorized: false,
        timeout: 15_000,
        headers: {
          'Content-Type': 'application/json; charset=UTF-8',
          'Content-Length': payload.length,
          Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode === 401) return finish(new Error('Moni recusou o usuário ou a senha (HTTP 401)'));
          if (res.statusCode === 403) return finish(new Error('Moni não autorizou o IP deste computador (HTTP 403)'));
          if (res.statusCode !== 200) return finish(new Error(`Moni respondeu HTTP ${res.statusCode} ${text.slice(0, 200)}`));
          try {
            finish(null, JSON.parse(text));
          } catch {
            finish(new Error(`Resposta inválida do Moni: ${text.slice(0, 200)}`));
          }
        });
      }
    );
    const hard = setTimeout(() => req.destroy(new Error('Tempo esgotado ao conectar no Moni')), 20_000);
    req.on('timeout', () => req.destroy(new Error('Tempo esgotado ao conectar no Moni')));
    req.on('error', (err) => finish(err.code ? new Error(`Falha de conexão com o Moni (${err.code})`) : err));
    req.end(payload);
  });
}

export function createMoniService({ db, bus, log }) {
  const get = (k, def = '') => db.getSetting(`moni.${k}`) ?? def;
  const load = () => {
    let codes = DEFAULT_CODES;
    try {
      codes = { ...DEFAULT_CODES, ...JSON.parse(get('codes', '{}')) };
    } catch {}
    return {
      enabled: get('enabled') === '1',
      url: get('url'),
      username: get('username'),
      password: get('password'),
      empresa: get('empresa'),
      conjunto: get('conjunto'),
      photoBase: get('photoBase'),
      codes,
    };
  };
  function codesOf(raw) {
    try {
      return { ...DEFAULT_CODES, ...JSON.parse(raw || '{}') };
    } catch {
      return { ...DEFAULT_CODES };
    }
  }

  function settingsOfTenant(tenantId) {
    const row = db.getTenant(tenantId) || db.defaultTenant();
    if (!row) return load();
    return {
      enabled: Number(row.moni_enabled) === 1,
      url: row.moni_url || '',
      username: row.moni_username || '',
      password: row.moni_password || '',
      empresa: row.moni_empresa || '',
      conjunto: row.moni_conjunto || '',
      photoBase: row.moni_photo_base || get('photoBase'),
      codes: codesOf(row.moni_codes),
    };
  }

  function settingsOfDevice(device) {
    return settingsOfTenant(device?.tenant_id);
  }

  let settings = settingsOfTenant();
  let secret = get('photoSecret');
  if (!secret) {
    secret = crypto.randomBytes(16).toString('hex');
    db.setSetting('moni.photoSecret', secret);
  }
  const state = { sent: 0, failed: 0, lastSentAt: null, lastError: null, pending: 0 };
  let timer = null;
  let running = false;
  const armedCache = new Map();

  // Lê no Moni se o alarme da conta está armado (ClientesUltEventos.AlarmeLigado). null = sem informação.
  async function isArmed(t, cfg = settings) {
    const key = `${t.cliente}|${t.particao}|${t.empresa}`;
    const hit = armedCache.get(key);
    if (hit && Date.now() - hit.at < ARMED_CACHE_MS) return hit.armed;
    const r = await moniRequest(
      cfg.url,
      'LerDados',
      {
        comando:
          'SELECT FIRST 1 U.ALARMELIGADO FROM CLIENTES C JOIN CLIENTESULTEVENTOS U ON U.CLIENTE = C.CODIGO ' +
          `WHERE ${accountWhere(t.cliente, 'C')} AND C.PARTICAO = ${sql(t.particao)} AND C.EMPRESA = ${Number(t.empresa)}`,
      },
      cfg
    );
    const row = Array.isArray(r) ? r[0] : null;
    const value = row && !row.Resultado ? row.ALARMELIGADO : null;
    const armed = value == null || value === '' ? null : Number(value) === 1;
    armedCache.set(key, { at: Date.now(), armed });
    return armed;
  }

  // true quando o evento deve ser descartado porque a conta está desarmada.
  async function blockedByDisarm(event, device) {
    if (!ARMED_ONLY.has(event.category)) return false;
    const cfg = settingsOfDevice(device);
    const t = target(device, cfg);
    if (!t) return false;
    return (await isArmed(t, cfg)) === false;
  }

  const emit = () => bus.emit('moni', status());
  const photoSig = (eventId) => crypto.createHmac('sha256', secret).update(String(eventId)).digest('hex').slice(0, 10);

  function status(tenantId) {
    const cfg = settingsOfTenant(tenantId);
    const { password, ...rest } = cfg;
    return { ...rest, hasPassword: Boolean(password), ...state };
  }

  // Dados do vínculo: o do equipamento tem prioridade sobre o padrão da empresa.
  function target(device, cfg = settingsOfDevice(device)) {
    if (!device?.moni_cliente) return null;
    return {
      cliente: device.moni_cliente,
      particao: device.moni_particao || '01',
      empresa: device.moni_empresa ?? cfg.empresa,
      conjunto: device.moni_conjunto ?? cfg.conjunto,
    };
  }

  function photoUrl(event, index = 1, cfg = settings) {
    if (!event.snapshots?.length || !cfg.photoBase) return '';
    const base = `${cfg.photoBase.replace(/\/+$/, '')}/images/painted_${event.id}`;
    const sig = photoSig(event.id);
    return index <= 1 ? `${base}_${sig}.jpg` : `${base}_${index}_${sig}.jpg`;
  }

  // "037|1|1|<url>?" faz o Moni Servidor baixar a foto e anexá-la ao evento (formato da integração ZIONS).
  // O download só é aceito com link no padrão /images/painted_<nome>.jpg.
  function complemento(event, cfg = settings) {
    const url = photoUrl(event, 1, cfg);
    if (url) return `037|1|1|${url}?`;
    const time = event.event_time ? new Date(event.event_time).toLocaleTimeString('pt-BR', { hour12: false }) : '';
    return [event.camera_name || (event.channel ? `canal ${event.channel}` : ''), time].filter(Boolean).join(' ').slice(0, COMPLEMENTO_MAX);
  }

  function buildInsert(event, device) {
    const cfg = settingsOfDevice(device);
    const t = target(device, cfg);
    const code = occurrenceCode(event, cfg.codes);
    if (!t || !code) return null;
    if (t.empresa === '' || t.empresa == null) throw new Error('Informe o código da empresa no Moni');
    if (t.conjunto === '' || t.conjunto == null) throw new Error('Informe o conjunto de ocorrências do Moni');
    const setor = setorOf(device, event.channel);
    return (
      'INSERT INTO EventosNaoProcessados(DataHora, Cliente, Particao, Empresa, Ocorrencia, Identificacao, ' +
      `Codigomaquina, CodigoConjuntoOcorrencias, Setor, Complemento) VALUES (CURRENT_TIMESTAMP, ${sql(t.cliente)}, ` +
      `${sql(t.particao)}, ${Number(t.empresa)}, ${sql(code)}, 'E', ${CODIGO_MAQUINA}, ${Number(t.conjunto)}, ${setor}, ` +
      `${sql(complemento(event, cfg))})`
    );
  }

  async function send(event) {
    const device = event.device_id ? db.getDevice(event.device_id) : null;
    const cfg = settingsOfDevice(device);
    const command = buildInsert(event, device);
    if (!command) throw new Error('Equipamento sem vínculo com o Moni ou categoria sem código de ocorrência');
    // Sem ManterCase o Moni grava o texto em maiúsculas e o link da foto deixa de funcionar.
    const r = await moniRequest(cfg.url, 'ExecutarComando', { comando: command, ManterCase: true }, cfg);
    const rows = Array.isArray(r) ? r[0]?.Registros : r?.Registros;
    if (!(rows >= 1)) throw new Error(`Moni não gravou o evento: ${JSON.stringify(r).slice(0, 200)}`);
  }

  function shouldSend(event) {
    if (!event.device_id) return false;
    const device = db.getDevice(event.device_id);
    const cfg = settingsOfDevice(device);
    if (!cfg.enabled || !cfg.url) return false;
    return Boolean(target(device, cfg) && occurrenceCode(event, cfg.codes));
  }

  async function flush() {
    if (running) return;
    running = true;
    clearTimeout(timer);
    try {
      for (;;) {
        const list = db.pendingMoniEvents(20);
        state.pending = db.countPendingMoni();
        if (!list.length) break;
        for (const id of list) {
          const event = db.getEvent(id);
          try {
            const device = event.device_id ? db.getDevice(event.device_id) : null;
            const cfg = settingsOfDevice(device);
            if (!cfg.enabled || !cfg.url) {
              db.setMoniStatus(id, 'skipped', 'Moni desativado nesta empresa');
              continue;
            }
            if (await blockedByDisarm(event, device)) {
              db.setMoniStatus(id, 'skipped', 'Conta desarmada no Moni');
              log.info(`[moni] evento #${id} não enviado: conta desarmada (${event.device_alias || event.device_name})`);
              continue;
            }
            await send(event);
            db.setMoniStatus(id, 'sent', null);
            state.sent++;
            state.lastSentAt = new Date().toISOString();
            state.lastError = null;
            log.info(`[moni] evento #${id} enviado (${event.device_alias || event.device_name})`);
            attachPhotos(id);
          } catch (err) {
            const old = Date.now() - new Date(event.received_at).getTime() > GIVE_UP_MS;
            db.setMoniStatus(id, old ? 'error' : 'pending', err.message);
            state.lastError = err.message;
            if (old) state.failed++;
            log.warn(`[moni] evento #${id} não enviado: ${err.message}`);
            emit();
            timer = setTimeout(flush, RETRY_MS);
            return;
          }
        }
        emit();
      }
    } finally {
      running = false;
      state.pending = db.countPendingMoni();
    }
  }

  bus.on('event', (event) => {
    if (!shouldSend(event)) return;
    // Foto extra do mesmo setor não abre outra ocorrência. Se a conta armou depois, o evento retido é enviado.
    if (event.grouped && event.moni_status === 'sent') {
      attachPhotos(event.id);
      return;
    }
    if (event.grouped && event.moni_status === 'pending') return;
    db.setMoniStatus(event.id, 'pending', null);
    flush();
  });

  const readRows = (result) => {
    if (!Array.isArray(result)) return [];
    if (result[0]?.Erro) throw new Error(result[0].Erro);
    if (result[0]?.Resultado === 'Sem registros') return [];
    return result.filter((row) => row && !row.Resultado && !row.Erro);
  };

  async function moniRead(comando, cfg = settings) {
    return readRows(await moniRequest(cfg.url, 'LerDados', { comando }, cfg));
  }

  async function moniExec(comando, cfg = settings) {
    const r = await moniRequest(cfg.url, 'ExecutarComando', { comando, ManterCase: true }, cfg);
    const rows = Array.isArray(r) ? r[0]?.Registros : r?.Registros;
    if (Array.isArray(r) && r[0]?.Erro) throw new Error(r[0].Erro);
    return rows;
  }

  function localIp() {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const a of list || []) if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) return a.address;
    }
    return '';
  }

  function deviceOnline(device) {
    if (device.status === 'online') return true;
    if (device.status === 'offline') return false;
    const seen = Date.parse(device.last_seen || '');
    return Number.isFinite(seen) && Date.now() - seen < SEEN_ONLINE_MS;
  }

  async function clientCode(t, cfg = settings) {
    const rows = await moniRead(
      'SELECT FIRST 1 CODIGO FROM CLIENTES ' +
        `WHERE ${accountWhere(t.cliente)} AND PARTICAO = ${sql(t.particao)} AND EMPRESA = ${Number(t.empresa)}`,
      cfg
    );
    return rows[0]?.CODIGO ?? null;
  }

  async function groupFor(empresa, cfg = settings) {
    const named = await moniRead(
      `SELECT FIRST 1 CODIGO FROM GRUPOSCONEXOESIP WHERE DESCRICAO = ${sql(CONNECTION_MARK)} AND TIPO = 40`,
      cfg
    );
    let codigo = named[0]?.CODIGO ? Number(named[0].CODIGO) : null;
    if (!codigo) {
      const next = await moniRead('SELECT COALESCE(MAX(CODIGO), 0) + 1 AS CODIGO FROM GRUPOSCONEXOESIP', cfg);
      codigo = Number(next[0]?.CODIGO);
      await moniExec(
        'INSERT INTO GRUPOSCONEXOESIP (CODIGO, DESCRICAO, TIPO, PORTA, ATIVADO, TIMEOUT, PROTOCOLO, ' +
          'CODCONCONEXAO, CODOCOCONEXAO, IDEOCOCONEXAO, CODCONDESCONEXAO, CODOCODESCONEXAO, IDEOCODESCONEXAO, TEMPOAGUARDARCONEXAO) ' +
          `VALUES (${codigo}, ${sql(CONNECTION_MARK)}, 40, ${100000 + codigo}, 1, 12, 0, 52, 254, 'R', 52, 254, 'E', 10)`,
        cfg
      );
      log.info(`[moni] grupo de conexões ${CONNECTION_MARK} criado (${codigo})`);
    }
    const linked = await moniRead(
      `SELECT FIRST 1 EMPRESA FROM EMPRESASGRUPOSCONEXOESIP WHERE EMPRESA = ${Number(empresa)} AND GRUPOCONEXOESIP = ${codigo}`,
      cfg
    );
    if (!linked.length) {
      await moniExec(`INSERT INTO EMPRESASGRUPOSCONEXOESIP (EMPRESA, GRUPOCONEXOESIP) VALUES (${Number(empresa)}, ${codigo})`, cfg);
    }
    await ensureGateway(codigo, cfg);
    return codigo;
  }

  let connectionTimer = null;
  let syncingConnections = false;

    async function syncConnections() {
    if (syncingConnections) return;
    syncingConnections = true;
    try {
      const groups = new Map();
      for (const device of db.listDevices()) {
        const cfg = settingsOfDevice(device);
        if (!cfg.enabled || !cfg.url) continue;
        const t = target(device, cfg);
        if (!t || t.empresa === '' || t.empresa == null) continue;
        const key = `${cfg.url}|${t.cliente}|${t.particao}|${t.empresa}`;
        const item = groups.get(key) || { target: t, devices: [], cfg };
        item.devices.push(device);
        groups.set(key, item);
      }
      for (const item of groups.values()) {
        const codigoCliente = await clientCode(item.target, item.cfg);
        if (!codigoCliente) {
          log.warn(`[moni] cliente ${item.target.cliente} não encontrado para o controle de conexões`);
          continue;
        }
        const online = item.devices.some(deviceOnline);
        const ours = await moniRead(
          `SELECT FIRST 1 CODIGO, CONEXAO, DESCONEXAO FROM CONEXOESIP WHERE CODIGOCLIENTE = ${Number(codigoCliente)} AND DESCRICAO = ${sql(CONNECTION_MARK)}`,
          item.cfg
        );
        const native = await moniRead(
          `SELECT FIRST 1 CODIGO FROM CONEXOESIP WHERE CODIGOCLIENTE = ${Number(codigoCliente)} AND (DESCRICAO IS NULL OR DESCRICAO <> ${sql(CONNECTION_MARK)})`,
          item.cfg
        );
        // A conta que já conecta pela receptora do Moni continua com o status dessa conexão.
        if (!ours.length && native.length) continue;
        if (!ours.length) {
          const grupo = await groupFor(item.target.empresa, item.cfg);
          const ident = `MS-${codigoCliente}`.slice(0, 40);
          await moniExec(
            'INSERT INTO CONEXOESIP (GRUPOCONEXOESIP, IDENTIFICACAO, CODIGOCLIENTE, LIBERADO, CONEXAO, ULTIMOENVIO, DESCONEXAO, ' +
              'TIPO, MODULO, TIPOCONEXAO, IP, DESCRICAO, CONTA, DESCONEXAOKEEPALIVE) VALUES (' +
              `${grupo}, ${sql(ident)}, ${Number(codigoCliente)}, 1, ${online ? 'CURRENT_TIMESTAMP' : 'NULL'}, CURRENT_TIMESTAMP, ` +
              `${online ? 'NULL' : 'CURRENT_TIMESTAMP'}, 40, 0, 32, ${sql(localIp())}, ${sql(CONNECTION_MARK)}, ${sql(item.target.cliente)}, 0)`,
            item.cfg
          );
          log.info(`[moni] conta ${item.target.cliente} entrou no controle de conexões (${online ? 'ativa' : 'desconectada'})`);
          continue;
        }
        const row = ours[0];
        const connected = row.DESCONEXAO == null && row.CONEXAO != null;
        if (online) {
          await moniExec(
            `UPDATE CONEXOESIP SET CONEXAO = COALESCE(CONEXAO, CURRENT_TIMESTAMP), DESCONEXAO = NULL, ULTIMOENVIO = CURRENT_TIMESTAMP, LIBERADO = 1 WHERE CODIGO = ${Number(row.CODIGO)}`,
            item.cfg
          );
          if (!connected) log.info(`[moni] conta ${item.target.cliente} ativa no controle de conexões`);
        } else if (connected || row.DESCONEXAO == null) {
          await moniExec(
            `UPDATE CONEXOESIP SET CONEXAO = NULL, DESCONEXAO = CURRENT_TIMESTAMP, ULTIMOENVIO = CURRENT_TIMESTAMP WHERE CODIGO = ${Number(row.CODIGO)}`,
            item.cfg
          );
          log.info(`[moni] conta ${item.target.cliente} desconectada no controle de conexões`);
        }
      }
    } catch (err) {
      log.warn(`[moni] controle de conexões: ${err.message}`);
    } finally {
      syncingConnections = false;
    }
  }

  function startConnections() {
    clearInterval(connectionTimer);
    if (!db.listTenants().some((tenant) => tenant.moni_enabled && tenant.moni_url)) return;
    connectionTimer = setInterval(syncConnections, CONNECTION_MS);
    connectionTimer.unref?.();
    setTimeout(syncConnections, 15_000).unref?.();
  }

  const attaching = new Set();

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function localStamp(date) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }

  // LerDados devolve 21/12/2026 17:53:33:166; o SQL do Moni aceita 2026-12-21 17:53:33.166.
  function moniStamp(value) {
    const m = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2}):(\d+)$/.exec(String(value || ''));
    return m ? `${m[3]}-${m[2]}-${m[1]} ${m[4]}:${m[5]}:${m[6]}.${m[7]}` : String(value || '');
  }

  function moniTime(value) {
    const m = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2})(?::(\d+))?/.exec(String(value || ''));
    if (!m) return NaN;
    return new Date(+m[3], +m[2] - 1, +m[1], +m[4], +m[5], +m[6], +(m[7] || 0)).getTime();
  }

  let clockSkew = { at: 0, ms: 0 };

  // Diferença entre o relógio do Moni e o desta máquina. Sem isso a ocorrência vizinha parece mais próxima.
  async function moniSkew(cfg = settings) {
    if (Date.now() - clockSkew.at < 60_000) return clockSkew.ms;
    const rows = await moniRead('SELECT CURRENT_TIMESTAMP AS AGORA FROM RDB$DATABASE', cfg);
    const remote = moniTime(rows[0]?.AGORA);
    if (!Number.isFinite(remote)) return clockSkew.ms;
    clockSkew = { at: Date.now(), ms: remote - Date.now() };
    return clockSkew.ms;
  }

  // Ocorrência aberta fica em EVENTOSPENDENTES; se a conta já está em atendimento, o alarme novo vai para EVENTOSPENDENTESREPETIDOS. EVENTOS só recebe o que já foi fechado.
  async function findOccurrence(codigoCliente, setor, sentAt, cfg = settings) {
    const expected = sentAt.getTime() + (await moniSkew(cfg));
    const from = localStamp(new Date(expected - 20_000));
    const to = localStamp(new Date(expected + 25_000));
    const where =
      `CODIGOCLIENTE = ${Number(codigoCliente)} AND CODIGOMAQUINA = ${CODIGO_MAQUINA} AND CODIGOSETOR = ${Number(setor)} ` +
      `AND IDENTOCOR = 'E' AND DATAHORA >= '${from}' AND DATAHORA <= '${to}'`;
    let best = null;
    let bestDelta = Infinity;
    for (const table of ['EVENTOSPENDENTES', 'EVENTOSPENDENTESREPETIDOS', 'EVENTOS']) {
      const rows = await moniRead(
        `SELECT FIRST 8 DATAHORA, CODIGOCONJUNTOOCORRENCIAS, CODIGOOCORRENCIA, IDENTOCOR FROM ${table} WHERE ${where} ORDER BY DATAHORA`,
        cfg
      );
      for (const row of rows) {
        const delta = Math.abs(moniTime(row.DATAHORA) - expected);
        if (Number.isFinite(delta) && delta < bestDelta) {
          best = row;
          bestDelta = delta;
        }
      }
    }
    return bestDelta <= 20_000 ? best : null;
  }

  // O Moni baixa uma foto por vez. Depois da primeira, a mesma ocorrência recebe as outras pelo mesmo pedido de download.
  async function attachPhotos(eventId) {
    const event0 = db.getEvent(eventId);
    const cfg0 = settingsOfDevice(event0?.device_id ? db.getDevice(event0.device_id) : null);
    if (attaching.has(eventId) || !cfg0.enabled || !cfg0.url) return;
    attaching.add(eventId);
    const startedWith = db.getEvent(eventId)?.snapshots?.length || 0;
    try {
      for (let attempt = 0; attempt < 40; attempt++) {
        const event = db.getEvent(eventId);
        if (!event || event.moni_status !== 'sent' || (event.snapshots?.length || 0) < 2) return;
        const device = event.device_id ? db.getDevice(event.device_id) : null;
        const t = target(device);
        if (!t) return;
        const codigoCliente = await clientCode(t, cfg0);
        if (!codigoCliente) return;
        const setor = setorOf(device, event.channel);
        const sentAt = event.moni_at ? new Date(event.moni_at) : new Date();
        const occ = await findOccurrence(codigoCliente, setor, sentAt, cfg0);
        if (!occ) {
          await sleep(3000);
          continue;
        }
        const when = sql(moniStamp(occ.DATAHORA));
        const photos = await moniRead(
          `SELECT COUNT(*) AS FOTOS FROM EVENTOSFOTOS WHERE CODIGOCLIENTE = ${Number(codigoCliente)} AND DATAHORAOCORRENCIA = ${when}`,
          cfg0
        );
        const have = Number(photos[0]?.FOTOS || 0);
        if (have < 1) {
          await sleep(3000);
          continue;
        }
        if (have >= event.snapshots.length) return;
        const queued = await moniRead(
          `SELECT FIRST 1 CODIGOCLIENTE FROM DOWNLOADEVENTOSFOTOS WHERE CODIGOCLIENTE = ${Number(codigoCliente)} AND DATAHORAOCORRENCIA = ${when}`,
          cfg0
        );
        if (queued.length) {
          await sleep(3000);
          continue;
        }
        const next = have + 1;
        const dados = `037|1|1|${photoUrl(event, next, cfg0)}?`;
        if (dados.length > COMPLEMENTO_MAX) throw new Error('Link da foto não cabe no pedido do Moni');
        await moniExec(
          'INSERT INTO DOWNLOADEVENTOSFOTOS (DATAHORAOCORRENCIA, CODIGOCLIENTE, CODIGOCONJUNTOOCORRENCIAS, CODIGOOCORRENCIA, IDENTOCOR, DADOSFOTOS, MANUAL) ' +
            `VALUES (${when}, ${Number(codigoCliente)}, ${Number(occ.CODIGOCONJUNTOOCORRENCIAS)}, ${Number(occ.CODIGOOCORRENCIA)}, ${sql(occ.IDENTOCOR)}, ${sql(dados)}, 0)`,
          cfg0
        );
        log.info(`[moni] evento #${eventId}: pedindo foto ${next} de ${event.snapshots.length}`);
        await sleep(4000);
      }
      const left = db.getEvent(eventId);
      if ((left?.snapshots?.length || 0) > 1) log.warn(`[moni] evento #${eventId}: nem todas as fotos entraram no Moni`);
    } catch (err) {
      log.warn(`[moni] evento #${eventId}: fotos extras não foram ao Moni (${err.message})`);
    } finally {
      attaching.delete(eventId);
      const again = db.getEvent(eventId);
      if (again?.moni_status === 'sent' && (again.snapshots?.length || 0) > startedWith) attachPhotos(eventId);
    }
  }

  let commandPort = 8080;
  const OK_COMMAND = { errorCode: 1, errorMsg: 'ok', statusCode: 1, statusString: 'OK', subStatusCode: 'ok' };

  function commandUser() {
    return get('commandUser') || 'moni';
  }

  function commandSecret() {
    let pass = get('commandPassword');
    if (!pass) {
      pass = crypto.randomBytes(8).toString('hex');
      db.setSetting('moni.commandPassword', pass);
    }
    if (!get('commandUser')) db.setSetting('moni.commandUser', 'moni');
    return pass;
  }

  // O processo GPRS dos outros grupos Hikvision é quem entrega o comando. A conta MONITSEC
  // responde aqui: armar e desarmar mudam a conta no Moni, sem falar com a câmera.
  async function ensureGateway(codigo, cfg = settings) {
    const ip = localIp();
    if (!codigo || !ip) return;
    const conf =
      `IP=${ip};Porta=${commandPort};Usuário=${commandUser()};Senha=${commandSecret()};` +
      'Conexão Segura=N;Autenticação=Digest';
    await moniExec(
      'UPDATE GRUPOSCONEXOESIP SET MONIGPRSPROCESSO = 11, PORTAINNLOADSERVER = 1800, TIMEOUT = 3, ' +
        'TEMPOAGUARDARCONEXAO = 3, TEMPOAGUARDARCONEXAOINI = 3, READTIMEOUT = 200, CONFIGURACOES = ' +
        `${sql(conf)} WHERE CODIGO = ${Number(codigo)} AND DESCRICAO = ${sql(CONNECTION_MARK)} AND TIPO = 40`,
      cfg
    );
  }

  async function gatewayGroup(cfg = settings) {
    const named = await moniRead(
      `SELECT FIRST 1 CODIGO FROM GRUPOSCONEXOESIP WHERE DESCRICAO = ${sql(CONNECTION_MARK)} AND TIPO = 40`,
      cfg
    );
    return named[0]?.CODIGO ? Number(named[0].CODIGO) : null;
  }

  function looseObject(text) {
    const raw = String(text || '').trim();
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch { /* o Moni às vezes manda {Full:true}, sem aspas */ }
    const out = {};
    for (const match of raw.matchAll(/([A-Za-z0-9_]+)\s*:\s*(true|false|null|-?\d+|"[^"]*")/g)) {
      const value = match[2];
      out[match[1]] = value === 'true' ? true : value === 'false' ? false : value === 'null' ? null : value.replace(/^"|"$/g, '');
    }
    return out;
  }

  function commandAction(url, body, data) {
    const text = `${url}\n${body}`.toLowerCase();
    if (/disarm|desarm/.test(text)) return 'disarm';
    if (/isolat|bypass/.test(text)) return 'isolate';
    if (data.StatusType != null || data.statusType != null || /consultarstatus|\/status/.test(text)) return 'status';
    if (data.Stay != null || data.stay != null || /\/arm\b|armaralarme|armar/.test(text)) return 'arm';
    if ((data.Full === true || data.full === true) && data.Stay == null && data.stay == null) return 'disarm';
    return '';
  }

  async function accountOfCommand(url, body) {
    const blob = `${url}\n${body}`;
    const ident = blob.match(/MS-\d+/)?.[0];
    if (ident) {
      const rows = await moniRead(
        'SELECT FIRST 1 CODIGOCLIENTE FROM CONEXOESIP WHERE IDENTIFICACAO = ' +
          `${sql(ident)} AND DESCRICAO = ${sql(CONNECTION_MARK)}`
      );
      if (rows[0]?.CODIGOCLIENTE) return Number(rows[0].CODIGOCLIENTE);
    }
    const account = blob.match(/(?:accountID|accountId|account|conta)["'=:\s]+(\d+)/i)?.[1];
    if (account) {
      const rows = await moniRead(
        `SELECT FIRST 1 CODIGOCLIENTE FROM CONEXOESIP WHERE DESCRICAO = ${sql(CONNECTION_MARK)} AND CONTA = ${sql(account)}`
      );
      if (rows[0]?.CODIGOCLIENTE) return Number(rows[0].CODIGOCLIENTE);
    }
    const device = db.listDevices().find((item) => item.serial && blob.includes(item.serial) && item.moni_cliente);
    if (device) return clientCode(target(device));
    return null;
  }

  // 401 R arma a conta e 401 E desarma. Muda só o status da conta no Moni; o DVR não recebe nada.
  const recentAccountState = new Map();

  async function setAccountArmed(codigoCliente, armed) {
    const rows = await moniRead(
      `SELECT FIRST 1 SEGUNDOCODIGO, CODIGOCENTRAL, PARTICAO, EMPRESA FROM CLIENTES WHERE CODIGO = ${Number(codigoCliente)}`
    );
    const client = rows[0];
    if (!client) throw new Error('conta não encontrada');
    const conta = String(client.SEGUNDOCODIGO || client.CODIGOCENTRAL || '').trim();
    const particao = String(client.PARTICAO || '01').trim();
    const empresa = Number(client.EMPRESA);
    const previous = await moniRead(
      'SELECT FIRST 1 CODIGOCONJUNTOOCORRENCIAS FROM EVENTOS WHERE CODIGOCLIENTE = ' +
        `${Number(codigoCliente)} AND CODIGOOCORRENCIA = 401 ORDER BY DATAHORA DESC`
    );
    const device = db.listDevices().find(
      (item) => item.moni_cliente === conta && String(item.moni_particao || '01') === particao && Number(item.moni_empresa) === empresa
    );
    const conjunto = Number(previous[0]?.CODIGOCONJUNTOOCORRENCIAS || device?.moni_conjunto || settings.conjunto);
    if (!conta || !conjunto) throw new Error('conta sem conjunto de ocorrências');
    const stateKey = `${conta}|${particao}`;
    const recent = recentAccountState.get(stateKey);
    if (recent && recent.armed === armed && Date.now() - recent.at < 30_000) return { conta, particao, armed };
    recentAccountState.set(stateKey, { armed, at: Date.now() });
    const text = armed ? 'Arme da conta pelo comando do Moni' : 'Desarme da conta pelo comando do Moni';
    await moniExec(
      'INSERT INTO EventosNaoProcessados(DataHora, Cliente, Particao, Empresa, Ocorrencia, Identificacao, ' +
        'Codigomaquina, CodigoConjuntoOcorrencias, Complemento) VALUES (CURRENT_TIMESTAMP, ' +
        `${sql(conta)}, ${sql(particao)}, ${empresa}, '401', ${sql(armed ? 'R' : 'E')}, ${CODIGO_MAQUINA}, ` +
        `${conjunto}, ${sql(text)})`
    );
    armedCache.set(`${conta}|${particao}|${empresa}`, { at: Date.now(), armed });
    log.info(`[moni] conta ${conta} ${armed ? 'armada' : 'desarmada'} pelo comando do operador`);
    return { conta, particao, armed };
  }

  function sendJson(res, code, payload, extraHeaders) {
    const body = JSON.stringify(payload);
    if (typeof res.status === 'function') {
      if (extraHeaders) res.set(extraHeaders);
      res.status(code).type('application/json').send(body);
      return;
    }
    res.writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      ...extraHeaders,
    });
    res.end(body);
  }

  async function handleGateway(req, res, bodyText = '') {
    const url = req.originalUrl || req.url || '';
    log.info(`[moni] pedido ${req.method} ${url.slice(0, 200)} de ${req.socket?.remoteAddress || ''}`);
    const data = looseObject(bodyText);
    const action = commandAction(url, bodyText, data);
    log.info(`[moni] comando ${req.method} ${url.slice(0, 200)} ${action || 'desconhecido'} ${Object.keys(data).join(',')}`);
    if (!action) {
      sendJson(res, 400, { statusCode: 4, statusString: 'Invalid Operation', subStatusCode: 'badParameters', errorCode: 4, errorMsg: 'notSupport' });
      return;
    }
    if (action === 'isolate') {
      sendJson(res, 200, { ...OK_COMMAND, errorMsg: 'ok', subStatusCode: 'notSupport' });
      return;
    }
    const codigoCliente = await accountOfCommand(url, bodyText);
    if (!codigoCliente) {
      sendJson(res, 400, { statusCode: 4, statusString: 'Invalid Operation', subStatusCode: 'badParameters', errorCode: 4, errorMsg: 'accountNotFound' });
      return;
    }
    if (action === 'status') {
      const rows = await moniRead(
        `SELECT FIRST 1 U.ALARMELIGADO, C.SEGUNDOCODIGO FROM CLIENTES C JOIN CLIENTESULTEVENTOS U ON U.CLIENTE = C.CODIGO WHERE C.CODIGO = ${Number(codigoCliente)}`
      );
      const armed = Number(rows[0]?.ALARMELIGADO) === 1;
      sendJson(res, 200, {
        ...OK_COMMAND,
        SubSysList: [{ SubSys: { id: 1, arming: armed ? 'away' : 'disarm', alarm: false } }],
      });
      return;
    }
    // A janela do operador espera esta resposta. O status da conta é gravado em seguida, sem falar com o DVR.
    sendJson(res, 200, OK_COMMAND);
    try {
      await setAccountArmed(codigoCliente, action === 'arm');
    } catch (err) {
      log.warn(`[moni] status da conta ${codigoCliente}: ${err.message}`);
    }
  }

  let commandServer = null;
  let commandCursor = Number(get('commandCursor')) || 4563344;
  let applyingCommands = false;
  const commandAckUntil = new Map();

  async function ackCommand(codigo, grupo) {
    await moniExec(
      'UPDATE COMANDOSIPENVIADOS SET CODIGORETORNO = 0, DADOSRETORNO = ' +
        `${sql(JSON.stringify({ sucesso: true, retorno: OK_COMMAND }))} WHERE CODIGO = ${Number(codigo)} ` +
        `AND GRUPOCONEXOESIP = ${Number(grupo)} AND (CODIGORETORNO IS NULL OR CODIGORETORNO = 5)`
    );
  }

  // O botão do Moni grava o comando e fica em "Enviando comando..." até existir um retorno.
  // A resposta é gravada na hora; o status da conta muda sem falar com o DVR.
  async function applyAccountCommands() {
    if (applyingCommands || !settings.enabled) return;
    applyingCommands = true;
    try {
      const grupo = await gatewayGroup();
      if (!grupo) return;
      const now = Date.now();
      for (const [codigo, until] of commandAckUntil) {
        if (until < now) {
          commandAckUntil.delete(codigo);
          continue;
        }
        try {
          await ackCommand(codigo, grupo);
        } catch (err) {
          log.warn(`[moni] retorno do comando ${codigo}: ${err.message}`);
        }
      }
      const rows = await moniRead(
        'SELECT CODIGO, NOMECOMANDO, CLIENTE FROM COMANDOSIPENVIADOS WHERE GRUPOCONEXOESIP = ' +
          `${grupo} AND CODIGO > ${commandCursor} AND NOMECOMANDO IN ('DesarmarAlarme', 'ArmarAlarme') ORDER BY CODIGO`
      );
      for (const row of rows) {
        const codigo = Number(row.CODIGO);
        try {
          await ackCommand(codigo, grupo);
          commandAckUntil.set(codigo, Date.now() + 25_000);
          log.info(`[moni] comando ${codigo} respondido`);
        } catch (err) {
          log.warn(`[moni] retorno do comando ${codigo}: ${err.message}`);
        }
        try {
          if (row.CLIENTE) await setAccountArmed(Number(row.CLIENTE), !/desarmar/i.test(String(row.NOMECOMANDO || '')));
        } catch (err) {
          log.warn(`[moni] status da conta ${row.CLIENTE}: ${err.message}`);
        }
        commandCursor = codigo;
      }
      if (rows.length) db.setSetting('moni.commandCursor', String(commandCursor));
    } catch (err) {
      log.warn(`[moni] status da conta: ${err.message}`);
    } finally {
      applyingCommands = false;
    }
  }

  function listenCommands(port) {
    // TCP cru: o Moni manda o HTTP e espera a resposta sem fechar o envio. O parser HTTP comum fica parado.
    const server = net.createServer((sock) => {
      log.info(`[moni] conexão de comando na porta ${port} de ${sock.remoteAddress}`);
      let buffer = Buffer.alloc(0);
      let replied = false;
      const reply = () => {
        if (replied) return;
        replied = true;
        const raw = buffer.toString('latin1');
        const split = raw.indexOf('\r\n\r\n');
        const head = split >= 0 ? raw.slice(0, split) : raw;
        const body = split >= 0 ? raw.slice(split + 4) : '';
        const [requestLine = ''] = head.split('\r\n');
        const [method = 'PUT', url = '/'] = requestLine.split(' ');
        const payload = JSON.stringify(OK_COMMAND);
        sock.end(
          `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\nConnection: close\r\n\r\n${payload}`
        );
        const req = { method, url, originalUrl: url, socket: sock, headers: {} };
        const res = { headersSent: true, status() { return res; }, type() { return res; }, set() { return res; }, send() {}, writeHead() {}, end() {} };
        handleGateway(req, res, body).catch((err) => log.warn(`[moni] comando não atendido: ${err.message}`));
      };
      sock.setTimeout(1500, () => reply());
      sock.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        const raw = buffer.toString('latin1');
        const split = raw.indexOf('\r\n\r\n');
        if (split < 0) return;
        const length = Number(raw.match(/content-length:\s*(\d+)/i)?.[1]);
        if (Number.isFinite(length)) {
          if (buffer.length >= split + 4 + length) reply();
          return;
        }
        setTimeout(reply, 80);
      });
      sock.on('error', () => {});
    });
    server.on('error', (err) => {
      if (err.code !== 'EADDRINUSE') log.warn(`[moni] receptor de comando na porta ${port}: ${err.message}`);
    });
    try {
      server.listen(port, '0.0.0.0');
    } catch (err) {
      log.warn(`[moni] receptor de comando na porta ${port}: ${err.message}`);
    }
    return server;
  }

  function startCommandFallback() {
    if (commandServer) return;
    commandServer = listenCommands(18080);
  }

  return {
    status,
    photoSig,
    handleGateway,
    start({ commandPort: port } = {}) {
      settings = settingsOfTenant();
      if (port) commandPort = Number(port) || commandPort;
      startCommandFallback();
      if (settings.enabled) gatewayGroup().then((codigo) => ensureGateway(codigo)).catch((err) => {
        log.warn(`[moni] comando da conta não ficou disponível: ${err.message}`);
      });
      if (db.listTenants().some((tenant) => tenant.moni_enabled && tenant.moni_url)) {
        flush();
        const since = Date.now() - 15 * 60_000;
        for (const event of db.listEvents({ limit: 200 }).items) {
          if (event.moni_status === 'sent' && (event.snapshots?.length || 0) > 1 && Date.parse(event.moni_at || event.received_at) >= since) {
            attachPhotos(event.id);
          }
        }
      }
      startConnections();
      setInterval(applyAccountCommands, 1000).unref?.();
      setTimeout(applyAccountCommands, 400).unref?.();
    },
    syncConnections,
    async test(input = {}, tenantId) {
      const base = settingsOfTenant(tenantId);
      const s = { ...base, ...input, password: input.password || base.password };
      if (!s.url) throw new Error('Informe o endereço do Moni Integração');
      const r = await moniRequest(s.url, 'VersaoMoni', {}, s);
      return { versao: r?.versao || r?.Versao || JSON.stringify(r) };
    },
    async configure(input = {}, tenantId) {
      const tenant = db.getTenant(tenantId) || db.defaultTenant();
      const current = settingsOfTenant(tenant?.id);
      const next = {
        enabled: input.enabled === true || input.enabled === 'on' || input.enabled === '1',
        url: String(input.url ?? current.url).trim().replace(/\/+$/, ''),
        username: String(input.username ?? current.username).trim(),
        password: input.password || current.password,
        empresa: String(input.empresa ?? current.empresa).trim(),
        conjunto: String(input.conjunto ?? current.conjunto).trim(),
        photoBase: String(input.photoBase ?? current.photoBase).trim().replace(/\/+$/, ''),
        codes: { ...current.codes, ...(input.codes || {}) },
      };
      if (next.enabled) await this.test(next, tenant?.id);
      if (tenant) {
        db.saveTenant({
          id: tenant.id,
          name: tenant.name,
          moniUrl: next.url,
          moniUsername: next.username,
          moniPassword: next.password,
          moniEmpresa: next.empresa,
          moniConjunto: next.conjunto,
          moniEnabled: next.enabled,
          moniPhotoBase: next.photoBase,
          moniCodes: next.codes,
        });
      }
      if (!tenant || tenant.id === db.defaultTenant()?.id) {
        for (const k of ['url', 'username', 'password', 'empresa', 'conjunto', 'photoBase']) db.setSetting(`moni.${k}`, next[k]);
        db.setSetting('moni.codes', JSON.stringify(next.codes));
        db.setSetting('moni.enabled', next.enabled ? '1' : '0');
      }
      settings = settingsOfTenant();
      log.info(`[moni] configuração salva (${next.enabled ? 'envio ativado' : 'envio desativado'})`);
      emit();
      if (next.enabled) flush();
      startConnections();
      return status(tenant?.id);
    },
    // Envia (ou reenvia) um evento já gravado, independentemente do estado anterior.
    async resend(eventId) {
      const event = db.getEvent(eventId);
      if (!event) throw new Error('Evento não encontrado');
      const device = event.device_id ? db.getDevice(event.device_id) : null;
      if (!settingsOfDevice(device).url) throw new Error('Configure o Moni primeiro');
      if (await blockedByDisarm(event, device)) {
        db.setMoniStatus(event.id, 'skipped', 'Conta desarmada no Moni');
        emit();
        throw new Error('A conta está desarmada no Moni: intrusão e movimento não são enviados');
      }
      await send(event);
      db.setMoniStatus(event.id, 'sent', null);
      attachPhotos(event.id);
      state.sent++;
      state.lastSentAt = new Date().toISOString();
      emit();
      return { ok: true };
    },
  };
}
