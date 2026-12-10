import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import { validateApplication } from './apply-form';
import { saveApplication } from './applications';
import { forumForOwner } from './authorization';

// Optional secrets: existing Discord deployments do not need to enable MCP.
export type McpEnv = Env & { TRACKER_MCP_TOKEN?: string; TRACKER_MCP_OWNER_ID?: string };
const tokenFormat = /^[0-9a-f]{64}$/;
const encoder = new TextEncoder();

export async function handleTrackerMcp(request: Request, env: McpEnv, ctx: ExecutionContext): Promise<Response> {
	const secret = env.TRACKER_MCP_TOKEN;
	const owner = env.TRACKER_MCP_OWNER_ID;
	if (!secret || !tokenFormat.test(secret) || !owner) return new Response('Not found', { status: 404 });
	const presented = /^Bearer ([0-9a-f]{64})$/i.exec(request.headers.get('Authorization') ?? '')?.[1];
	if (!presented || !crypto.subtle.timingSafeEqual(encoder.encode(presented), encoder.encode(secret))) {
		return new Response('Unauthorized', { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } });
	}
	const user = forumForOwner(owner, env);
	if (!user) return new Response('Tracker owner is not configured', { status: 503 });
	// This is a local-client endpoint; browser-originated calls are not supported.
	if (request.headers.has('Origin')) return new Response('Origin not allowed', { status: 403 });
	if (request.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: { Allow: 'POST' } });
	const server = new McpServer({ name: 'discord-job-tracker', version: '1.0.0' });
	server.registerTool('add_application', {
		description: 'Log an already submitted job application in the configured owner’s Discord tracker. Generate a fresh random UUID v4 per application and reuse it on retries of the same submission. This does not apply for the job. Only call when the user asks to log it.',
		inputSchema: z.strictObject({
			company: z.string().max(100),
			position: z.string().max(100),
			job_url: z.string().max(1000).optional(),
			notes: z.string().max(2000).optional(),
			request_id: z.uuidv4().describe('Random UUID v4 for this submission; reuse on retry.'),
		}),
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
	}, async ({ request_id, ...details }) => {
		const validated = validateApplication('mcp:' + request_id.toLowerCase(), details);
		if ('error' in validated) return { isError: true, content: [{ type: 'text', text: validated.error }] };
		try {
			const save = saveApplication(validated.value, user, env);
			// Finish linking the D1 row even if the client disconnects while saving.
			ctx.waitUntil(save);
			const result = await save;
			return {
				content: [{ type: 'text', text: result.message }],
				...(result.postUrl ? { structuredContent: { application_id: validated.value.id, post_url: result.postUrl } } : { isError: true }),
			};
		} catch {
			return { isError: true, content: [{ type: 'text', text: 'Could not confirm the save. Check the tracker before retrying with the same request ID.' }] };
		}
	});
	const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true, maxRequestBodySize: 32 * 1024 });
	await server.connect(transport);
	return transport.handleRequest(request);
}
