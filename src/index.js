import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { openDb } from './db.js';
import { parseHikvisionMail } from './parser.js';
import { startSmtp } from './smtp.js';
import { startWeb } from './web.js';
import { createEventStore } from './store.js';
import { createMonitor, setCloudClient } from './monitor.js';
import { createCloudService } from './cloud.js';
import { createAlertProcessor } from './alerts.js';
import { startPushReceiver } from './push.js';
import { createDc09Service } from './dc09.js';
import { createIprpService } from './iprp.js';
import { createHikConnectService } from './hikconnect.js';
import { createMoniService } from './moni.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const log = {
  info: (...a) => console.log(new Date().toISOString(), ...a),
  warn: (...a) => console.warn(new Date().toISOString(), ...a),
  error: (...a) => console.error(new Date().toISOString(), ...a),
};

fs.mkdirSync(config.snapshotsDir, { recursive: true });
const db = openDb(config.dbFile);
const bus = new EventEmitter();
bus.setMaxListeners(0);

const saveEvent = createEventStore({ db, bus, snapshotsDir: config.snapshotsDir, log });
const alerts = createAlertProcessor({ db, saveEvent });
const cloud = createCloudService(config.hpp, { db, bus, alerts, log, onCloudReady: (id) => monitor.reload(id) });
setCloudClient(cloud.hpp);
const monitor = createMonitor({ db, bus, saveEvent, alerts, log });

function isImage(att) {
  return /^image\//i.test(att.contentType || '') || /\.(jpe?g|png|bmp|gif)$/i.test(att.filename || '');
}

async function handleMail(mail, session) {
  const parsed = parseHikvisionMail({ subject: mail.subject, text: mail.text, html: mail.html });
  const senderIp = (session.remoteAddress || '').replace(/^::ffff:/, '');
  const mailFrom = mail.from?.value?.[0]?.address || session.envelope?.mailFrom?.address || null;

  const deviceId = db.upsertDevice({
    name: parsed.deviceName,
    serial: parsed.serial,
    ip: parsed.deviceIp || senderIp,
    mailFrom,
  });

  const images = (mail.attachments || [])
    .filter(isImage)
    .map((att) => ({ content: att.content, mime: att.contentType, filename: att.filename }));

  saveEvent(
    {
      deviceId,
      eventType: parsed.eventType,
      category: parsed.category,
      severity: parsed.severity,
      channel: parsed.channel,
      cameraName: parsed.cameraName || parsed.alarmInput,
      eventTime: parsed.eventTime,
      eventTimeRaw: parsed.eventTimeRaw,
      subject: mail.subject || null,
      body: parsed.body,
      senderIp,
    },
    images
  );
}

function purgeOld() {
  if (!config.retentionDays) return;
  const cutoff = new Date(Date.now() - config.retentionDays * 86400e3).toISOString();
  const { removed, files } = db.purgeOlderThan(cutoff);
  for (const f of files) fs.rmSync(path.join(config.snapshotsDir, f), { force: true });
  for (const day of fs.readdirSync(config.snapshotsDir)) {
    const dir = path.join(config.snapshotsDir, day);
    if (fs.statSync(dir).isDirectory() && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  }
  if (!removed) return;
  try {
    db.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.raw.exec('VACUUM');
  } catch (err) {
    log.warn(`[retenção] banco não foi compactado: ${err.message}`);
  }
  const prazo = config.retentionDays === 1 ? '1 dia' : `${config.retentionDays} dias`;
  log.info(`[retenção] ${removed} evento(s) com mais de ${prazo} removidos, com as fotos`);
}

startSmtp(config.smtp, handleMail, log);
startPushReceiver(config.push, { db, bus, alerts, saveEvent, log });
const dc09 = createDc09Service(config.dc09, { db, bus, saveEvent, log });
dc09.start();
const iprp = createIprpService({ db, bus, saveEvent, log });
iprp.start();
const hikconnect = createHikConnectService({ db, bus, saveEvent, log, lookupName: (serial) => cloud.lookupName(serial) });
hikconnect.start();
const moni = createMoniService({ db, bus, log });
moni.start({ commandPort: 18080 });
dc09.setHttpHandler((req, res, body) => moni.handleGateway(req, res, body));
startWeb(config.web, { db, bus, monitor, cloud, dc09, iprp, hikconnect, moni, pushCfg: config.push, snapshotsDir: config.snapshotsDir, publicDir: path.join(rootDir, 'public') }, log);
monitor.startAll();
cloud.start();

log.info(`[retenção] eventos e fotos ficam ${config.retentionDays === 1 ? '1 dia' : `${config.retentionDays} dias`}`);
purgeOld();
setInterval(purgeOld, 3600e3).unref();
