import path from 'node:path';

const env = process.env;

const bool = (v, def = false) => (v === undefined || v === '' ? def : /^(1|true|yes|sim)$/i.test(v));
const int = (v, def) => (v === undefined || v === '' ? def : Number.parseInt(v, 10));

const dataDir = path.resolve(env.DATA_DIR || './data');

export const config = {
  smtp: {
    host: env.SMTP_HOST || '0.0.0.0',
    port: int(env.SMTP_PORT, 2525),
    user: env.SMTP_USER || '',
    pass: env.SMTP_PASS || '',
    tlsKey: env.SMTP_TLS_KEY || '',
    tlsCert: env.SMTP_TLS_CERT || '',
    secure: bool(env.SMTP_SECURE),
    maxSize: 30 * 1024 * 1024,
  },
  web: {
    port: int(env.WEB_PORT, 8080),
    user: env.WEB_USER || '',
    pass: env.WEB_PASS || '',
  },
  push: {
    port: int(env.PUSH_PORT, 8090),
    // Endereço público pelo qual os DVRs alcançam o receptor (túnel Cloudflare ou IP/DDNS com porta redirecionada).
    publicUrl: (env.PUBLIC_PUSH_URL || '').replace(/\/+$/, ''),
    // Minutos sem nenhum contato (nem keep-alive) para considerar o DVR offline.
    offlineAfterMinutes: int(env.PUSH_OFFLINE_MINUTES, 5),
  },
  // Receptor SIA DC-09 (saída de automação do Hik IP Receiver Pro). 0 desativa.
  dc09: {
    port: int(env.DC09_PORT, 1025),
  },
  hpp: {
    appKey: env.HPP_APP_KEY || '',
    secretKey: env.HPP_SECRET_KEY || '',
    baseUrl: env.HPP_BASE_URL || 'https://api.hik-proconnect.com',
  },
  dataDir,
  dbFile: path.join(dataDir, 'monitsec.db'),
  snapshotsDir: path.join(dataDir, 'snapshots'),
  retentionDays: int(env.RETENTION_DAYS, 1),
};
