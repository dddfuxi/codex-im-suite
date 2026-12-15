import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseMcpCredentialMaintenanceCommand } from '../../lib/bridge/application/mcp-credential-maintenance-policy.js';

describe('MCP credential maintenance parser', () => {
  it('recognizes only complete maintenance requests without rewriting service names', () => {
    assert.deepEqual(parseMcpCredentialMaintenanceCommand('/mcp-credential repair tapdMCP'), { action: 'repair', service: 'tapdMCP' });
    assert.deepEqual(parseMcpCredentialMaintenanceCommand('修复 TAPD 凭证加载。'), { action: 'repair', service: 'TAPD' });
    assert.deepEqual(parseMcpCredentialMaintenanceCommand('轮换TAPD凭证'), { action: 'rotate', service: 'TAPD' });
    assert.deepEqual(parseMcpCredentialMaintenanceCommand('查看 TAPD 凭证状态'), { action: 'status', service: 'TAPD' });
    assert.deepEqual(parseMcpCredentialMaintenanceCommand('授权 TAPD 凭证维护'), { action: 'delegate', service: 'TAPD' });
    assert.deepEqual(parseMcpCredentialMaintenanceCommand('撤销 TAPD 凭证维护授权。'), { action: 'revoke', service: 'TAPD' });
    assert.deepEqual(parseMcpCredentialMaintenanceCommand('/mcp-credential delegate tapdMCP'), { action: 'delegate', service: 'tapdMCP' });
    assert.deepEqual(parseMcpCredentialMaintenanceCommand('/mcp-credential revoke tapdMCP'), { action: 'revoke', service: 'tapdMCP' });
    assert.equal(parseMcpCredentialMaintenanceCommand('请解释“修复 TAPD 凭证”是什么意思'), undefined);
    assert.equal(parseMcpCredentialMaintenanceCommand('修复 TAPD 凭证并查单'), undefined);
    assert.equal(parseMcpCredentialMaintenanceCommand('如何授权 TAPD 凭证维护？'), undefined);
    assert.equal(parseMcpCredentialMaintenanceCommand('我要求你自己授权'), undefined);
    assert.equal(parseMcpCredentialMaintenanceCommand('授权所有服务的凭证维护'), undefined);
  });

  it('consumes the malformed reserved namespace and admits no authority or payload parameters', () => {
    for (const text of [
      '/mcp-credential grant TAPD', '/mcp-credentials repair TAPD', '/mcp-credential rotate TAPD secret=example',
      '/mcp-credential rotate C:\\tmp\\t', '/mcp-credential rotate ../test', '/mcp-credential repair TAPD\nrotate',
      '/mcp-credential rotate TAPD_TOKEN=example', '/mcp-credential status ＴＡＰＤ',
      '/MCP-CREDENTIAL rotate TAPD', '/mcp-credential status ' + 'A'.repeat(33),
      '/mcp-credential delegate TAPD owner=yes', '/mcp-credential revoke TAPD fixture-marker',
      '/mcp-credential delegate TAPD\u2028', '授权 TAPD 凭证维护 fixture-marker',
      '授权 TAPD 凭证维护\u2029', '授权 TAPD 凭证维护。 fixture-marker',
      '授权 TAPD 凭证维护并查单', '撤销 TAPD 凭证维护授权\nfixture-marker',
      '撤销 TAPD 凭证维护授权吗？', '授权 ' + 'A'.repeat(100) + ' 凭证维护 fixture-marker',
    ]) assert.equal(parseMcpCredentialMaintenanceCommand(text), null, text);
  });
});
