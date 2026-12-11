import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import worker from '../src/index';
import { friendId, guildId, ownerId, signedRequest } from './helpers';

const token = '0123456789abcdef'.repeat(4);
const forum = '333333333333333333';
const thread = '666666666666666666';
const bindings = { ...env, TRACKER_MCP_TOKEN: token, TRACKER_MCP_OWNER_ID: ownerId };
const args = { company: 'Example Co', position: 'Engineer', request_id: '0ce680db-8566-462b-a62e-256ca3e0a448' };
async function rpc(method: string, params?: unknown, authorization = 'Bearer ' + token, vars: Parameters<typeof worker.fetch>[1] = bindings, path = '/mcp') {
	const ctx = createExecutionContext();
	const response = await worker.fetch(new Request<unknown, IncomingRequestCfProperties>('https://example.com' + path, {
		method: 'POST',
		headers: { authorization, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version':'2025-11-25' },
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
	}), vars, ctx);
	await waitOnExecutionContext(ctx);
	return response;
}
const call = (input: unknown = args) => rpc('tools/call', { name: 'add_application', arguments: input });
function discord(fail = false, targetForum = forum, targetThread = thread) {
	return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
		const request = new Request(String(input), init);
		if (request.url.includes('/webhooks/') && request.method === 'PATCH') return Response.json({});
		if (request.url.endsWith('/channels/' + targetForum) && request.method === 'GET') return Response.json({
			id: targetForum, guild_id: guildId, type: 15, available_tags: [{ id: '444444444444444441', name: 'Applied' }],
		});
		if (request.url.endsWith('/channels/' + targetForum + '/threads') && request.method === 'POST')
			return Response.json({ id: targetThread }, { status: fail ? 500 : 201 });
		throw new Error('Unexpected Discord request');
	});
}
afterEach(() => vi.restoreAllMocks());

it('keeps the route disabled without configuration and rejects missing or incorrect credentials', async () => {
	expect((await rpc('tools/list', undefined, undefined, { ...bindings, TRACKER_MCP_TOKEN: '' })).status).toBe(404);
	expect((await rpc('tools/list', undefined, '')).status).toBe(401);
	expect((await rpc('tools/list', undefined, 'Bearer ' + '1'.repeat(64))).status).toBe(401);
});

it('initializes and exposes the tracker tools', async () => {
	const init = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
	expect(init.status).toBe(200);
	expect((await init.json<any>()).result.serverInfo.name).toBe('discord-job-tracker');
	expect((await (await rpc('tools/list')).json<any>()).result.tools.map((t: any) => t.name)).toEqual(['add_application', 'update_application_status', 'list_applications', 'edit_application']);
});

it.each([{...args, owner_id: '222222222222222222'}, {...args, job_url: 'javascript:alert(1)'}, {...args, company: ' ' }])
('rejects invalid or owner-selecting arguments before making Discord requests: %j', async (input) => {
	const mock = discord();
	const payload = await (await call(input)).json<any>();
	expect(Boolean(payload.error || payload.result?.isError)).toBe(true);
	expect(mock).not.toHaveBeenCalled();
	expect(await env.disc_tracker_db.prepare('SELECT count(*) AS n FROM applications').first('n')).toBe(0);
});

it('saves to the configured owner’s Forum, returns a post link and deduplicates the same request ID', async () => {
	const mock = discord();
	for (let n = 0; n < 2; n++) {
		const payload = await (await call({ ...args, job_url: 'https://example.com/jobs/1', notes: 'Portfolio included' })).json<any>();
		expect(payload.result.structuredContent).toMatchObject({ post_url: `https://discord.com/channels/${guildId}/${thread}` });
	}
	expect(mock).toHaveBeenCalledTimes(2);
	expect(await env.disc_tracker_db.prepare('SELECT * FROM applications').first()).toMatchObject({
		id: 'mcp:' + args.request_id, owner_discord_id: ownerId, discord_thread_id: thread, company: 'Example Co', status: 'Applied', notes: 'Portfolio included',
	});
	const options = [{ type: 3, name: 'application', value: 'mcp:' + args.request_id }];
	for (const name of ['edit', 'status', 'delete']) {
		const ctx = createExecutionContext();
		const data = { type: 1, name, options: name === 'status' ? [...options, { type: 3, name: 'status', value: 'Applied' }] : options };
		const result = await worker.fetch(await signedRequest(JSON.stringify({
			type: 2, id: '888888888888888888', application_id: env.DISCORD_APPLICATION_ID, guild_id: guildId, member: { user: { id: ownerId } }, token, data,
		})), env, ctx);
		const body = await result.json<any>();
		await waitOnExecutionContext(ctx);
		if (name === 'delete') expect(body.data.components[0].components[0].label).toBe('Delete');
		if (name === 'edit') expect(body.data.components[0].component.value).toBe(args.company);
		if (name === 'status') {
			expect(body.type).toBe(5);
			const reply = mock.mock.calls.find(([url]) => String(url).includes('/webhooks/'));
			expect(JSON.parse(String(reply?.[1]?.body)).content).toContain('Already Applied');
		}
	}
});

it('returns an error and keeps the pending record if Discord does not confirm creation', async () => {
	const mock = discord(true);
	for (let n = 0; n < 2; n++) {
		const payload = await (await call()).json<any>();
		expect(payload.result.isError).toBe(true);
		expect(payload.result.content[0].text).toContain('Reference:');
	}
	expect(mock).toHaveBeenCalledTimes(2);
	expect(await env.disc_tracker_db.prepare('SELECT discord_thread_id FROM applications').first()).toEqual({ discord_thread_id: null });
});


it('connects and calls the write tool through the MCP SDK client', async () => {
	discord();
	const client = new Client({ name: 'tracker-test', version: '1.0.0' });
	const transport = new StreamableHTTPClientTransport(new URL('https://example.com/mcp'), {
		requestInit: { headers: { authorization: 'Bearer ' + token } },
		fetch: async (input, init) => worker.fetch(new Request<unknown, IncomingRequestCfProperties>(input, { method: init?.method, headers: init?.headers, body: init?.body, signal: init?.signal }), bindings, createExecutionContext()),
	});
	try {
		await client.connect(transport);
		expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(['add_application', 'update_application_status', 'list_applications', 'edit_application']);
		const result = await client.callTool({ name: 'add_application', arguments: args });
		expect(result.isError).toBeFalsy();
		expect(result.structuredContent).toMatchObject({ post_url: `https://discord.com/channels/${guildId}/${thread}` });
	} finally {
		await client.close();
	}
});

it('does not recreate an application after a completed deletion receipt', async () => {
	const mock = discord();
	await env.disc_tracker_db.prepare(`INSERT INTO application_deletions
		(id, application_id, owner_discord_id, forum_channel_id, discord_thread_id, details_version,
		 status, application_updated_at, expires_at, state)
		VALUES ('111111111111111113', ?, ?, ?, ?, 0, 'Applied', '2026-12-10', 0, 'complete')`)
		.bind('mcp:' + args.request_id, ownerId, forum, thread).run();
	const payload = await (await call()).json<any>();
	expect(payload.result.isError).toBe(true);
	expect(payload.result.content[0].text).toContain('was deleted');
	expect(mock).not.toHaveBeenCalled();
});

it('does not open an event stream for a stateless connection', async () => {
	const response = await worker.fetch(new Request<unknown, IncomingRequestCfProperties>('https://example.com/mcp', {
		headers: { authorization: 'Bearer ' + token, accept: 'text/event-stream' },
	}), bindings, createExecutionContext());
	expect(response.status).toBe(405);
	expect(response.headers.get('allow')).toBe('POST');
});

const ownerLink = 'a'.repeat(64);
const friendLink = 'b'.repeat(64);
const friendForum = '444444444444444444';
const linked = { ...env, TRACKER_MCP_LINKS: JSON.stringify({ [ownerId]: ownerLink, [friendId]: friendLink }) };
const linkCall = (key: string, input: unknown = args, vars = linked) =>
	rpc('tools/call', { name: 'add_application', arguments: input }, '', vars, '/mcp/' + key);

it.each([[ownerLink, ownerId, forum], [friendLink, friendId, friendForum]])(
	'uses the owner of the private URL without an Authorization header', async (key, owner, targetForum) => {
		const mock = discord(false, targetForum);
		const tools = await rpc('tools/list', undefined, '', linked, '/mcp/' + key);
		expect((await tools.json<any>()).result.tools.map((t: any) => t.name)).toEqual(['add_application', 'update_application_status', 'list_applications', 'edit_application']);
		const response = await linkCall(key);
		expect((await response.json<any>()).result.structuredContent.post_url).toContain(thread);
		expect(mock).toHaveBeenCalledTimes(2);
		expect(await env.disc_tracker_db.prepare('SELECT owner_discord_id, forum_channel_id FROM applications').first()).toEqual({
			owner_discord_id: owner, forum_channel_id: targetForum,
		});
	});

it('rejects unknown, ambiguous, or unmapped links and ignores tool-supplied owner/channel overrides', async () => {
	const mock = discord();
	expect((await linkCall('c'.repeat(64))).status).toBe(404);
	expect((await linkCall(ownerLink, args, { ...linked, TRACKER_MCP_LINKS: JSON.stringify({ [ownerId]: ownerLink, [friendId]: ownerLink }) })).status).toBe(404);
	expect((await linkCall(ownerLink, args, { ...linked, USER_FORUM_MAP: '{}' })).status).toBe(404);
	const rejected = await (await linkCall(ownerLink, { ...args, owner_id: friendId, channel_id: friendForum })).json<any>();
	expect(Boolean(rejected.error || rejected.result?.isError)).toBe(true);
	expect(mock).not.toHaveBeenCalled();
});

it('deduplicates a retry within one link without colliding with the other owner', async () => {
	const first = discord();
	await linkCall(ownerLink);
	await linkCall(ownerLink);
	expect(first).toHaveBeenCalledTimes(2);
	vi.restoreAllMocks();
	const otherThread = '666666666666666667';
	discord(false, friendForum, otherThread);
	const second = await (await linkCall(friendLink)).json<any>();
	expect(second.result.structuredContent.post_url).toContain(otherThread);
	const { results } = await env.disc_tracker_db.prepare('SELECT owner_discord_id FROM applications ORDER BY owner_discord_id').all();
	expect(results).toEqual([{ owner_discord_id: ownerId }, { owner_discord_id: friendId }]);
});

it('connects through the SDK with only the URL', async () => {
	discord();
	const client = new Client({ name: 'test-link', version: '1.0.0' });
	const transport = new StreamableHTTPClientTransport(new URL('https://example.com/mcp/' + ownerLink), {
		fetch: (input, init) => worker.fetch(new Request<unknown, IncomingRequestCfProperties>(input, {
			method: init?.method, headers: init?.headers, body: init?.body, signal: init?.signal,
		}), linked, createExecutionContext()),
	});
	try {
		await client.connect(transport);
		expect((await client.listTools()).tools.map(t => t.name)).toEqual(['add_application', 'update_application_status', 'list_applications', 'edit_application']);
		expect((await client.callTool({ name: 'add_application', arguments: args })).isError).toBeFalsy();
	} finally {
		await client.close();
	}
});

const duplicateUrl = 'https://example.com/jobs/42?region=id';
const freshId = '27bf125f-b895-42d2-9a57-89be345fdf05';

async function seedDuplicate(owner = ownerId, url: string | null = duplicateUrl, post: string | null = thread) {
	await env.disc_tracker_db.prepare(`INSERT INTO applications
		(id, owner_discord_id, forum_channel_id, company, position, job_url, discord_thread_id, applied_at)
		VALUES ('333333333333333331', ?, ?, 'Example Co', 'Engineer', ?, ?, '2026-12-11')`)
		.bind(owner, owner === ownerId ? forum : friendForum, url, post).run();
}

it('returns the original post for a matching job URL, even with a fresh request ID or different title', async () => {
	await seedDuplicate();
	const mock = discord();
	const result = (await (await linkCall(ownerLink, {
		...args, request_id: freshId, company: 'Company renamed', job_url: duplicateUrl.replace('example.com', 'EXAMPLE.COM'),
	})).json<any>()).result;
	expect(result.structuredContent).toEqual({
		application_id: '333333333333333331', post_url: `https://discord.com/channels/${guildId}/${thread}`, outcome: 'duplicate',
	});
	expect(mock).not.toHaveBeenCalled();
});

it('flags a no-URL company and role match, then allows a distinct application after confirmation', async () => {
	await seedDuplicate();
	const mock = discord(false, forum, '666666666666666667');
	const input = { ...args, company: ' example co ', position: ' ENGINEER ' };
	const possible = (await (await linkCall(ownerLink, input)).json<any>()).result;
	expect(possible.structuredContent).toMatchObject({ outcome: 'possible_duplicate', post_url: `https://discord.com/channels/${guildId}/${thread}` });
	expect(mock).not.toHaveBeenCalled();
	const added = (await (await linkCall(ownerLink, { ...input, confirm_distinct: true })).json<any>()).result;
	expect(added.isError).toBeFalsy();
	expect(mock).toHaveBeenCalledTimes(2);
});

it('does not compare job URLs against another owner’s records', async () => {
	await seedDuplicate(friendId);
	const mock = discord(false, forum, '666666666666666667');
	const result = (await (await linkCall(ownerLink, { ...args, job_url: duplicateUrl })).json<any>()).result;
	expect(result.structuredContent.post_url).toContain('666666666666666667');
	expect(mock).toHaveBeenCalledTimes(2);
});

it('does not merge distinct job URLs sharing a title', async () => {
	await seedDuplicate();
	const mock = discord(false, forum, '666666666666666667');
	const result = (await (await call({ ...args, job_url: duplicateUrl.replace('region=id', 'region=sg') })).json<any>()).result;
	expect(result.structuredContent.post_url).toContain('666666666666666667');
	expect(mock).toHaveBeenCalledTimes(2);
});

it('does not post another copy if a matching URL has an unresolved original save', async () => {
	await seedDuplicate(ownerId, duplicateUrl, null);
	const mock = discord();
	const result = (await (await call({ ...args, job_url: duplicateUrl, confirm_distinct: true })).json<any>()).result;
	expect(result.isError).toBe(true);
	expect(result.content[0].text).toContain('333333333333333331');
	expect(mock).not.toHaveBeenCalled();
});

it('claims only one row and creates one post for concurrent requests with different UUIDs', async () => {
	const mock = discord();
	await Promise.all([call({ ...args, job_url: duplicateUrl }), call({ ...args, request_id: freshId, job_url: duplicateUrl })]);
	expect(mock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
	expect(await env.disc_tracker_db.prepare('SELECT count(*) AS n FROM applications').first('n')).toBe(1);
});

const statusId = '333333333333333331';
const secondId = '333333333333333332';
const secondThread = '666666666666666667';
const statusArgs = { status: 'Interview', request_id: freshId };
async function updateStatus(target: object, key = ownerLink) {
	return (await (await rpc('tools/call', {
		name: 'update_application_status', arguments: { ...statusArgs, ...target },
	}, '', linked, '/mcp/' + key)).json<any>()).result;
}
async function seedSecondStatus(owner = ownerId) {
	await env.disc_tracker_db.prepare(`INSERT INTO applications
		(id, owner_discord_id, forum_channel_id, company, position, discord_thread_id, applied_at, notes)
		VALUES (?, ?, ?, 'Example Co', 'Designer', ?, '2026-12-10', 'Private note')`)
		.bind(secondId, owner, owner === ownerId ? forum : friendForum, secondThread).run();
}

it('returns matches for an ambiguous company and does not touch the Forum or D1', async () => {
	await seedDuplicate();
	await seedSecondStatus();
	const mock = discord();
	const result = await updateStatus({ company: ' example co ' });
	expect(result.structuredContent).toMatchObject({ outcome: 'ambiguous', matches: [
		expect.objectContaining({ application_id: statusId, position: 'Engineer', status: 'Applied' }),
		expect.objectContaining({ application_id: secondId, position: 'Designer', status: 'Applied' }),
	] });
	expect(JSON.stringify(result)).not.toContain('Private note');
	expect(mock).not.toHaveBeenCalled();
	expect(await env.disc_tracker_db.prepare('SELECT count(*) AS n FROM status_changes').first('n')).toBe(0);
});

it('cannot look up an application from another link by company, position, or ID', async () => {
	await seedSecondStatus(friendId);
	const mock = discord();
	for (const selector of [{ company: 'Example Co', position: 'Designer' }, { application_id: secondId }]) {
		expect((await updateStatus(selector)).structuredContent).toEqual({ outcome: 'not_found' });
	}
	expect(mock).not.toHaveBeenCalled();
	expect(await env.disc_tracker_db.prepare('SELECT count(*) AS n FROM status_changes').first('n')).toBe(0);
});

it('updates the chosen role in D1 and Discord and does not post history on a replay', async () => {
	await seedDuplicate();
	await seedSecondStatus();
	const interviewTag = '444444444444444442';
	const historyId = '777777777777777777';
	const mock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
		const path = new URL(String(input)).pathname;
		const method = init?.method;
		if (path.endsWith('/channels/' + forum) && method === 'GET') return Response.json({
			id: forum, guild_id: guildId, type: 15, available_tags: [{ id: interviewTag, name: 'Interview' }],
		});
		if (path.endsWith('/channels/' + thread) && method === 'GET') return Response.json({
			id: thread, guild_id: guildId, type: 11, parent_id: forum, applied_tags: [],
			thread_metadata: { archived: false, locked: false },
		});
		if (path.endsWith('/channels/' + thread) && method === 'PATCH') return Response.json({});
		if (path.endsWith('/messages/' + thread) && method === 'PATCH') return Response.json({});
		if (path.endsWith('/channels/' + thread + '/messages') && method === 'POST') return Response.json({ id: historyId });
		throw new Error('Unexpected Discord request');
	});
	const resolved = await updateStatus({ company: 'example co', position: 'Engineer' });
	expect(resolved.structuredContent).toMatchObject({ outcome: 'matched', match: {
		application_id: statusId, position: 'Engineer', status: 'Applied',
	} });
	expect(mock).not.toHaveBeenCalled();
	const result = await updateStatus({ application_id: statusId });
	expect(result.structuredContent).toMatchObject({ outcome: 'updated', application_id: statusId, status: 'Interview', post_url: expect.stringContaining(thread) });
	expect((await updateStatus({ application_id: statusId })).structuredContent).toMatchObject({ outcome: 'already_completed' });
	expect((await updateStatus({ application_id: secondId })).isError).toBe(true);
	expect(mock).toHaveBeenCalledTimes(5);
	const tagUpdate = mock.mock.calls.find(([url, init]) => String(url).endsWith('/channels/' + thread) && init?.method === 'PATCH');
	expect(JSON.parse(String(tagUpdate?.[1]?.body))).toMatchObject({ applied_tags: [interviewTag] });
	const starter = mock.mock.calls.find(([url, init]) => String(url).endsWith('/messages/' + thread) && init?.method === 'PATCH');
	expect(String(starter?.[1]?.body)).toContain('Interview');
	const history = mock.mock.calls.filter(([, init]) => init?.method === 'POST');
	expect(history).toHaveLength(1);
	const body = JSON.parse(String(history[0][1]?.body));
	expect(body).toMatchObject({ content: 'Applied → Interview', enforce_nonce: true });
	expect(body.nonce).toMatch(/^m:[A-Za-z0-9_-]{22}$/);
	expect(await env.disc_tracker_db.prepare('SELECT status FROM applications WHERE id = ?').bind(statusId).first('status')).toBe('Interview');
	expect(await env.disc_tracker_db.prepare('SELECT status FROM applications WHERE id = ?').bind(secondId).first('status')).toBe('Applied');
	expect(await env.disc_tracker_db.prepare('SELECT state, history_message_id FROM status_changes').first()).toEqual({ state: 'complete', history_message_id: historyId });
});

it('does not post history when the selected application is already at the requested status', async () => {
	await seedDuplicate();
	const mock = discord();
	expect((await updateStatus({ application_id: statusId, status: 'Applied' })).structuredContent)
		.toMatchObject({ outcome: 'unchanged', application_id: statusId, status: 'Applied' });
	expect(mock).not.toHaveBeenCalled();
});

it('reports an error and leaves the previous status intact when Discord cannot confirm the post', async () => {
	await seedDuplicate();
	const mock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({}, { status: 404 }));
	const result = await updateStatus({ application_id: statusId });
	expect(result.isError).toBe(true);
	expect(result.structuredContent).toBeUndefined();
	expect(mock.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
	expect(await env.disc_tracker_db.prepare('SELECT status, status_change_id FROM applications').first())
		.toEqual({ status: 'Applied', status_change_id: null });
});

it('cannot retarget an exact update retry after its application is removed', async () => {
	await seedDuplicate();
	await seedSecondStatus();
	const mock = discord();
	expect((await updateStatus({ application_id: statusId, status: 'Applied' })).structuredContent)
		.toMatchObject({ outcome: 'unchanged' });
	await env.disc_tracker_db.prepare('DELETE FROM applications WHERE id = ?').bind(statusId).run();
	expect((await updateStatus({ application_id: statusId, status: 'Applied' })).structuredContent)
		.toEqual({ outcome: 'not_found' });
	expect((await updateStatus({ company: 'Example Co' })).structuredContent)
		.toMatchObject({ outcome: 'matched', match: { application_id: secondId } });
	expect(mock).not.toHaveBeenCalled();
	expect(await env.disc_tracker_db.prepare('SELECT count(*) AS n FROM status_changes').first('n')).toBe(0);
});

async function listApplications(input: object = {}, key = ownerLink) {
	const response = await rpc('tools/call', { name: 'list_applications', arguments: input }, '', linked, '/mcp/' + key);
	return response.json<any>();
}

async function seedListRow(n: number, options: { owner?: string; channel?: string; company?: string; pending?: boolean; status?: string; time?: string } = {}) {
	const id = String(1000000000000000000n + BigInt(n));
	const post = String(6000000000000000000n + BigInt(n));
	await env.disc_tracker_db.prepare(`INSERT INTO applications
		(id, owner_discord_id, forum_channel_id, company, position, status, discord_thread_id, applied_at, created_at, notes, job_url)
		VALUES (?, ?, ?, ?, 'Engineer', ?, ?, '2026-12-11', ?, 'Private notes', 'https://example.com/private')`)
		.bind(id, options.owner ?? ownerId, options.channel ?? forum, options.company ?? 'Example Co', options.status ?? 'Applied',
			options.pending ? null : post, options.time ?? '2026-12-11T08:00:00.000Z').run();
	return { id, post };
}

it('lists only completed records for the owner and Forum of each private link', async () => {
	const mine = await seedListRow(1);
	const theirs = await seedListRow(2, { owner: friendId, channel: friendForum });
	await seedListRow(3, { channel: friendForum });
	await seedListRow(4, { pending: true });
	const mock = discord();
	const result = (await listApplications()).result;
	expect(result.structuredContent).toEqual({ applications: [{
		application_id: mine.id, company: 'Example Co', position: 'Engineer', status: 'Applied', applied_at: '2026-12-11',
		post_url: `https://discord.com/channels/${guildId}/${mine.post}`,
	}] });
	expect(JSON.parse(result.content[1].text)).toEqual(result.structuredContent);
	expect((await listApplications({}, friendLink)).result.structuredContent.applications.map((a: any) => a.application_id)).toEqual([theirs.id]);
	expect(mock).not.toHaveBeenCalled();
});

it('combines literal company and exact status filters, and rejects invalid or owner-selecting inputs', async () => {
	const chosen = await seedListRow(1, { company: 'Emirates 100%', status: 'Interview' });
	await seedListRow(2, { company: 'Emirates 100X', status: 'Interview' });
	await seedListRow(3, { company: 'Emirates 100%' });
	expect((await listApplications({ company: ' EMIRATES 100% ', status: 'Interview' })).result.structuredContent.applications)
		.toMatchObject([{ application_id: chosen.id }]);
	expect((await listApplications({ status: 'Offer' })).result.structuredContent).toEqual({ applications: [] });
	for (const input of [{ limit: 26 }, { status: 'Unknown' }, { owner_id: friendId }]) {
		const response = await listApplications(input);
		expect(Boolean(response.error || response.result?.isError)).toBe(true);
	}
});

it('returns the latest ten by default, then pages without repeats, including at tied timestamps', async () => {
	const seeded = [];
	for (let i = 1; i <= 11; i++) seeded.push(await seedListRow(i));
	const newest = await seedListRow(0, { time: '2026-12-11T08:30:00.000Z' });
	const first = (await listApplications()).result.structuredContent;
	expect(first.applications.map((a: any) => a.application_id)).toEqual([newest.id, ...seeded.slice(2).reverse().map(a => a.id)]);
	const last = (await listApplications({ cursor: first.next_cursor })).result.structuredContent;
	expect(last.applications.map((a: any) => a.application_id)).toEqual([seeded[1].id, seeded[0].id]);
	expect(last.next_cursor).toBeUndefined();
});

async function editApplication(patch: object, key = ownerLink, requestId = freshId) {
	const response = await rpc('tools/call', { name: 'edit_application', arguments: {
		application_id: statusId, request_id: requestId, ...patch,
	} }, '', linked, '/mcp/' + key);
	return response.json<any>();
}

function mockDiscordEdit() {
	return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
		const path = new URL(String(input)).pathname;
		if (init?.method === 'GET' && path.endsWith('/channels/' + forum))
			return Response.json({ id: forum, guild_id: guildId, type: 15 });
		if (init?.method === 'GET' && path.endsWith('/channels/' + thread))
			return Response.json({ id: thread, guild_id: guildId, type: 11, parent_id: forum, name: 'Example Co — Engineer',
				thread_metadata: { archived: false, locked: false } });
		if (init?.method === 'PATCH' && path.endsWith('/' + thread)) return Response.json({});
		throw new Error('Unexpected Discord request');
	});
}

it('appends to existing notes and edits only supplied details; the same request cannot append twice', async () => {
	await seedDuplicate();
	await env.disc_tracker_db.prepare("UPDATE applications SET notes = 'Original note', status = 'Interview'").run();
	const mock = mockDiscordEdit();
	const input = { position: 'Senior Engineer', notes: { action: 'append', text: 'Visa sponsorship needed' } };
	expect((await editApplication(input)).result.structuredContent).toMatchObject({ outcome: 'updated', application_id: statusId });
	expect((await editApplication(input)).result.structuredContent).toMatchObject({ outcome: 'already_completed' });
	expect((await editApplication({ position: 'Other role' })).result.isError).toBe(true);
	expect(mock).toHaveBeenCalledTimes(4);
	const patch = mock.mock.calls.find(([url, init]) => String(url).includes('/messages/') && init?.method === 'PATCH');
	expect(JSON.parse(String(patch?.[1]?.body)).embeds[0]).toMatchObject({
		title: 'Example Co — Senior Engineer', description: 'Original note\nVisa sponsorship needed',
		fields: expect.arrayContaining([{ name: 'Status', value: 'Interview', inline: true }]),
	});
	expect(await env.disc_tracker_db.prepare('SELECT company, position, notes, job_url, status, details_version FROM applications').first()).toEqual({
		company: 'Example Co', position: 'Senior Engineer', notes: 'Original note\nVisa sponsorship needed',
		job_url: duplicateUrl, status: 'Interview', details_version: 1,
	});
});

it('can replace notes explicitly or clear the job URL, while rejecting invalid or empty edits before Discord writes', async () => {
	await seedDuplicate();
	await env.disc_tracker_db.prepare("UPDATE applications SET notes = 'Original note'").run();
	const mock = mockDiscordEdit();
	for (const input of [{}, { notes: { action: 'append', text: 'x'.repeat(2000) } }, { job_url: 'file:///tmp/job' }, { status: 'Offer' }]) {
		const response = await editApplication(input, ownerLink, '250bb0b2-d5a5-40c4-8a6a-b1cd06063030');
		expect(Boolean(response.error || response.result?.isError)).toBe(true);
	}
	expect(mock).not.toHaveBeenCalled();
	expect((await editApplication({ notes: { action: 'replace', text: 'New note' }, job_url: null })).result.structuredContent)
		.toMatchObject({ outcome: 'updated' });
	expect(await env.disc_tracker_db.prepare('SELECT notes, job_url FROM applications').first()).toEqual({ notes: 'New note', job_url: null });
});

it('cannot edit an application belonging to another tracker, even with its exact ID', async () => {
	await seedDuplicate(friendId);
	const mock = mockDiscordEdit();
	expect((await editApplication({ company: 'New company' })).result.isError).toBe(true);
	expect(mock).not.toHaveBeenCalled();
	expect(await env.disc_tracker_db.prepare('SELECT company FROM applications').first('company')).toBe('Example Co');
	expect(await env.disc_tracker_db.prepare('SELECT count(*) AS n FROM application_edits').first('n')).toBe(0);
});

it('does not report success or retry Discord writes after a partial edit', async () => {
	await seedDuplicate();
	await env.disc_tracker_db.prepare("UPDATE applications SET notes = 'Original note'").run();
	const mock = mockDiscordEdit();
	const original = mock.getMockImplementation()!;
	mock.mockImplementation((input, init) => String(input).includes('/messages/') && init?.method === 'PATCH'
		? Promise.resolve(new Response(null, { status: 500 })) : original(input, init));
	const input = { notes: { action: 'append', text: 'New note' } };
	const failure = (await editApplication(input)).result;
	expect(failure.isError).toBe(true);
	expect(failure.content[0].text).toContain('Discord may be partly updated');
	expect((await editApplication(input)).result.isError).toBe(true);
	expect(mock).toHaveBeenCalledTimes(4);
	expect(await env.disc_tracker_db.prepare('SELECT notes FROM applications').first('notes')).toBe('Original note');
	expect(await env.disc_tracker_db.prepare('SELECT state FROM application_edits').first('state')).toBe('needs_check');
});
