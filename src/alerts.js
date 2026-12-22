import { classifyIsapi } from './parser.js';

// Eventos que se repetem enquanto durarem (movimento etc.) são agrupados nessa janela.
const THROTTLE_MS = { motion: 60_000, intrusion: 60_000, alarm_input: 60_000, default: 300_000 };

export const NO_SNAPSHOT = new Set(['hdd', 'illegal_access', 'ip_conflict', 'disconnect', 'record_error']);

function hikDateToIso(value) {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// Trata alertas no formato do ISAPI (EventNotificationAlert), venham do alertStream ou do envio HTTP do DVR.
export function createAlertProcessor({ db, saveEvent }) {
  const lastAlert = new Map();

  return {
    // Retorna a classificação do alerta, ou null se ele deve ser ignorado (keep-alive ou repetição).
    accept(deviceId, a) {
      if (!a.eventType || a.eventState !== 'active') return null;
      const cls = classifyIsapi(a.eventType, a.description);
      const key = `${deviceId}|${a.eventType}|${a.channel ?? ''}`;
      const window = THROTTLE_MS[cls.category] ?? THROTTLE_MS.default;
      if (Date.now() - (lastAlert.get(key) || 0) < window) return null;
      lastAlert.set(key, Date.now());
      return cls;
    },

    save(device, a, { category, label }, images = [], senderIp = device.host) {
      db.touchDeviceSeen(device.id);
      return saveEvent(
        {
          deviceId: device.id,
          eventType: label,
          category,
          channel: a.channel ? `D${a.channel}` : null,
          cameraName: a.channelName,
          eventTime: hikDateToIso(a.dateTime),
          eventTimeRaw: a.dateTime,
          subject: `ISAPI ${a.eventType}`,
          body: a.xml,
          senderIp,
        },
        images
      );
    },
  };
}
