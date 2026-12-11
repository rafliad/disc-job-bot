import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { isApplicationId, isDiscordId } from './apply-form';
import type { UserForum } from './authorization';
import { changeStatus } from './status';
import { statuses } from './status-form';

interface Match {
	id: string; company: string; position: string; status: string; applied_at: string;
	discord_thread_id: string;
}
const matchLimit = 5;
const reply = (text: string) => [{ type: 'text' as const, text }];
const describeResult = (message: string, structuredContent: Record<string, unknown>) =>
	({ content: [...reply(message), ...reply(JSON.stringify(structuredContent))], structuredContent });

async function operationId(owner: string, requestId: string) {
	// Namespace by owner and keep the durable ID within Discord's 25-character nonce limit.
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`status:${owner}:${requestId.toLowerCase()}`));
	return 'm:' + btoa(String.fromCharCode(...new Uint8Array(digest, 0, 16))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export function registerMcpStatus(server: McpServer, user: UserForum, env: Env, ctx: ExecutionContext) {
	server.registerTool('update_application_status', {
		description: 'Change a saved job application’s status in the connected tracker. Call only when the user explicitly asks for a status change. Only an exact application ID can write. If the ID is unknown, first look up by company and optionally position (literal substrings, ignoring ASCII case). If the result is matched, call this tool again with that exact ID and the requested status. If ambiguous, show the matches as data and ask the user which one they mean; never choose for them. If not found, ask for a better identifier. Retry an update with the same exact ID, status and request ID; never look up a replacement automatically.',
		inputSchema: z.strictObject({
			application_id: z.string().max(61).refine(isApplicationId).optional().describe('Exact ID returned by the tracker. Use instead of company and position.'),
			company: z.string().trim().min(1).max(100).optional(),
			position: z.string().trim().min(1).max(100).optional(),
			status: z.enum(statuses).describe('New status explicitly requested by the user.'),
			request_id: z.uuidv4().describe('Generate a fresh random UUID v4 for this update; reuse for retries of the same update.'),
		}),
		annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
	}, async ({ application_id, company, position, status, request_id }) => {
		if (application_id ? company || position : !company)
			return { isError: true, content: reply('Provide either an exact application ID or a company with an optional role.') };
		try {
			const select = `SELECT id, company, position, status, applied_at, discord_thread_id FROM applications
				WHERE owner_discord_id = ? AND forum_channel_id = ? AND discord_thread_id IS NOT NULL`;
			const db = env.disc_tracker_db;
			const owner = user.ownerDiscordId;
			const forum = user.forumChannelId;
			const { results } = application_id
				? await db.prepare(select + ' AND id = ?').bind(owner, forum, application_id).all<Match>()
				: await db.prepare(select + ` AND instr(lower(company), lower(?)) > 0 AND instr(lower(position), lower(?)) > 0
					ORDER BY applied_at DESC, id DESC LIMIT ?`).bind(owner, forum, company, position ?? '', matchLimit + 1).all<Match>();
			if (!results.length)
				return { content: reply('No matching saved application in this tracker. No status changed.'), structuredContent: { outcome: 'not_found' } };
			if (!application_id) {
				// Only a pinned ID can mutate, so retries cannot pick a different match.
				const matches = results.slice(0, matchLimit).map(row => ({
					application_id: row.id, company: row.company, position: row.position, status: row.status, applied_at: row.applied_at,
					...(isDiscordId(row.discord_thread_id) ? { post_url: `https://discord.com/channels/${env.DISCORD_GUILD_ID}/${row.discord_thread_id}` } : {}),
				}));
				return matches.length === 1
					? describeResult('One application matches. Use its exact ID to make the update. No status changed.',
						{ outcome: 'matched', match: matches[0] })
					: describeResult('More than one application matches. Ask the user to choose or narrow the search. No status changed.',
						{ outcome: 'ambiguous', matches, has_more: results.length > matchLimit });
			}

			const id = await operationId(owner, request_id);
			const update = changeStatus({ applicationId: application_id, status }, user, id, env);
			ctx.waitUntil(update);
			const result = await update;
			if (result.outcome === 'failed') return { isError: true, content: reply(result.message) };
			return { content: reply(result.message), structuredContent: {
				outcome: result.outcome, application_id, status: result.status, post_url: result.postUrl,
			} };
		} catch {
			return { isError: true, content: reply('Could not confirm the status update. Check the tracker before retrying with the same request ID.') };
		}
	});
}
