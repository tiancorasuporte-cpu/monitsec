// Testa variações da configuração de host HTTP aceitas pelo firmware do DVR.
// Uso: node scripts/probe-httphost.js <host> <usuario> <senha> <dominio> <caminho>
import { IsapiClient, xmlValue } from '../src/isapi.js';

const [host, username, password, domain, path] = process.argv.slice(2);
const client = new IsapiClient({ host, username, password });

const ext = '<Extensions xmlns="urn:selfextension:psiaext-ver10-xsd"><intervalBetweenEvents>0</intervalBetweenEvents></Extensions>';
const item = (proto, port, extra = '') =>
  '<?xml version="1.0" encoding="UTF-8"?><HttpHostNotificationList version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema"><HttpHostNotification>' +
  `<id>1</id><url>${path}</url><protocolType>${proto}</protocolType><parameterFormatType>XML</parameterFormatType>` +
  `<addressingFormatType>hostname</addressingFormatType><hostName>${domain}</hostName><portNo>${port}</portNo>` +
  `<httpAuthenticationMethod>none</httpAuthenticationMethod>${extra}</HttpHostNotification></HttpHostNotificationList>`;

const variants = {
  'HTTP 80 dominio': item('HTTP', 80),
  'HTTP 80 dominio + ext': item('HTTP', 80, ext),
  'HTTPS 443 dominio': item('HTTPS', 443),
  'HTTPS 443 dominio + ext': item('HTTPS', 443, ext),
};

for (const [name, body] of Object.entries(variants)) {
  const res = await client.request('/ISAPI/Event/notification/httpHosts', { method: 'PUT', body, headers: { 'Content-Type': 'application/xml' } });
  const text = await res.text();
  console.log(`${name}: HTTP ${res.status} ${xmlValue(text, 'statusString')} ${xmlValue(text, 'subStatusCode') || ''} ${xmlValue(text, 'subStatusString') || ''}`);
}
const cur = await client.text('/ISAPI/Event/notification/httpHosts');
console.log('atual:', xmlValue(cur, 'protocolType'), xmlValue(cur, 'hostName') || xmlValue(cur, 'ipAddress'), xmlValue(cur, 'portNo'), xmlValue(cur, 'url'));
