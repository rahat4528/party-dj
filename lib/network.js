'use strict';

const os = require('os');

const VIRTUAL_NAME_RE = /(virtualbox|vbox|vmware|vethernet|hyper-v|wsl|docker|br-|veth|virbr|hamachi|zerotier|tailscale|loopback|tunnel|teredo|isatap|npcap)/i;
const WIFI_NAME_RE = /(wi-?fi|wlan|wireless|airport|en0)/i;
const ETHERNET_NAME_RE = /(ethernet|eth\d|lan)/i;

function isPrivateIPv4(ip) {
  if (/^192\.168\.\d+\.\d+$/.test(ip)) return true;
  if (/^10\.\d+\.\d+\.\d+$/.test(ip)) return true;
  const m = ip.match(/^172\.(\d+)\.\d+\.\d+$/);
  if (m) {
    const second = Number(m[1]);
    return second >= 16 && second <= 31;
  }
  return false;
}

function scoreInterface(name, ip) {
  let score = 0;
  if (WIFI_NAME_RE.test(name)) score += 100;
  else if (ETHERNET_NAME_RE.test(name)) score += 50;

  if (VIRTUAL_NAME_RE.test(name)) score -= 120;
  // VirtualBox Host-Only default subnet
  if (ip.startsWith('192.168.56.')) score -= 140;
  // Common Hyper-V / Docker virtual bridge ranges
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip) && !WIFI_NAME_RE.test(name)) score -= 60;

  if (ip.startsWith('192.168.0.') || ip.startsWith('192.168.1.')) score += 40;
  else if (isPrivateIPv4(ip)) score += 20;

  return score;
}

function detectLanInterfaces(port) {
  const ifaces = os.networkInterfaces();
  const candidates = [];

  for (const [name, list] of Object.entries(ifaces)) {
    if (!Array.isArray(list)) continue;
    for (const addr of list) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      if (addr.address.startsWith('169.254.')) continue; // link-local

      const score = scoreInterface(name, addr.address);
      candidates.push({
        name,
        ip: addr.address,
        url: `http://${addr.address}:${port}`,
        isVirtual: score < 0,
        score,
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.ip.localeCompare(b.ip));

  if (candidates.length === 0) {
    candidates.push({
      name: 'localhost',
      ip: '127.0.0.1',
      url: `http://127.0.0.1:${port}`,
      isVirtual: false,
      score: 0,
    });
  }

  return candidates;
}

function isLoopbackAddress(remoteAddress) {
  if (!remoteAddress) return false;
  return (
    remoteAddress === '127.0.0.1' ||
    remoteAddress === '::1' ||
    remoteAddress === '::ffff:127.0.0.1'
  );
}

function isValidHttpUrl(raw) {
  if (typeof raw !== 'string') return false;
  try {
    const u = new URL(raw.trim());
    return (u.protocol === 'http:' || u.protocol === 'https:') && Boolean(u.host);
  } catch {
    return false;
  }
}

module.exports = {
  detectLanInterfaces,
  scoreInterface,
  isLoopbackAddress,
  isValidHttpUrl,
};
