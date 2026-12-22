import fs from 'node:fs';
import path from 'node:path';
import { CATEGORIES } from './parser.js';
import { setorOf, PHOTO_GROUP_MS } from './moni.js';

const IMAGE_EXT = { 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/png': '.png', 'image/bmp': '.bmp', 'image/gif': '.gif' };
const SEVERITY_RANK = { low: 1, medium: 2, high: 3, critical: 4 };

function groupKey(device, channel) {
  const setor = setorOf(device, channel);
  if (device?.moni_cliente) {
    return `c:${device.moni_empresa ?? ''}|${device.moni_cliente}|${device.moni_particao || '01'}|${setor}`;
  }
  return `d:${device?.id ?? ''}|${channel || ''}|${setor}`;
}

// Grava o evento e as imagens, e avisa o painel em tempo real.
export function createEventStore({ db, bus, snapshotsDir, log }) {
  function writeImages(eventId, receivedAt, images, startIndex) {
    const day = receivedAt.slice(0, 10);
    const dir = path.join(snapshotsDir, day);
    if (images.length) fs.mkdirSync(dir, { recursive: true });
    images.forEach((img, i) => {
      const ext = (path.extname(img.filename || '') || IMAGE_EXT[(img.mime || '').toLowerCase()] || '.jpg').toLowerCase();
      const name = `${eventId}_${startIndex + i + 1}${ext}`;
      fs.writeFileSync(path.join(dir, name), img.content);
      db.insertSnapshot(eventId, { filePath: `${day}/${name}`, filename: img.filename || name, mime: img.mime, size: img.content.length });
    });
  }

  function openGroup(e, receivedAt) {
    if (!e.deviceId) return null;
    const device = db.getDevice(e.deviceId);
    if (!device) return null;
    const key = groupKey(device, e.channel);
    const since = new Date(Date.now() - PHOTO_GROUP_MS).toISOString();
    for (const row of db.openPhotoEvents(since)) {
      const opened = Date.parse(row.opened_at || row.received_at);
      if (!Number.isFinite(opened) || Date.parse(receivedAt) - opened > PHOTO_GROUP_MS) continue;
      const owner = {
        id: row.device_id,
        moni_cliente: row.moni_cliente,
        moni_particao: row.moni_particao,
        moni_empresa: row.moni_empresa,
        moni_setores: row.moni_setores,
      };
      if (groupKey(owner, row.channel) === key) return row;
    }
    return null;
  }

  return function saveEvent(e, images = []) {
    const receivedAt = new Date().toISOString();
    const open = images.length ? openGroup(e, receivedAt) : null;
    if (open) {
      const before = db.snapshotFiles(open.id).length;
      writeImages(open.id, receivedAt, images, before);
      const severity = (SEVERITY_RANK[e.severity] || 0) > (SEVERITY_RANK[open.severity] || 0) ? e.severity : null;
      db.touchGroupedEvent(open.id, { receivedAt, eventTime: e.eventTime ?? null, severity });
      const event = db.getEvent(open.id);
      event.grouped = true;
      log.info(
        `[evento #${open.id}] foto agrupada | ${event.device_alias || event.device_name || e.senderIp || '-'} | canal ${e.channel ?? '-'} | ${event.snapshots.length} imagem(ns)`
      );
      bus.emit('event', event);
      return event;
    }

    const eventId = db.insertEvent({
      deviceId: e.deviceId,
      eventType: e.eventType,
      category: e.category,
      severity: e.severity ?? CATEGORIES[e.category]?.severity ?? 'low',
      channel: e.channel ?? null,
      cameraName: e.cameraName ?? null,
      eventTime: e.eventTime ?? null,
      eventTimeRaw: e.eventTimeRaw ?? null,
      receivedAt,
      subject: e.subject ?? null,
      body: e.body ?? null,
      senderIp: e.senderIp ?? null,
    });

    writeImages(eventId, receivedAt, images, 0);

    const event = db.getEvent(eventId);
    log.info(
      `[evento #${eventId}] ${CATEGORIES[e.category]?.label} | ${e.eventType} | ` +
        `${event.device_alias || event.device_name || e.senderIp || '-'} | canal ${e.channel ?? '-'} | ${images.length} imagem(ns)`
    );
    bus.emit('event', event);
    return event;
  };
}
