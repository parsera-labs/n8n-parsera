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
	ignoreStop,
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

type SavedScraper = ScraperSource & {
	id: string;
	/** Run that started the generation. */
	executionId?: string;
	/** Second try after a failed generation, not repeated on its own again. */
	isRetry?: boolean;
};

/** Kept in the workflow's static data by node ID, so it survives renaming the node. */
type NodeStore = {
	/** Working scraper. Replaced only when a new one is ready. */
	ready?: SavedScraper;
	/** Generation that was started but not finished yet. */
	unfinished?: SavedScraper;
	/** Last failed generation. Not repeated without Regenerate. */
	failed?: SavedScraper & { error: string };
};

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

/** One Scraper generations that were requested but have no ID yet, by workflow and node. */
const startingGenerations = new Map<string, Promise<unknown>>();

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

async function startGeneration(
	context: ApiContext,
	input: GenerateInput,
	failedId?: string,
): Promise<string> {
	throwIfStopped(context);

	const body: IDataObject = { url: input.url, prompt: input.prompt, source: 'n8n' };
	if (input.attributes.length > 0) body.attributes = input.attributes;

	// Build again under the failed ID, so that a retry does not count towards the scrapers limit
	if (failedId) body.template_id = failedId;

	// Parsera may have accepted the request already, so wait for the ID even after Stop
	let response = await apiRequest(ignoreStop(context), 'POST', '/agent/generate', body);
	if (response.statusCode === 404 && failedId) {
		// The failed scraper was deleted on Parsera
		delete body.template_id;
		response = await apiRequest(ignoreStop(context), 'POST', '/agent/generate', body);
	}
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
	try {
		const scraper = await pollStatus(context, {
			path: `/agent/${id}`,
			finalStatuses: ['ready', 'failed'],
			intervalMs: GENERATION_POLL_MS,
			immediate,
		});
		if (scraper) return await checkReady(context, scraper);
	} catch (error) {
		throwIfStopped(context);
		// Parsera goes on generating, so the row must keep the ID
		throw new GenerationError(
			context.getNode(),
			`Could not check the scraper on Parsera: ${(error as Error).message}. Check it later with Get Scraping API Generation Status.`,
			id,
			'generating',
		);
	}
	throw new GenerationError(
		context.getNode(),
		`The scraper is still generating after ${MAX_WAIT_MS / 60_000} minutes. Check it later with Get Scraping API Generation Status.`,
		id,
		'generating',
	);
}

function generationFailed(
	node: INode,
	site: string,
	id: string,
	error: unknown,
	howToRetry = 'turn on Regenerate to try again',
): GenerationError {
	return new GenerationError(
		node,
		`Could not generate a scraper for ${site}: ${error || 'unknown error'}. Check the URL and the prompt, then ${howToRetry}.`,
		id,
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

function getStore(context: ApiContext): NodeStore {
	const store = context.getWorkflowStaticData('global')[`parsera:${context.getNode().id}`];
	return (store ?? {}) as NodeStore;
}

function setStore(context: ApiContext, store: NodeStore): void {
	context.getWorkflowStaticData('global')[`parsera:${context.getNode().id}`] = { ...store };
}

function isFromThisRun(context: ApiContext, saved?: SavedScraper): boolean {
	return saved?.executionId !== undefined && saved.executionId === context.getExecutionId();
}

function getSavedScraper(context: ApiContext, regenerate: boolean): SavedScraper | undefined {
	const { unfinished, ready } = getStore(context);
	const saved = unfinishedGenerations.get(getNodeKey(context)) ?? unfinished ?? ready;
	// Regenerate makes one new scraper per run, so the next steps of a loop use that one
	return regenerate && !isFromThisRun(context, saved) ? undefined : saved;
}

function saveReady(context: ApiContext, scraper: SavedScraper): void {
	setStore(context, { ready: { ...scraper } });
	unfinishedGenerations.delete(getNodeKey(context));
}

/** Keeps the previous working scraper, if there is one. */
function saveFailed(context: ApiContext, scraper: SavedScraper, error: unknown): void {
	const { ready } = getStore(context);
	setStore(context, { ready, failed: { ...scraper, error: String(error || '') } });
	unfinishedGenerations.delete(getNodeKey(context));
}

async function createAndSave(
	context: ApiContext,
	input: GenerateInput,
	isRetry = false,
): Promise<IDataObject> {
	const key = getNodeKey(context);
	const { failed } = getStore(context);
	const start = startGeneration(
		context,
		input,
		failed?.site === input.site ? failed.id : undefined,
	);
	startingGenerations.set(key, start.catch(() => undefined));

	let created: SavedScraper;
	try {
		created = {
			id: await start,
			...getSource(input),
			executionId: context.getExecutionId(),
			isRetry,
		};
		// Save before waiting: after Stop or a timeout the next run continues with this scraper
		unfinishedGenerations.set(key, created);
	} finally {
		startingGenerations.delete(key);
	}
	setStore(context, { ...getStore(context), unfinished: created });

	const scraper = await waitForScraper(context, created.id);
	if (scraper.status === 'failed') {
		saveFailed(context, created, scraper.error);
		throw generationFailed(context.getNode(), input.site, created.id, scraper.error);
	}
	saveReady(context, created);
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
		const { ready } = getStore(context);
		if (ready?.id === saved.id) {
			throw new GenerationError(
				context.getNode(),
				`The saved scraper no longer works: ${scraper.error || 'unknown error'}. Fix it on parsera.org, or turn on Regenerate to generate a new scraper.`,
				saved.id,
			);
		}

		saveFailed(context, saved, scraper.error);
		// It failed after the previous run stopped waiting, so nobody saw the error: try once more
		const failedEarlier = current.statusCode === 200 && current.body.status !== 'generating';
		if (failedEarlier && !ready && !saved.isRetry) {
			return await createAndSave(context, input, true);
		}
		throw generationFailed(context.getNode(), saved.site, saved.id, scraper.error);
	}
	saveReady(context, saved);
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

	// Another run is requesting a scraper right now: wait for its ID instead of paying for a second one
	const key = getNodeKey(context);
	while (startingGenerations.has(key) && !generationsInProgress.has(store)) {
		await startingGenerations.get(key);
	}

	// Rows can arrive in parallel (AI Agent, old n8n versions): join the generation already running
	const running = generationsInProgress.get(store);
	const saved = getSavedScraper(context, regenerate);
	const expected = running?.source ?? saved;
	const mismatch = expected && getMismatch(source, expected, !running && !regenerate);
	if (mismatch) throw new GenerationError(context.getNode(), mismatch);
	if (running) return await running.scraper;

	const { failed } = getStore(context);
	if (!saved && failed) {
		const isRepeat = regenerate
			? isFromThisRun(context, failed)
			: !getMismatch(source, failed, false);
		if (isRepeat) throw generationFailed(context.getNode(), failed.site, failed.id, failed.error);
	}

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
			throw generationFailed(context.getNode(), input.site, id, scraper.error, 'try again');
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

/** URL for a failed row. Empty when the URL expression itself is what failed. */
function readRawUrl(context: IExecuteFunctions, itemIndex: number): string {
	try {
		return String(context.getNodeParameter('url', itemIndex, '') ?? '');
	} catch {
		return '';
	}
}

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
				url: readRawUrl(context, itemIndex),
				error: error as Error,
			};
		}
	});
}

async function generateOne(context: IExecuteFunctions, rows: Row[]): Promise<INodeExecutionData[]> {
	const regenerate = context.getNodeParameter('regenerate', 0, false) as boolean;
	const saved = getSavedScraper(context, regenerate);
	const firstInput = rows.find((row) => row.input)?.input;
	const expected = saved ?? (firstInput && getSource(firstInput));

	// Check every row before spending credits on a generation
	for (const row of rows) {
		if (row.input && expected) {
			const mismatch = getMismatch(getSource(row.input), expected, !!saved && !regenerate);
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
