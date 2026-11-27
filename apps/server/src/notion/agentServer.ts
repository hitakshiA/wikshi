import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { ListToolsRequestSchema, CallToolRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js'
import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk'
import { notionClient, notionToken, countAgentCall } from './mcp.ts'
import { log } from '../log.ts'

// Notion's own MCP tools, handed to the Wikshi agent. A thin in-process proxy
// sits in front of mcp.notion.com so the session always uses a fresh token
// (Notion's access tokens are short-lived and refresh tokens rotate) and so
// background jobs only ever get the read tools.

const READ = /^notion-(search|fetch|get-[a-z-]+|query-[a-z-]+|list-[a-z-]+)$/
const WRITE = new Set(['notion-create-pages', 'notion-update-page', 'notion-create-comment', 'notion-create-meeting-note'])
// tools that act on Notion's own agents, memory, skills or settings: never needed here
const NEVER = /calendar|session|skill|memory|agent|sidebar|favorite|setup|tool-access|delete|version/

const toolCache = new Map<string, { at: number; tools: Tool[] }>()

export async function notionTools(userId: string): Promise<Tool[]> {
  const hit = toolCache.get(userId)
  if (hit && Date.now() - hit.at < 30 * 60_000) return hit.tools
  const c = await notionClient(userId)
  if (!c) return []
  try {
    const { tools } = await c.listTools()
    toolCache.set(userId, { at: Date.now(), tools })
    return tools
  } finally { await c.close().catch(() => {}) }
}

/** The Notion tool names Wikshi may use in this mode. */
export const allowedNotion = (name: string, write: boolean) => !NEVER.test(name) && (READ.test(name) || (write && WRITE.has(name)))

/** An SDK MCP server exposing the user's Notion tools, or null if they haven't connected Notion. */
export async function notionAgentServer(userId: string, opts: { write: boolean }): Promise<{ server: McpSdkServerConfigWithInstance; names: string[] } | null> {
  if (!(await notionToken(userId))) return null
  const tools = (await notionTools(userId).catch(err => { log.warn({ err: String(err) }, 'notion tools unavailable'); return [] }))
    .filter(t => allowedNotion(t.name, opts.write))
  if (!tools.length) return null
  const mcp = new McpServer({ name: 'notion', version: '1.0.0' }, { capabilities: { tools: {} } })
  mcp.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }))
  mcp.server.setRequestHandler(CallToolRequestSchema, async req => {
    if (!tools.some(t => t.name === req.params.name)) return { content: [{ type: 'text', text: `${req.params.name} is not available here` }], isError: true }
    countAgentCall(userId, req.params.name)
    const c = await notionClient(userId)
    if (!c) return { content: [{ type: 'text', text: 'Notion is not connected (the user needs to reconnect it in Settings).' }], isError: true }
    try {
      const r = await c.callTool({ name: req.params.name, arguments: req.params.arguments ?? {} })
      return r as never
    } catch (err) {
      return { content: [{ type: 'text', text: `Notion error: ${String((err as Error).message ?? err).slice(0, 300)}` }], isError: true }
    } finally { await c.close().catch(() => {}) }
  })
  return { server: { type: 'sdk', name: 'notion', instance: mcp }, names: tools.map(t => `mcp__notion__${t.name}`) }
}
