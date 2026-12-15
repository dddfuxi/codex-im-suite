import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { PrefabInventoryError, runPrefabInventory } from './offline-inventory';

const server = new Server({ name: 'unity-prefab-inventory', version: '1.0.0' }, { capabilities: { tools: {} } });
const filters = {
  folder_path: { type: 'string', description: 'Folder relative to the Unity project and starting with Assets. Defaults to Assets.' },
  path_contains: { type: 'string', description: 'Optional case-insensitive substring of the project-relative Prefab path.' },
};
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [
  { name: 'scan_unity_prefab_inventory', description: 'Read Prefab paths and .meta GUIDs from the current Unity project copy. No Editor, visual previews, or scene inspection. complete=false means the list is partial.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { ...filters, limit: { type: 'integer', minimum: 1, maximum: 100 } } } },
  { name: 'export_unity_prefab_inventory', description: 'Export a complete bounded Prefab and GUID inventory of the selected folder as a JSON attachment. Narrow the folder if the inventory is too large.',
    inputSchema: { type: 'object', additionalProperties: false, properties: filters } },
] }));
server.setRequestHandler(CallToolRequestSchema, async request => {
  try {
    const result = runPrefabInventory(process.cwd(), request.params.name, request.params.arguments ?? {});
    return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: { ...result } };
  } catch (error) {
    return { content: [{ type: 'text', text: error instanceof PrefabInventoryError ? error.message : 'Prefab inventory failed.' }], isError: true };
  }
});
server.connect(new StdioServerTransport()).catch(() => { process.exitCode = 1; });
