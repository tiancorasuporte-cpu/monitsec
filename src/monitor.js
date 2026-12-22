import { IsapiClient, IsapiAuthError } from './isapi.js';
import { CloudIsapiClient } from './hikcloud.js';
import { NO_SNAPSHOT } from './alerts.js';

const HEALTH_INTERVAL = 60_000;
const CHANNEL_INTERVAL = 120_000;
const OFFLINE_AFTER_FAILURES = 2;
const INVALID_CHANNEL_RE = /invalid|mismatch|stream|password|resolution|notsupport|codec|abnormal/i;

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });

let cloudClient = null;

export function setCloudClient(hpp) {
  cloudClient = hpp;
}

// Equipamentos do Hik-Partner Pro usam o repasse ISAPI pela nuvem; os demais, conexão direta.
export function clientFor(device) {
  if (device.cloud_serial) {
    if (!cloudClient?.configured) throw new Error('Hik-Partner Pro não configurado (cadastre a AK/SK no painel)');
    return new CloudIsapiClient(cloudClient, device.cloud_serial);
  }
  return new IsapiClient({ host: device.host, port: device.port || 80, username: device.username, password: device.password });
}

class DeviceWorker {
  constructor(device, ctx) {
    this.device = device;
    this.ctx = ctx;
    this.client = clientFor(device);
    this.abort = new AbortController();
    this.failures = 0;
    this.online = device.status === 'online' ? true : device.status === 'offline' ? false : null;
    this.channels = device.channels ? JSON.parse(device.channels) : null;
    this.streamUp = false;
  }

  get label() {
    return this.device.alias || this.device.name || this.device.host;
  }

  get cloud() {
    return Boolean(this.device.cloud_serial);
  }

  get where() {
    return this.cloud ? `S/N ${this.device.cloud_serial} (nuvem)` : `${this.device.host}:${this.device.port || 80}`;
  }

  start() {
    this.ctx.log.info(
      `[isapi] monitorando ${this.label} (${this.cloud ? `nuvem, S/N ${this.device.cloud_serial}` : `${this.device.host}:${this.device.port || 80}`})`
    );
    this.healthLoop();
    // Na nuvem os alarmes chegam pela fila do Hik-Partner Pro (cloud.js), não pelo alertStream.
    if (!this.cloud) this.streamLoop();
  }

  stop() {
    this.abort.abort();
  }

  get stopped() {
    return this.abort.signal.aborted;
  }

  setStatus(status, detail) {
    this.ctx.db.setDeviceStatus(this.device.id, status, detail);
    this.ctx.bus.emit('device', { id: this.device.id, status, detail });
  }

  statusDetail() {
    if (this.cloud) return 'Online via Hik-Partner Pro';
    return this.streamUp ? 'Recebendo alertas em tempo real' : 'Online (conectando ao fluxo de alertas)';
  }

  authFailed(err) {
    this.ctx.log.warn(`[isapi] ${this.label}: ${err.message}. Monitoramento pausado até corrigir a senha.`);
    this.setStatus('auth_error', 'Usuário ou senha inválidos — edite o equipamento');
    this.stop();
  }

  async healthLoop() {
    while (!this.stopped) {
      try {
        await this.client.deviceInfo();
        this.failures = 0;
        if (this.online === false) {
          this.ctx.saveEvent({
            deviceId: this.device.id, eventType: 'DVR voltou a responder', category: 'reconnect',
            subject: 'Monitoramento', body: `O equipamento ${this.where} voltou a responder.`, senderIp: this.device.host,
          });
        }
        this.online = true;
        this.ctx.db.touchDeviceSeen(this.device.id);
        this.setStatus('online', this.statusDetail());
        if (!this.lastChannelCheck || Date.now() - this.lastChannelCheck >= CHANNEL_INTERVAL) {
          this.lastChannelCheck = Date.now();
          await this.checkChannels();
        }
      } catch (err) {
        if (err instanceof IsapiAuthError) return this.authFailed(err);
        if (this.stopped) return;
        this.failures++;
        if (this.failures >= OFFLINE_AFTER_FAILURES && this.online !== false) {
          this.online = false;
          this.setStatus('offline', `Sem resposta: ${err.cause?.code || err.message}`);
          this.ctx.saveEvent({
            deviceId: this.device.id, eventType: 'DVR sem comunicação', category: 'disconnect', severity: 'critical',
            subject: 'Monitoramento',
            body: `O equipamento ${this.where} não respondeu a ${this.failures} verificações seguidas.\nÚltimo erro: ${err.cause?.code || err.message}`,
            senderIp: this.device.host,
          });
        }
      }
      await sleep(HEALTH_INTERVAL, this.abort.signal);
    }
  }

  async checkChannels() {
    let list;
    try {
      list = await this.client.channelStatus();
    } catch (err) {
      if (err instanceof IsapiAuthError) throw err;
      this.ctx.log.warn(`[isapi] ${this.label}: falha ao ler status dos canais: ${err.message}`);
      return;
    }
    list ??= [];

    const previous = this.channels || {};
    const current = {};
    if (!list.length) {
      const analog = await this.client.analogInputs().catch(() => []);
      for (const a of analog) {
        if (a.enabled) current[`A${a.id}`] = { online: null, analog: true, name: a.name };
      }
      if (!analog.length) return;
    }
    for (const ch of list) {
      current[ch.id] = { online: ch.online, detail: ch.detail, ip: ch.ip };
      const before = previous[ch.id];
      if (before && before.online === ch.online) continue;
      if (!ch.online) {
        const invalid = INVALID_CHANNEL_RE.test(ch.detail || '');
        this.ctx.saveEvent({
          deviceId: this.device.id,
          eventType: invalid ? `Canal inválido (${ch.detail})` : 'Câmera desconectada',
          category: invalid ? 'invalid_channel' : 'disconnect',
          channel: `D${ch.id}`,
          cameraName: ch.ip ? `IP ${ch.ip}` : null,
          subject: 'Status do canal',
          body: `Canal D${ch.id} (${ch.ip || 'sem IP'}) offline. Diagnóstico do NVR: ${ch.detail || 'não informado'}`,
          senderIp: this.device.host,
        });
      } else if (before) {
        this.ctx.saveEvent({
          deviceId: this.device.id, eventType: 'Câmera reconectada', category: 'reconnect', channel: `D${ch.id}`,
          cameraName: ch.ip ? `IP ${ch.ip}` : null, subject: 'Status do canal',
          body: `Canal D${ch.id} (${ch.ip || 'sem IP'}) voltou a ficar online.`, senderIp: this.device.host,
        });
      }
    }
    this.channels = current;
    this.ctx.db.setDeviceChannels(this.device.id, current);
    this.ctx.bus.emit('device', { id: this.device.id });
  }

  async streamLoop() {
    let backoff = 5_000;
    while (!this.stopped) {
      try {
        await this.client.alertStream((a) => this.handleAlert(a), {
          signal: this.abort.signal,
          onOpen: () => {
            this.streamUp = true;
            backoff = 5_000;
            if (this.online) this.setStatus('online', this.statusDetail());
            this.ctx.log.info(`[isapi] ${this.label}: fluxo de alertas conectado`);
          },
        });
      } catch (err) {
        if (err instanceof IsapiAuthError) return this.authFailed(err);
        if (!this.stopped) this.ctx.log.warn(`[isapi] ${this.label}: fluxo de alertas caiu (${err.cause?.code || err.message})`);
      }
      this.streamUp = false;
      if (this.online && !this.stopped) this.setStatus('online', this.statusDetail());
      await sleep(backoff, this.abort.signal);
      backoff = Math.min(backoff * 2, 60_000);
    }
  }

  async handleAlert(a) {
    const cls = this.ctx.alerts.accept(this.device.id, a);
    if (!cls) return;
    const { category } = cls;

    const images = [];
    for (const url of a.pictureUrls) {
      try {
        images.push({ ...(await this.client.image(url)), filename: `evento_canal${a.channel ?? ''}.jpg` });
      } catch (err) {
        this.ctx.log.warn(`[isapi] ${this.label}: foto do evento indisponível (${err.message}), usando captura ao vivo`);
      }
    }
    if (!images.length && a.channel && !NO_SNAPSHOT.has(category)) {
      for (let attempt = 1; attempt <= 2 && !images.length; attempt++) {
        try {
          const snap = await this.client.snapshot(a.channel);
          if (snap) images.push({ ...snap, filename: `canal${a.channel}.jpg` });
        } catch (err) {
          this.ctx.log.warn(`[isapi] ${this.label}: snapshot do canal ${a.channel} falhou (tentativa ${attempt}): ${err.message}`);
          if (attempt === 1) await sleep(1500, this.abort.signal);
        }
      }
    }

    this.ctx.alerts.save(this.device, a, cls, images);
  }
}

export function createMonitor(ctx) {
  const workers = new Map();

  const api = {
    start(device) {
      api.stop(device.id);
      let w;
      try {
        w = new DeviceWorker(device, ctx);
      } catch (err) {
        ctx.db.setDeviceStatus(device.id, 'unknown', err.message);
        ctx.log.warn(`[isapi] ${device.alias || device.name}: ${err.message}`);
        return;
      }
      workers.set(device.id, w);
      w.start();
    },
    stop(id) {
      workers.get(id)?.stop();
      workers.delete(id);
    },
    reload(id) {
      const d = ctx.db.getDevice(id);
      if (d?.monitor) api.start(d);
      else api.stop(Number(id));
    },
    startAll() {
      for (const d of ctx.db.monitoredDevices()) api.start(d);
    },
  };
  return api;
}

const CENTER = '<EventTriggerNotification><id>center</id><notificationMethod>center</notificationMethod><notificationRecurrence>beginning</notificationRecurrence></EventTriggerNotification>';
const EXCEPTION_TRIGGERS = ['videomismatch', 'badvideo', 'illaccess', 'nicbroken', 'ipconflict', 'diskfull', 'diskerror', 'recordingfailure'];

// Liga "Notificar centro de monitoramento" nos gatilhos do DVR, que é o que faz o evento sair no alertStream.
export async function enableCenterNotifications(client, { channels, includeMotion = false, log }) {
  const ids = [...EXCEPTION_TRIGGERS];
  for (const ch of channels) {
    ids.push(`videoloss-${ch}`, `tamperdetection-${ch}`);
    if (includeMotion) ids.push(`VMD-${ch}`);
  }
  const result = { updated: [], already: [], unsupported: [] };
  for (const id of ids) {
    try {
      const res = await client.request(`/ISAPI/Event/triggers/${id}`);
      const xml = await res.text();
      if (!res.ok || !xml.includes('<EventTrigger')) { result.unsupported.push(id); continue; }
      if (/<notificationMethod>center<\/notificationMethod>/.test(xml)) { result.already.push(id); continue; }
      let body = xml.trim();
      if (/<EventTriggerNotificationList\s*\/>/.test(body)) body = body.replace(/<EventTriggerNotificationList\s*\/>/, `<EventTriggerNotificationList>${CENTER}</EventTriggerNotificationList>`);
      else if (body.includes('</EventTriggerNotificationList>')) body = body.replace('</EventTriggerNotificationList>', `${CENTER}</EventTriggerNotificationList>`);
      else body = body.replace('</EventTrigger>', `<EventTriggerNotificationList>${CENTER}</EventTriggerNotificationList></EventTrigger>`);
      const put = await client.request(`/ISAPI/Event/triggers/${id}`, { method: 'PUT', body, headers: { 'Content-Type': 'application/xml' } });
      const text = await put.text();
      if (put.ok) result.updated.push(id);
      else result.unsupported.push(`${id} (${text.match(/<statusString>([^<]+)/)?.[1] || put.status})`);
    } catch (err) {
      if (err instanceof IsapiAuthError) throw err;
      log?.warn(`[isapi] gatilho ${id}: ${err.message}`);
      result.unsupported.push(id);
    }
  }
  return result;
}
