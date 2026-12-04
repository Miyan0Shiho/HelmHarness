import { createHash } from 'node:crypto';

export const MCP_TOOL_PREFIX = 'mcp__';
const MAX_TOOL_NAME = 64;
const HASH_LENGTH = 8;

export interface McpToolIdentity {
  readonly serverId: string;
  readonly serverToolName: string;
}

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, HASH_LENGTH);
}

/** Tool names are restricted to the conservative provider-safe character set. */
export function sanitizeToolSegment(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_-]/g, '_');
  return cleaned.length === 0 ? 'tool' : cleaned;
}

function baseName(identity: McpToolIdentity): string {
  return MCP_TOOL_PREFIX + sanitizeToolSegment(identity.serverId) + '__' + sanitizeToolSegment(identity.serverToolName);
}

function withHash(name: string, identity: McpToolIdentity): string {
  const hash = shortHash(identity.serverId + '\0' + identity.serverToolName);
  return name.slice(0, MAX_TOOL_NAME - HASH_LENGTH - 2) + '__' + hash;
}

/**
 * Allocates collision-free mcp__server__tool names. A name that is too long or
 * would collide with another (server, tool) pair gets a deterministic hash
 * suffix, so discovery order cannot silently change a tool's meaning.
 */
export function allocateMcpToolNames(identities: readonly McpToolIdentity[]): Map<string, string> {
  const result = new Map<string, string>();
  const used = new Set<string>();
  for (const identity of identities) {
    const key = identity.serverId + '\0' + identity.serverToolName;
    let name = baseName(identity);
    if (name.length > MAX_TOOL_NAME) name = withHash(name, identity);
    if (used.has(name)) name = withHash(name, identity);
    let suffix = 2;
    while (used.has(name)) {
      name = withHash(baseName(identity), identity).slice(0, MAX_TOOL_NAME - 3) + '_' + suffix;
      suffix += 1;
    }
    used.add(name);
    result.set(key, name);
  }
  return result;
}

export function mcpToolKey(serverId: string, serverToolName: string): string {
  return serverId + '\0' + serverToolName;
}