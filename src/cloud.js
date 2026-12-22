// Serviço da conta Hik-Partner Pro: mantém o token, assina os alarmes e consome a fila de mensagens.
import { HppClient, CloudIsapiClient, cloudMessageToAlert } from './hikcloud.js';
import { NO_SNAPSHOT } from './alerts.js';

const POLL_MS = 1000;
const ERROR_BACKOFF_MS = 15_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createCloudService(cfg, ctx) {
  const { db, bus, alerts, log } = ctx;
  // Credenciais salvas pelo painel têm prioridade sobre as do .env.
  const hpp = new HppClient({
    appKey: db.getSetting('hpp.appKey') || cfg.appKey,
    secretKey: db.getSetting('hpp.secretKey') || cfg.secretKey,
    baseUrl: db.getSetting('hpp.baseUrl') || cfg.baseUrl,
  });
  const state = {
    configured: hpp.configured,
    connected: false,
    subscribed: false,
    areaDomain: null,
    lastPollAt: null,
    lastMessageAt: null,
    error: null,
    unknownSerials: [],
    // Desligado por padrão: a fila entrega cada alarme a um único consumidor, e a mesma conta
    // pode estar em uso por outro sistema (ex.: Hik IP Receiver Pro).
    consumeAlarms: db.getSetting('hpp.consumeAlarms') === '1',
  };
  let running = false;

  const setState = (patch) => {
    Object.assign(state, patch);
    bus.emit('cloud', { ...state });
  };

  // Nome e modelo dos equipamentos da conta, para nomear os que só aparecem pelos alarmes.
  let catalog = { at: 0, bySerial: new Map() };
  async function cloudInfo(serial) {
    if (!catalog.bySerial.has(serial) && Date.now() - catalog.at > 600_000) {
      catalog.at = Date.now();
      try {
        catalog.bySerial = new Map((await hpp.listDevices()).map((d) => [d.serial, d]));
      } catch (err) {
        log.warn(`[hpp] não foi possível ler a lista de equipamentos (${err.message})`);
      }
    }
    return catalog.bySerial.get(serial);
  }

  async function createFromAlarm(serial) {
    const info = await cloudInfo(serial);
    const device = db.createHppAlarmDevice({ serial, name: info?.name, model: info?.model });
    log.info(`[hpp] novo equipamento pelos alarmes: ${device.name} (S/N ${serial})`);
    return device;
  }

  async function handleMessage(m) {
    const a = cloudMessageToAlert(m);
    // Online/offline já é registrado pela verificação periódica de cada equipamento.
    if (/^device(online|offline)$/i.test(a.eventType)) return;
    if (!a.serial) return;
    const device = db.findByCloudSerial(a.serial) || db.findIprpDevice(a.serial) || (await createFromAlarm(a.serial));
    const cls = alerts.accept(device.id, a);
    if (!cls) return;
    if (cls.category === 'motion' && db.getSetting('hpp.includeMotion') !== '1') return;

    const client = new CloudIsapiClient(hpp, device.cloud_serial || a.serial);
    const images = [];
    for (const url of a.pictureUrls) {
      try {
        images.push({ ...(await client.image(url)), filename: `evento_canal${a.channel ?? ''}.jpg` });
      } catch (err) {
        log.warn(`[hpp] ${device.alias || device.name}: imagem do alarme indisponível (${err.message})`);
      }
    }
    if (!images.length && a.channel && !NO_SNAPSHOT.has(cls.category)) {
      try {
        const snap = await client.snapshot(a.channel);
        if (snap) images.push({ ...snap, filename: `canal${a.channel}.jpg` });
      } catch (err) {
        log.warn(`[hpp] ${device.alias || device.name}: snapshot pela nuvem falhou (${err.message})`);
      }
    }
    alerts.save(device, a, cls, images, 'Hik-Partner Pro');
  }

  async function loop() {
    while (running) {
      try {
        if (!state.connected) {
          const { areaDomain } = await hpp.login();
          setState({ connected: true, areaDomain, error: null });
          log.info(`[hpp] conectado ao Hik-Partner Pro (${areaDomain})`);
        }
        if (!state.consumeAlarms) {
          await sleep(POLL_MS * 5);
          continue;
        }
        if (state.subscribed === false) {
          try {
            await hpp.subscribeAlarms();
            setState({ subscribed: true });
            log.info('[hpp] alarmes assinados');
          } catch (err) {
            setState({ subscribed: `falhou: ${err.message}` });
            log.warn(`[hpp] não foi possível assinar os alarmes (${err.message}); lendo a fila mesmo assim`);
          }
        }
        const { list, batchId } = await hpp.pullMessages();
        if (state.error) {
          log.info('[hpp] lendo a fila de alarmes');
          setState({ error: null });
        }
        state.lastPollAt = new Date().toISOString();
        if (list.length) state.lastMessageAt = state.lastPollAt;
        for (const m of list) {
          await handleMessage(m).catch((err) => log.error('[hpp] erro ao tratar alarme:', err));
        }
        if (list.length) await hpp.completeMessages(batchId);
        await sleep(POLL_MS);
      } catch (err) {
        // A nuvem só aceita um leitor por conta. Uma tentativa por minuto não tira alarmes do outro leitor
        // e assume a fila assim que ele parar.
        if (err.code === 'LAP068001') {
          const error = 'A fila de alarmes está sendo lida por outro sistema nesta conta (ex.: Hik IP Receiver Pro). Tentando de novo a cada minuto.';
          if (state.error !== error) log.warn('[hpp] fila de alarmes em uso por outro sistema (LAP068001); tentando a cada minuto');
          setState({ subscribed: false, error });
          await sleep(60_000);
          continue;
        }
        const msg = err.cause?.code ? `${err.message} (${err.cause.code})` : err.message;
        if (state.error !== msg) log.warn(`[hpp] ${msg}`);
        setState({ error: msg, ...(err.code && /token|LAP|OPEN/i.test(err.code) ? { connected: false } : {}) });
        await sleep(ERROR_BACKOFF_MS);
      }
    }
  }

  return {
    hpp,
    async lookupName(serial) {
      return hpp.configured ? (await cloudInfo(serial))?.name ?? null : null;
    },
    status: () => ({ ...state }),
    start() {
      if (!hpp.configured || running) return;
      running = true;
      loop();
    },
    async test() {
      return hpp.login();
    },
    settings() {
      return { appKey: hpp.appKey || '', hasSecret: Boolean(hpp.secretKey), baseUrl: hpp.baseUrl, consumeAlarms: state.consumeAlarms };
    },
    // Testa as novas credenciais e, se o login funcionar, salva e passa a usá-las imediatamente.
    async configure({ appKey, secretKey, baseUrl, consumeAlarms }) {
      const consume = consumeAlarms === true || consumeAlarms === 'on' || consumeAlarms === '1';
      db.setSetting('hpp.consumeAlarms', consume ? '1' : '0');
      if (consume !== state.consumeAlarms) {
        setState({ consumeAlarms: consume, subscribed: false });
        log.info(`[hpp] fila de alarmes ${consume ? 'ativada' : 'desativada'}`);
      }
      const next = {
        appKey: String(appKey || hpp.appKey || '').trim(),
        secretKey: String(secretKey || hpp.secretKey || '').trim(),
        baseUrl: String(baseUrl || hpp.baseUrl || cfg.baseUrl).trim().replace(/\/+$/, ''),
      };
      if (!next.appKey || !next.secretKey) throw new Error('Informe a AppKey (AK) e a SecretKey (SK)');
      const probe = new HppClient(next);
      const result = await probe.login();
      db.setSetting('hpp.appKey', next.appKey);
      db.setSetting('hpp.secretKey', next.secretKey);
      db.setSetting('hpp.baseUrl', next.baseUrl);
      Object.assign(hpp, next, { token: probe.token, expiresAt: probe.expiresAt, areaDomain: probe.areaDomain });
      setState({ configured: true, connected: true, areaDomain: probe.areaDomain, subscribed: false, error: null, unknownSerials: [] });
      log.info(`[hpp] credenciais atualizadas pelo painel (${result.areaDomain})`);
      if (!running) {
        running = true;
        loop();
      }
      for (const d of db.monitoredDevices()) if (d.cloud_serial) ctx.onCloudReady?.(d.id);
      return result;
    },
  };
}
