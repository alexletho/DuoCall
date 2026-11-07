// Minimal UPnP IGD client: asks the home router to forward a TCP port to this computer.
// No dependencies. Works with most home routers that have UPnP enabled.
const dgram = require('dgram');
const http = require('http');

const SSDP_ADDR = '239.255.255.250';
const SSDP_PORT = 1900;
const TARGETS = [
  'urn:schemas-upnp-org:device:InternetGatewayDevice:1',
  'urn:schemas-upnp-org:device:InternetGatewayDevice:2',
  'urn:schemas-upnp-org:service:WANIPConnection:1',
  'urn:schemas-upnp-org:service:WANIPConnection:2',
  'urn:schemas-upnp-org:service:WANPPPConnection:1',
];

function discover(timeoutMs = 2500) {
  return new Promise((resolve) => {
    const found = new Set();
    let sock;
    try { sock = dgram.createSocket({ type: 'udp4', reuseAddr: true }); } catch { return resolve([]); }
    const finish = () => { try { sock.close(); } catch {} resolve([...found]); };
    sock.on('error', finish);
    sock.on('message', (buf) => {
      const m = /^location:\s*(.+)$/im.exec(buf.toString());
      if (m) found.add(m[1].trim());
    });
    sock.bind(() => {
      for (const st of TARGETS) {
        const msg = Buffer.from(
          'M-SEARCH * HTTP/1.1\r\n' +
          `HOST: ${SSDP_ADDR}:${SSDP_PORT}\r\n` +
          'MAN: "ssdp:discover"\r\nMX: 2\r\n' +
          `ST: ${st}\r\n\r\n`);
        sock.send(msg, SSDP_PORT, SSDP_ADDR, () => {});
      }
    });
    setTimeout(finish, timeoutMs);
  });
}

function request(url, { method = 'GET', headers = {}, body } = {}, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers, timeout: timeoutMs }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, body: data, localAddress: req.socket.localAddress }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

const tag = (xml, name) => {
  const m = new RegExp(`<(?:\\w+:)?${name}>([^<]*)</(?:\\w+:)?${name}>`, 'i').exec(xml);
  return m ? m[1].trim() : null;
};

async function findGateway(locations) {
  for (const location of locations || await discover()) {
    try {
      const desc = await request(location);
      const services = desc.body.match(/<service>[\s\S]*?<\/service>/gi) || [];
      for (const s of services) {
        const type = tag(s, 'serviceType');
        if (!type || !/WAN(IP|PPP)Connection/.test(type)) continue;
        const base = tag(desc.body, 'URLBase') || location;
        return {
          serviceType: type,
          controlURL: new URL(tag(s, 'controlURL'), base).toString(),
          localAddress: desc.localAddress.replace(/^::ffff:/, ''),
        };
      }
    } catch {}
  }
  return null;
}

async function soap(gw, action, args = {}) {
  const argXml = Object.entries(args).map(([k, v]) => `<${k}>${v}</${k}>`).join('');
  const body =
    '<?xml version="1.0"?>' +
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
    `<s:Body><u:${action} xmlns:u="${gw.serviceType}">${argXml}</u:${action}></s:Body></s:Envelope>`;
  const res = await request(gw.controlURL, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/xml; charset="utf-8"',
      SOAPAction: `"${gw.serviceType}#${action}"`,
      'Content-Length': Buffer.byteLength(body),
    },
    body,
  });
  if (res.status !== 200) {
    const err = new Error(`${action} failed: ${tag(res.body, 'errorDescription') || res.status}`);
    err.code = tag(res.body, 'errorCode');
    throw err;
  }
  return res.body;
}

// Returns { externalIp, close() } or throws.
async function mapPort(port, description = 'DuoCall', locations) {
  const gw = await findGateway(locations);
  if (!gw) throw new Error('роутер с UPnP не найден');
  const add = (lease) => soap(gw, 'AddPortMapping', {
    NewRemoteHost: '', NewExternalPort: port, NewProtocol: 'TCP', NewInternalPort: port,
    NewInternalClient: gw.localAddress, NewEnabled: 1, NewPortMappingDescription: description,
    NewLeaseDuration: lease,
  });
  try { await add(12 * 3600); }
  catch (e) { if (e.code === '725') await add(0); else throw e; } // 725 = only permanent leases
  let externalIp = null;
  try { externalIp = tag(await soap(gw, 'GetExternalIPAddress'), 'NewExternalIPAddress'); } catch {}
  return {
    externalIp,
    close: () => soap(gw, 'DeletePortMapping', { NewRemoteHost: '', NewExternalPort: port, NewProtocol: 'TCP' }).catch(() => {}),
  };
}

module.exports = { mapPort, discover, findGateway };
