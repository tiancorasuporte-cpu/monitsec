// Interpreta os e-mails de alarme/exceção enviados por DVRs, NVRs e câmeras Hikvision.
//
// Formato típico (firmware em inglês):
//   EVENT TYPE:        Video Signal Loss
//   EVENT TIME:        2026-12-18,08:51:00
//   DVR NAME:          Embedded Net DVR
//   DVR S/N:           DS-7208HQHI-K10820190101CCWRD12345678WCVU
//   CAMERA NAME(NUM):  Camera 01(A1)
// Firmwares em português usam "TIPO DE EVENTO", "HORA DO EVENTO", "NOME DO DVR" etc.

export const CATEGORIES = {
  disconnect: { label: 'Desconexão', severity: 'critical' },
  invalid_channel: { label: 'Canal inválido / exceção de vídeo', severity: 'critical' },
  video_loss: { label: 'Perda de vídeo', severity: 'critical' },
  hdd: { label: 'Erro de HD', severity: 'critical' },
  tamper: { label: 'Sabotagem / obstrução', severity: 'high' },
  illegal_access: { label: 'Acesso ilegal', severity: 'high' },
  ip_conflict: { label: 'Conflito de IP', severity: 'high' },
  record_error: { label: 'Falha de gravação', severity: 'high' },
  intrusion: { label: 'Intrusão / cruzamento de linha', severity: 'medium' },
  motion: { label: 'Movimento', severity: 'low' },
  alarm_input: { label: 'Entrada de alarme', severity: 'medium' },
  reconnect: { label: 'Reconectado', severity: 'low' },
  other: { label: 'Outro', severity: 'low' },
};

// eventType do alertStream (ISAPI) -> [categoria, descrição em português]
export const ISAPI_EVENTS = {
  vmd: ['motion', 'Movimento detectado'],
  videoloss: ['video_loss', 'Perda de vídeo'],
  videomismatch: ['invalid_channel', 'Padrão de vídeo incompatível (canal inválido)'],
  badvideo: ['invalid_channel', 'Sinal de vídeo anormal'],
  nicbroken: ['disconnect', 'Rede desconectada'],
  ipconflict: ['ip_conflict', 'Conflito de IP'],
  illaccess: ['illegal_access', 'Acesso ilegal'],
  diskfull: ['hdd', 'HD cheio'],
  diskerror: ['hdd', 'Erro de HD'],
  nodisk: ['hdd', 'Sem HD'],
  hdderror: ['hdd', 'Erro de HD'],
  recordingfailure: ['record_error', 'Falha de gravação'],
  recordexception: ['record_error', 'Falha de gravação'],
  tamperdetection: ['tamper', 'Sabotagem de vídeo'],
  shelteralarm: ['tamper', 'Sabotagem de vídeo'],
  scenechangedetection: ['tamper', 'Mudança de cena'],
  defocus: ['tamper', 'Desfoque'],
  linedetection: ['intrusion', 'Cruzamento de linha'],
  fielddetection: ['intrusion', 'Intrusão'],
  regionentrance: ['intrusion', 'Entrada em região'],
  regionexiting: ['intrusion', 'Saída de região'],
  pir: ['intrusion', 'Alarme PIR'],
  io: ['alarm_input', 'Entrada de alarme'],
  // Eventos gerados pela nuvem do Hik-Partner Pro.
  deviceoffline: ['disconnect', 'Equipamento offline na nuvem'],
  deviceonline: ['reconnect', 'Equipamento online na nuvem'],
  diskrecover: ['reconnect', 'HD recuperado'],
  linkage: ['alarm_input', 'Verificação de vídeo (Linkage)'],
};

export function classifyIsapi(eventType, description) {
  const known = ISAPI_EVENTS[String(eventType || '').toLowerCase()];
  if (known) return { category: known[0], label: known[1] };
  return { category: classify(`${eventType} ${description || ''}`), label: description || eventType };
}

// A ordem importa: a primeira regra que casar define a categoria.
const RULES = [
  ['illegal_access', /illegal (login|access)|acesso ilegal|login ilegal|login invalido|senha invalida/],
  ['invalid_channel', /invalid|inval|mismatch|standard|incompat|nao suportad|not support|resolution|exception de video|video exception|signal exception|excecao de video|excecao de sinal/],
  ['video_loss', /video loss|signal loss|loss of video|perda de video|perda de sinal|sem sinal|no video/],
  ['disconnect', /disconnect|desconect|offline|network (fail|broken|down|exception)|rede (desconect|caiu|falha)|net ?broken|link down|ipc off|camera off/],
  ['hdd', /hdd|hard ?disk|disco|storage|armazenamento/],
  ['ip_conflict', /ip conflict|conflito de ip/],
  ['record_error', /record(ing)? (exception|fail|error)|falha de grava|erro de grava|capture exception/],
  ['tamper', /tamper|sabotag|obstru|video block|defocus|scene change|mudanca de cena|desfoc/],
  ['intrusion', /intrusion|intrus|line ?crossing|cruzamento|cerca virtual|region (entr|exit)|\bpir\b|human|vehicle|pessoa|veiculo/],
  ['motion', /motion|movimento|vmd/],
  ['alarm_input', /alarm input|entrada de alarme|i\/o|sensor/],
];

const FIELD_ALIASES = {
  eventType: ['EVENT TYPE', 'ALARM TYPE', 'TIPO DE EVENTO', 'TIPO DO EVENTO', 'TIPO DE ALARME', 'EVENTO'],
  eventTime: ['EVENT TIME', 'ALARM TIME', 'HORA DO EVENTO', 'DATA DO EVENTO', 'HORARIO DO EVENTO', 'TEMPO DO EVENTO'],
  deviceName: ['DVR NAME', 'NVR NAME', 'DEVICE NAME', 'IPC NAME', 'CAMERA DEVICE NAME', 'NOME DO DVR', 'NOME DO NVR', 'NOME DO DISPOSITIVO', 'NOME DO EQUIPAMENTO'],
  serial: ['DVR S/N', 'NVR S/N', 'DEVICE S/N', 'IPC S/N', 'S/N', 'SERIAL NO', 'SERIAL', 'N/S DO DVR', 'N/S DO NVR', 'N/S', 'NUMERO DE SERIE', 'NO. DE SERIE'],
  camera: ['CAMERA NAME(NUM)', 'CAMERA NAME (NUM)', 'CAMERA NAME', 'NOME DA CAMERA(NUM)', 'NOME DA CAMERA (NUM)', 'NOME DA CAMERA', 'CHANNEL NAME', 'CHANNEL NO', 'CHANNEL', 'CANAL', 'CAMERA'],
  alarmInput: ['ALARM INPUT NAME(NUM)', 'ALARM INPUT', 'ENTRADA DE ALARME'],
  ip: ['IP ADDRESS', 'DEVICE IP', 'ENDERECO IP', 'IP'],
};

const normalize = (s) =>
  String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();

const stripHtml = (html) =>
  String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');

function extractFields(body) {
  const fields = {};
  for (const line of body.split(/\r?\n/)) {
    const m = line.match(/^\s*([^:]{1,40}?)\s*[:：]\s*(.+?)\s*$/);
    if (m) {
      const key = normalize(m[1]);
      if (!(key in fields)) fields[key] = m[2];
    }
  }
  return fields;
}

function pick(fields, aliases) {
  for (const alias of aliases) {
    if (fields[alias]) return fields[alias];
  }
  const keys = Object.keys(fields);
  for (const alias of aliases) {
    const k = keys.find((key) => key.startsWith(alias));
    if (k) return fields[k];
  }
  return null;
}

// "Camera 01(D1)" -> { cameraName: "Camera 01", channel: "D1" }
function splitCamera(value) {
  if (!value) return { cameraName: null, channel: null };
  const m = value.match(/^(.*?)\s*[(\[]\s*([^)\]]+)\s*[)\]]\s*$/);
  if (m) return { cameraName: m[1] || null, channel: m[2] };
  const ch = value.match(/^(?:ch|canal|channel|camera|d|a)?\s*0*(\d{1,3})$/i);
  if (ch) return { cameraName: value, channel: ch[1] };
  return { cameraName: value, channel: null };
}

// Aceita "2026-12-18,08:51:00", "2026-12-18 08:51:00", "18-12-2026 08:51:00", "18/12/2026 08:51:00"
function parseEventTime(value) {
  if (!value) return null;
  const v = value.trim();
  let m = v.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})[ ,T]+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (m) return toIso(m[1], m[2], m[3], m[4], m[5], m[6]);
  m = v.match(/(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})[ ,T]+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (m) return toIso(m[3], m[2], m[1], m[4], m[5], m[6]);
  return null;
}

function toIso(y, mo, d, h, mi, s = '0') {
  const date = new Date(+y, +mo - 1, +d, +h, +mi, +s);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function classify(text) {
  const t = normalize(text).toLowerCase();
  for (const [category, re] of RULES) {
    if (re.test(t)) return category;
  }
  return 'other';
}

export function parseHikvisionMail({ subject, text, html }) {
  const body = (text && text.trim()) || stripHtml(html);
  const fields = extractFields(body);

  const eventType = pick(fields, FIELD_ALIASES.eventType) || subject || 'Evento desconhecido';
  const { cameraName, channel } = splitCamera(pick(fields, FIELD_ALIASES.camera));
  const eventTimeRaw = pick(fields, FIELD_ALIASES.eventTime);

  // Classifica pelo tipo do evento; se não reconhecer, tenta com assunto + corpo.
  let category = classify(eventType);
  if (category === 'other') category = classify(`${subject || ''}\n${body}`);

  return {
    eventType,
    category,
    severity: CATEGORIES[category].severity,
    eventTimeRaw,
    eventTime: parseEventTime(eventTimeRaw),
    deviceName: pick(fields, FIELD_ALIASES.deviceName),
    serial: pick(fields, FIELD_ALIASES.serial),
    deviceIp: pick(fields, FIELD_ALIASES.ip),
    cameraName,
    channel,
    alarmInput: pick(fields, FIELD_ALIASES.alarmInput),
    body,
    fields,
  };
}
