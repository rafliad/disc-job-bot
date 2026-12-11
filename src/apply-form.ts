export interface ApplicationInput {
	id: string;
	company: string;
	position: string;
	jobUrl: string | null;
	notes: string | null;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}
export function isDiscordId(value: unknown): value is string {
	return typeof value === 'string' && /^[1-9]\d{16,19}$/.test(value);
}

const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export function isApplicationId(value: unknown): value is string {
	if (isDiscordId(value)) return true;
	if (typeof value !== 'string' || !value.startsWith('mcp:')) return false;
	const parts = value.slice(4).split(':');
	return parts.length === 1 ? uuidV4.test(parts[0])
		: parts.length === 2 && isDiscordId(parts[0]) && uuidV4.test(parts[1]);
}

export function applyModal(id: string, ownerId: string) {
	const input = (customId: string, label: string, required: boolean, maxLength: number, style = 1) => ({
		type: 18, label,
		component: { type: 4, custom_id: customId, style, required, max_length: maxLength },
	});
	return {
		type: 9,
		data: {
			custom_id: `apply:${id}:${ownerId}`, title: 'Track a job application',
			components: [
				input('company', 'Company', true, 100),
				input('position', 'Position', true, 100),
				input('job_url', 'Job URL (optional)', false, 1000),
				input('notes', 'Notes (optional)', false, 2000, 2),
			],
		},
	};
}

export function parseApplication(data: unknown, ownerId: string): { value: ApplicationInput } | { error: string } {
	if (!isRecord(data) || typeof data.custom_id !== 'string') return { error: 'Invalid application form. Run /apply again.' };
	const match = /^apply:([1-9]\d{16,19}):([1-9]\d{16,19})$/.exec(data.custom_id);
	if (!match || match[2] !== ownerId) return { error: 'This application form does not belong to you. Run /apply again.' };
	if (!Array.isArray(data.components) || data.components.length > 4) return { error: 'Invalid application form. Run /apply again.' };
	const values: Record<string, string> = {};
	for (const label of data.components) {
		if (!isRecord(label) || label.type !== 18 || !isRecord(label.component)) return { error: 'Invalid application form. Run /apply again.' };
		const field = label.component;
		if (field.type !== 4 || typeof field.custom_id !== 'string' || typeof field.value !== 'string' ||
			!['company', 'position', 'job_url', 'notes'].includes(field.custom_id) || Object.hasOwn(values, field.custom_id)) {
			return { error: 'Invalid application form. Run /apply again.' };
		}
		values[field.custom_id] = field.value.trim();
	}
	return validateApplication(match[1], values, ' Run /apply again.');
}

export function validateApplication(id: string, values: Partial<Record<'company' | 'position' | 'notes' | 'job_url', string>>, retry = ''): { value: ApplicationInput } | { error: string } {
	const company = values.company?.trim() ?? '';
	const position = values.position?.trim() ?? '';
	if (!company || !position || company.length > 100 || position.length > 100 || /[\u0000-\u001f\u007f]/.test(company + position)) {
		return { error: 'Company and position are required, each on one line and up to 100 characters.' + retry };
	}
	const notes = values.notes?.trim() || null;
	if (notes && notes.length > 2000) return { error: 'Notes must be at most 2000 characters.' + retry };
	let jobUrl: string | null = null;
	const rawUrl = values.job_url?.trim();
	if (rawUrl) {
		try {
			const url = new URL(rawUrl);
			if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password ||
				/\s/.test(rawUrl) || url.href.length > 1000) throw new Error('Invalid URL');
			jobUrl = url.href;
		} catch {
			return { error: 'Job URL must be a valid http:// or https:// address, without login credentials, up to 1000 characters.' + retry };
		}
	}
	return { value: { id, company, position, jobUrl, notes } };
}
