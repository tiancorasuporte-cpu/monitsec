import fs from 'node:fs';
import { SMTPServer } from 'smtp-server';
import { simpleParser } from 'mailparser';

export function startSmtp(cfg, onMail, log = console) {
  const hasTls = Boolean(cfg.tlsKey && cfg.tlsCert);
  const requireAuth = Boolean(cfg.user);

  const server = new SMTPServer({
    banner: 'MonitSec Hikvision receiver',
    size: cfg.maxSize,
    secure: hasTls && cfg.secure,
    ...(hasTls && { key: fs.readFileSync(cfg.tlsKey), cert: fs.readFileSync(cfg.tlsCert) }),
    // DVRs Hikvision costumam enviar sem TLS; sem isso o AUTH seria recusado.
    allowInsecureAuth: true,
    disabledCommands: hasTls ? [] : ['STARTTLS'],
    authOptional: !requireAuth,
    authMethods: ['PLAIN', 'LOGIN'],
    logger: false,

    onConnect(session, cb) {
      log.info(`[smtp] conexão de ${session.remoteAddress}`);
      cb();
    },

    onAuth(auth, session, cb) {
      if (!requireAuth || (auth.username === cfg.user && auth.password === cfg.pass)) {
        return cb(null, { user: auth.username || 'dvr' });
      }
      log.warn(`[smtp] autenticação recusada para "${auth.username}" de ${session.remoteAddress}`);
      return cb(new Error('Invalid username or password'));
    },

    onData(stream, session, cb) {
      simpleParser(stream)
        .then((mail) => onMail(mail, session))
        .then(() => cb())
        .catch((err) => {
          log.error('[smtp] falha ao processar e-mail:', err);
          // Responde OK mesmo assim para o DVR não ficar reenviando indefinidamente.
          cb();
        });
    },
  });

  server.on('error', (err) => log.error('[smtp] erro:', err.message));
  server.listen(cfg.port, cfg.host, () => {
    log.info(
      `[smtp] escutando em ${cfg.host}:${cfg.port} (auth ${requireAuth ? 'obrigatória' : 'opcional'}, ` +
        `TLS ${hasTls ? (cfg.secure ? 'implícito' : 'STARTTLS') : 'desativado'})`
    );
  });
  return server;
}
