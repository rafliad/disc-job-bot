import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import { isRecord, validateApplication } from './apply-form';
import { saveApplication } from './applications';
import { forumForOwner } from './authorization';
import { registerMcpStatus } from './mcp-status';
import { registerMcpList } from './mcp-list';
import { registerMcpEdit } from './mcp-edit';

// Optional secrets: existing Discord deployments do not need to enable MCP.
export type McpEnv = Env & { TRACKER_MCP_TOKEN?: string; TRACKER_MCP_OWNER_ID?: string; TRACKER_MCP_LINKS?: string };
const tokenFormat = /^[0-9a-f]{64}$/;
const encoder = new TextEncoder();

function ownerForLink(link: string, env: McpEnv): string | undefined {
	if (!tokenFormat.test(link) || !env.TRACKER_MCP_LINKS) return;
	try {
		const links: unknown = JSON.parse(env.TRACKER_MCP_LINKS);
		if (!isRecord(links)) return;
		const encoded = encoder.encode(link);
		const matches = Object.entries(links).filter(([, key]) =>
			typeof key === 'string' && tokenFormat.test(key) && crypto.subtle.timingSafeEqual(encoded, encoder.encode(key)));
		return matches.length === 1 ? matches[0][0] : undefined;
	} catch {
		return;
	}
}

export async function handleTrackerMcp(request: Request, env: McpEnv, ctx: ExecutionContext, link?: string): Promise<Response> {
	let owner: string | undefined;
	if (link !== undefined) {
		owner = ownerForLink(link, env);
	} else {
		const secret = env.TRACKER_MCP_TOKEN;
		owner = env.TRACKER_MCP_OWNER_ID;
		if (!secret || !tokenFormat.test(secret) || !owner) return new Response('Not found', { status: 404 });
		const presented = /^Bearer ([0-9a-f]{64})$/i.exec(request.headers.get('Authorization') ?? '')?.[1];
		if (!presented || !crypto.subtle.timingSafeEqual(encoder.encode(presented), encoder.encode(secret))) {
			return new Response('Unauthorized', { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } });
		}
	}
	const user = owner && forumForOwner(owner, env);
	if (!user) return link !== undefined ? new Response('Not found', { status: 404 })
		: new Response('Tracker owner is not configured', { status: 503 });
	// ChatGPT and Codex call from their servers or native clients; reject browser-originated requests.
	if (request.headers.has('Origin')) return new Response('Origin not allowed', { status: 403 });
	if (request.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: { Allow: 'POST' } });
	const server = new McpServer({ name: 'discord-job-tracker', version: '1.0.0' });
	server.registerTool('add_application', {
		description: 'Log an already submitted job application in the configured owner’s Discord tracker. Generate a fresh random UUID v4 per application and reuse it on retries of the same submission. This does not apply for the job. Only call when the user asks to log it. If a possible duplicate is returned, show the existing post and ask whether this is a separate opening before retrying.',
		inputSchema: z.strictObject({
			company: z.string().max(100),
			position: z.string().max(100),
			job_url: z.string().max(1000).optional(),
			notes: z.string().max(2000).optional(),
			confirm_distinct: z.boolean().optional().describe('For a possible duplicate without a job URL only. Set true only after the user confirms it is a separate opening.'),
			request_id: z.uuidv4().describe('Random UUID v4 for this submission; reuse on retry.'),
		}),
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
	}, async ({ request_id, confirm_distinct, ...details }) => {
		// Link IDs are namespaced by owner, so the same UUID cannot collide across links.
		const prefix = link === undefined ? 'mcp:' : `mcp:${user.ownerDiscordId}:`;
		const validated = validateApplication(prefix + request_id.toLowerCase(), details);
		if ('error' in validated) return { isError: true, content: [{ type: 'text', text: validated.error }] };
		try {
			const save = saveApplication(validated.value, user, env, { confirmDistinct: confirm_distinct === true });
			// Finish linking the D1 row even if the client disconnects while saving.
			ctx.waitUntil(save);
			const result = await save;
			return {
				content: [{ type: 'text', text: result.message }],
				...(result.postUrl ? { structuredContent: { application_id: result.match?.id ?? validated.value.id, post_url: result.postUrl,
					...(result.match ? { outcome: result.match.outcome } : {}) } } : { isError: true }),
			};
		} catch {
			return { isError: true, content: [{ type: 'text', text: 'Could not confirm the save. Check the tracker before retrying with the same request ID.' }] };
		}
	});
	registerMcpStatus(server, user, env, ctx);
	registerMcpList(server, user, env);
	registerMcpEdit(server, user, env, ctx);
	const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true, maxRequestBodySize: 32 * 1024 });
	await server.connect(transport);
	return transport.handleRequest(request);
}
