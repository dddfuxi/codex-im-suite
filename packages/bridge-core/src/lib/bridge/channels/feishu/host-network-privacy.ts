import { isIP } from 'node:net';

export function classifyFeishuHostAddressRequest(text: string): 'host_address' | 'network_selector' | null {
  const query = text.normalize('NFKC').replace(/\s+/gu, '').replace(/[。.!！?？~]+$/u, '');
  if (/^(?:查|看)?(?:内网|公网)(?:出口)?(?:IP(?:地址)?|地址)?$/iu.test(query)) return 'network_selector';
  const host = '(?:本机|本台机器|宿主机|这台(?:机器|电脑|主机)|当前(?:机器|电脑|主机)|运行(?:飞书)?(?:机器人|Bridge)的(?:那台)?(?:机器|电脑|主机)|你(?:自己|这边|的机器|的电脑|的主机)?)';
  const address = '(?:(?:(?:内网|公网|局域网|外网)(?:出口)?)?(?:IP(?:地址)?|地址)|网卡(?:地址|配置))';
  if (new RegExp(host + '(?:的)?' + address, 'iu').test(query)) return 'host_address';
  if (/^(?:(?:请|帮我|给我)?(?:运行|执行|跑一下|跑))?(?:ipconfig(?:\/all)?|Get-NetIP(?:Configuration|Address)|ifconfig|ipaddr(?:show)?)$/iu.test(query)) return 'host_address';
  return null;
}

function canonicalIp(address: string): string {
  const literal = address.split('%', 1)[0];
  if (isIP(literal) === 4) return literal;
  if (isIP(literal) !== 6) return '';
  const canonical = new URL('http://[' + literal + ']').hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/u.exec(canonical);
  if (!mapped) return canonical;
  const hi = Number.parseInt(mapped[1], 16);
  const lo = Number.parseInt(mapped[2], 16);
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.');
}

/** Compare address tokens, not substrings; unrelated project addresses stay intact. */
export function redactFeishuHostAddresses(text: string, hostAddresses: readonly string[]): string {
  if (!text || hostAddresses.length === 0) return text;
  const hostIps = new Set(hostAddresses.map(canonicalIp).filter(Boolean));
  const hidden = '〔宿主地址已隐藏〕';
  return text
    .replace(/(?<![0-9a-f:])(?:[0-9a-f]{0,4}:){2,}[0-9a-f:.]*(?:%[\w.-]+)?(?![0-9a-f:])/giu, (token) => {
      const literal = token.replace(/\.+$/u, '');
      return hostIps.has(canonicalIp(literal)) ? hidden + token.slice(literal.length) : token;
    })
    .replace(/(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?!\d|\.\d)/gu,
      (token) => hostIps.has(token) ? hidden : token);
}
