import {
	IDataObject,
	IExecuteFunctions,
	IExecuteSingleFunctions,
	IHttpRequestOptions,
	IN8nHttpFullResponse,
	INode,
	INodeExecutionData,
	NodeOperationError,
} from 'n8n-workflow';
import {
	ApiContext,
	apiRequest,
	getApiErrorMessage,
	MAX_WAIT_MS,
	pollStatus,
	throwIfStopped,
	waitUnlessStopped,
} from './api';
import { getOptionalAttributes, sanitizeUrl } from './preSend';
import { TransformedAttributes } from './types';

const MAX_PARALLEL_GENERATIONS = 5;
const GENERATION_POLL_MS = 5000;

type UseCase = 'oneScraper' | 'manyScrapers';

type GenerateInput = {
	url: string;
	site: string;
	prompt: string;
	attributes: TransformedAttributes;
};

/** What a scraper was generated from. A row that differs needs another scraper. */
type ScraperSource = {
	site: string;
	prompt: string;
	columns: string;
};

type SavedScraper = ScraperSource & { id: string };

type ParameterGetter = (name: string, fallback: unknown) => unknown;

/** Scrapers being generated right now in One Scraper mode, by the node's static data object. */
const generationsInProgress = new WeakMap<
	IDataObject,
	{ source: ScraperSource; scraper: Promise<IDataObject> }
>();

/**
 * One Scraper generations that were started but not finished yet, by workflow and node.
 * n8n does not keep static data after Stop or in manual runs. Without this list the next run
 * (or a second run at the same time) would generate another scraper.
 */
const unfinishedGenerations = new Map<string, SavedScraper>();

/** Generate Many: queue per node, so that no more than 5 generations run at the same time. */
const queues = new WeakMap<IDataObject, ParallelLimit>();

class ParallelLimit {
	private active = 0;

	private readonly waiting: Array<() => void> = [];

	constructor(private readonly max: number) {}

	async run<T>(task: () => Promise<T>): Promise<T> {
		if (this.active >= this.max) {
			await new Promise<void>((resolve) => this.waiting.push(resolve));
		} else {
			this.active++;
		}
		try {
			return await task();
		} finally {
			// Hand the slot over to the next task, or free it
			const next = this.waiting.shift();
			if (next) next();
			else this.active--;
		}
	}
}

function getSite(url: string): string {
	const host = url.replace(/^https?:\/\//i, '').split(/[/?#]/)[0];
	return host
		.replace(/^.*@/, '')
		.replace(/:\d+$/, '')
		.replace(/^www\./i, '')
		.toLowerCase();
}

function getSource(input: GenerateInput): ScraperSource {
	return {
		site: input.site,
		prompt: input.prompt,
		columns: JSON.stringify(input.attributes),
	};
}

function readInput(node: INode, itemIndex: number, getParameter: ParameterGetter): GenerateInput {
	const url = sanitizeUrl(node, getParameter('url', ''), itemIndex);
	const prompt = String(getParameter('agentPrompt', '') ?? '').trim();
	if (!prompt) {
		throw new NodeOperationError(node, 'Prompt is required.', { itemIndex });
	}
	return {
		url,
		site: getSite(url),
		prompt,
		attributes: getOptionalAttributes(node, itemIndex, getParameter),
	};
}

function toRow(scraper: IDataObject, url: unknown): IDataObject {
	return {
		template_id: scraper.template_id,
		status: scraper.status,
		name: scraper.name,
		url: url as string,
		sample_data: scraper.sample_data ?? [],
		parameters_schema: scraper.parameters_schema ?? [],
	};
}

/** Error with the scraper ID attached, so that Generate Many can show it in the row. */
class GenerationError extends NodeOperationError {
	constructor(
		node: INode,
		message: string,
		readonly templateId?: string,
		readonly status: 'failed' | 'generating' = 'failed',
	) {
		super(node, message, templateId ? { description: `Scraping API ID: ${templateId}` } : {});
	}
}

async function startGeneration(context: ApiContext, input: GenerateInput): Promise<string> {
	throwIfStopped(context);

	const body: IDataObject = { url: input.url, prompt: input.prompt, source: 'n8n' };
	if (input.attributes.length > 0) body.attributes = input.attributes;

	const response = await apiRequest(context, 'POST', '/agent/generate', body);
	if (response.statusCode >= 400) {
		const notEnoughCredits =
			response.statusCode === 402 && /credits/i.test(String(response.body.detail));
		throw new GenerationError(
			context.getNode(),
			notEnoughCredits
				? 'Not enough credits. You need at least 50 credits to generate a scraper.'
				: getApiErrorMessage(response),
		);
	}

	const id = response.body.template_id;
	if (typeof id !== 'string' || !id) {
		throw new GenerationError(context.getNode(), 'Parsera API did not return a template_id');
	}
	return id;
}

/** Parsera lists a scraper only when it has a working script. Undefined if the list is unavailable. */
async function isInScrapersList(context: ApiContext, id: unknown): Promise<boolean | undefined> {
	try {
		const { body } = await apiRequest(context, 'GET', '/scrapers');
		return Array.isArray(body) ? body.some((entry) => entry.id === id) : undefined;
	} catch {
		throwIfStopped(context);
		return undefined;
	}
}

/**
 * Parsera also reports `ready` for a generation that broke off but left a draft. Such a scraper
 * has no script and every run fails, so it is reported as failed here.
 */
async function checkReady(context: ApiContext, scraper: IDataObject): Promise<IDataObject> {
	if (scraper.status !== 'ready') return scraper;
	if ((await isInScrapersList(context, scraper.template_id)) !== false) return scraper;

	// The script is saved a moment after the status changes, so look once more
	await waitUnlessStopped(context, GENERATION_POLL_MS);
	if ((await isInScrapersList(context, scraper.template_id)) !== false) {
		const details = await apiRequest(context, 'GET', `/agent/${scraper.template_id}`);
		return details.statusCode === 200 ? details.body : scraper;
	}
	return { ...scraper, status: 'failed', error: 'Parsera did not create a working script' };
}

async function waitForScraper(
	context: ApiContext,
	id: string,
	immediate = false,
): Promise<IDataObject> {
	const scraper = await pollStatus(context, {
		path: `/agent/${id}`,
		finalStatuses: ['ready', 'failed'],
		intervalMs: GENERATION_POLL_MS,
		immediate,
	});
	if (!scraper) {
		throw new GenerationError(
			context.getNode(),
			`The scraper is still generating after ${MAX_WAIT_MS / 60_000} minutes. Check it later with Get Scraping API Generation Status.`,
			id,
			'generating',
		);
	}
	return await checkReady(context, scraper);
}

function generationFailed(node: INode, site: string, scraper: IDataObject): GenerationError {
	return new GenerationError(
		node,
		`Could not generate a scraper for ${site}: ${scraper.error || 'unknown error'}. Check the URL and the prompt, then try again.`,
		scraper.template_id as string,
	);
}

/** One Scraper: explains why this row cannot use the scraper, or returns undefined if it can. */
function getMismatch(
	source: ScraperSource,
	expected: ScraperSource,
	isSaved: boolean,
): string | undefined {
	if (source.site !== expected.site) {
		return isSaved
			? `This URL is from another site (${source.site}). The saved scraper was generated for ${expected.site}. Turn on Regenerate to replace it, or use "Generate Many Scrapers" for several sites.`
			: `This URL is from another site (${source.site}). One scraper works for one site, here ${expected.site}. Use "Generate Many Scrapers" for several sites.`;
	}
	if (source.prompt !== expected.prompt || source.columns !== expected.columns) {
		return isSaved
			? 'The prompt or columns changed after the scraper was generated. Turn on Regenerate to generate a new scraper.'
			: 'This row has another prompt or columns than the first row. One scraper uses the same prompt and columns for all rows.';
	}
	return undefined;
}

function getNodeKey(context: ApiContext): string {
	return `${context.getWorkflow().id}:${context.getNode().id}`;
}

function getSavedScraper(context: ApiContext): SavedScraper | undefined {
	const saved = context.getWorkflowStaticData('node').scraper as SavedScraper | undefined;
	return saved ?? unfinishedGenerations.get(getNodeKey(context));
}

function saveScraper(context: ApiContext, scraper: SavedScraper): void {
	context.getWorkflowStaticData('node').scraper = { ...scraper };
}

function forgetScraper(context: ApiContext): void {
	delete context.getWorkflowStaticData('node').scraper;
	unfinishedGenerations.delete(getNodeKey(context));
}

async function createAndSave(context: ApiContext, input: GenerateInput): Promise<IDataObject> {
	const id = await startGeneration(context, input);
	// Save before waiting: after Stop or a timeout the next run continues with this scraper
	const created = { id, ...getSource(input) };
	saveScraper(context, created);
	unfinishedGenerations.set(getNodeKey(context), created);

	const scraper = await waitForScraper(context, id);
	if (scraper.status === 'failed') {
		forgetScraper(context);
		throw generationFailed(context.getNode(), input.site, scraper);
	}
	unfinishedGenerations.delete(getNodeKey(context));
	return scraper;
}

async function reuseSaved(
	context: ApiContext,
	input: GenerateInput,
	saved: SavedScraper,
): Promise<IDataObject> {
	const current = await apiRequest(context, 'GET', `/agent/${saved.id}`);
	if (current.statusCode === 404) {
		throw new GenerationError(
			context.getNode(),
			'The saved scraper no longer exists on Parsera. Turn on Regenerate to generate a new scraper.',
			saved.id,
		);
	}

	const scraper = await waitForScraper(context, saved.id, true);
	if (scraper.status === 'failed') {
		// It failed after the previous run stopped waiting, so there is no working scraper yet
		forgetScraper(context);
		return await createAndSave(context, input);
	}
	saveScraper(context, saved);
	unfinishedGenerations.delete(getNodeKey(context));
	return scraper;
}

/** One Scraper: returns the node's single scraper, generating it only when there is none yet. */
async function getOneScraper(
	context: ApiContext,
	input: GenerateInput,
	regenerate: boolean,
): Promise<IDataObject> {
	const store = context.getWorkflowStaticData('node');
	const source = getSource(input);

	// Rows can arrive in parallel (AI Agent, old n8n versions): join the generation already running
	const running = generationsInProgress.get(store);
	const saved = regenerate ? undefined : getSavedScraper(context);
	const expected = running?.source ?? saved;
	const mismatch = expected && getMismatch(source, expected, !running);
	if (mismatch) throw new GenerationError(context.getNode(), mismatch);
	if (running) return await running.scraper;

	const scraper = saved
		? reuseSaved(context, input, saved)
		: createAndSave(context, input);
	generationsInProgress.set(store, { source, scraper });
	try {
		return await scraper;
	} finally {
		generationsInProgress.delete(store);
	}
}

/** Generate Many: a new scraper for this URL, at most 5 at the same time. */
async function getNewScraper(context: ApiContext, input: GenerateInput): Promise<IDataObject> {
	const store = context.getWorkflowStaticData('node');
	let queue = queues.get(store);
	if (!queue) {
		queue = new ParallelLimit(MAX_PARALLEL_GENERATIONS);
		queues.set(store, queue);
	}

	return await queue.run(async () => {
		const id = await startGeneration(context, input);
		const scraper = await waitForScraper(context, id);
		if (scraper.status === 'failed') {
			throw generationFailed(context.getNode(), input.site, scraper);
		}
		return scraper;
	});
}

function toErrorItem(
	context: IExecuteFunctions,
	error: Error,
	itemIndex: number,
	url: string,
): INodeExecutionData {
	const { templateId, status } =
		error instanceof GenerationError ? error : { templateId: undefined, status: 'failed' };
	const item: INodeExecutionData = {
		json: {
			...(templateId ? { template_id: templateId } : {}),
			status,
			url,
			error: error.message,
		},
		pairedItem: { item: itemIndex },
	};
	// n8n replaces the whole row with the error text when `error` is set, so set it only
	// when the user routes failed rows to the separate error output
	if (context.getNode().onError === 'continueErrorOutput') {
		item.error = error as NodeOperationError;
	}
	return item;
}

function withItemIndex(error: Error, itemIndex: number): Error {
	if (error instanceof NodeOperationError) error.context.itemIndex = itemIndex;
	return error;
}

type Row = { itemIndex: number; url: string; input?: GenerateInput; error?: Error };

function readRows(context: IExecuteFunctions): Row[] {
	let items = context.getInputData();
	// As an AI Agent tool the node gets its input through another connection
	if (items.length === 0) items = context.getInputData(0, 'ai_tool');

	return items.map((_, itemIndex) => {
		try {
			const input = readInput(context.getNode(), itemIndex, (name, fallback) =>
				context.getNodeParameter(name, itemIndex, fallback),
			);
			return { itemIndex, url: input.url, input };
		} catch (error) {
			return {
				itemIndex,
				url: String(context.getNodeParameter('url', itemIndex, '') ?? ''),
				error: error as Error,
			};
		}
	});
}

async function generateOne(context: IExecuteFunctions, rows: Row[]): Promise<INodeExecutionData[]> {
	const regenerate = context.getNodeParameter('regenerate', 0, false) as boolean;
	const saved = regenerate ? undefined : getSavedScraper(context);
	const firstInput = rows.find((row) => row.input)?.input;
	const expected = saved ?? (firstInput && getSource(firstInput));

	// Check every row before spending credits on a generation
	for (const row of rows) {
		if (row.input && expected) {
			const mismatch = getMismatch(getSource(row.input), expected, saved !== undefined);
			if (mismatch) row.error = new GenerationError(context.getNode(), mismatch);
		}
		if (row.error && !context.continueOnFail()) throw withItemIndex(row.error, row.itemIndex);
	}

	const first = rows.find((row) => !row.error);
	let scraper: IDataObject = {};
	if (first?.input) {
		try {
			scraper = await getOneScraper(context, first.input, regenerate);
		} catch (error) {
			throwIfStopped(context);
			if (!context.continueOnFail()) throw withItemIndex(error as Error, first.itemIndex);
			for (const row of rows) row.error ??= error as Error;
		}
	}

	return rows.map((row) =>
		row.error
			? toErrorItem(context, row.error, row.itemIndex, row.url)
			: { json: toRow(scraper, row.url), pairedItem: { item: row.itemIndex } },
	);
}

function plural(count: number): string {
	return `${count} ${count === 1 ? 'scraper' : 'scrapers'}`;
}

async function generateMany(
	context: IExecuteFunctions,
	rows: Row[],
): Promise<INodeExecutionData[]> {
	const items = await Promise.all(
		rows.map(async (row): Promise<INodeExecutionData> => {
			try {
				if (!row.input) throw row.error;
				const scraper = await getNewScraper(context, row.input);
				return { json: toRow(scraper, row.url), pairedItem: { item: row.itemIndex } };
			} catch (error) {
				row.error = error as Error;
				return toErrorItem(context, row.error, row.itemIndex, row.url);
			}
		}),
	);
	throwIfStopped(context);

	const ready = items.filter((item) => item.json.status === 'ready').length;
	const generating = items.filter((item) => item.json.status === 'generating').length;
	const failed = items.length - ready - generating;

	// Nothing to pass on: show a normal node error instead of a list of failed rows
	const firstFailed = rows.find((row) => row.error);
	if (failed === items.length && firstFailed?.error && !context.continueOnFail()) {
		throw withItemIndex(firstFailed.error, firstFailed.itemIndex);
	}

	const summary = [`${plural(ready)} ready`];
	if (failed > 0) summary.push(`${failed} failed`);
	if (generating > 0) summary.push(`${generating} still generating`);
	context.addExecutionHints({
		message: summary.join(', '),
		type: failed + generating > 0 ? 'warning' : 'info',
		location: 'outputPane',
	});

	return items;
}

/**
 * Generate a Scraping API, run once for all rows (`customOperations`, n8n 1.90 and newer).
 * Normal operations send one request per row in parallel, which would create a scraper per row.
 */
export async function generateScrapers(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
	const rows = readRows(this);
	if (rows.length === 0) return [[]];

	const useCase = this.getNodeParameter('useCase', 0, 'oneScraper') as UseCase;
	return [await (useCase === 'manyScrapers' ? generateMany : generateOne)(this, rows)];
}

/**
 * Fallback for places where n8n ignores `customOperations` (some AI Agent paths, old versions).
 * Generates the scraper here, then lets n8n request its details as the row's result.
 */
export async function prepareGenerateRequest(
	this: IExecuteSingleFunctions,
	requestOptions: IHttpRequestOptions,
): Promise<IHttpRequestOptions> {
	const input = readInput(this.getNode(), this.getItemIndex(), (name, fallback) =>
		this.getNodeParameter(name, fallback),
	);

	const useCase = this.getNodeParameter('useCase', 'oneScraper') as UseCase;
	const scraper =
		useCase === 'manyScrapers'
			? await getNewScraper(this, input)
			: await getOneScraper(this, input, this.getNodeParameter('regenerate', false) as boolean);

	requestOptions.url = `/agent/${scraper.template_id}`;
	return requestOptions;
}

export async function formatGeneratedScraper(
	this: IExecuteSingleFunctions,
	_items: INodeExecutionData[],
	response: IN8nHttpFullResponse,
): Promise<INodeExecutionData[]> {
	const url = sanitizeUrl(this.getNode(), this.getNodeParameter('url', ''), this.getItemIndex());
	return [{ json: toRow(response.body as IDataObject, url) }];
}

export async function formatGenerationStatus(
	this: IExecuteSingleFunctions,
	_items: INodeExecutionData[],
	response: IN8nHttpFullResponse,
): Promise<INodeExecutionData[]> {
	const scraper = await checkReady(this, response.body as IDataObject);
	return [
		{
			json: {
				...toRow(scraper, scraper.url),
				...(scraper.error ? { error: scraper.error } : {}),
			},
		},
	];
}
