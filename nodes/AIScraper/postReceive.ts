import {
	IDataObject,
	IExecuteSingleFunctions,
	IN8nHttpFullResponse,
	INodeExecutionData,
	NodeOperationError,
} from 'n8n-workflow';
import {
	apiRequest,
	getApiErrorMessage,
	ignoreStop,
	isStopped,
	MAX_WAIT_MS,
	pollStatus,
	RateLimitError,
} from './api';

const MAX_WAIT_MINUTES = MAX_WAIT_MS / 60_000;

function toItems(rows: unknown[]): INodeExecutionData[] {
	return rows.map((row) => ({
		json: (typeof row === 'object' && row !== null ? row : { data: row }) as IDataObject,
	}));
}

function noDataItem(context: IExecuteSingleFunctions, advice: string): INodeExecutionData[] {
	const url = context.getNodeParameter('url', '') as string;
	return [{ json: { warning: `No data found. ${advice}`, ...(url ? { url } : {}) } }];
}

function getTaskId(
	context: IExecuteSingleFunctions,
	response: IN8nHttpFullResponse,
	key: string,
): string {
	const id = (response.body as IDataObject | undefined)?.[key];
	if (typeof id !== 'string' || !id) {
		throw new NodeOperationError(context.getNode(), `Parsera API did not return a ${key}`);
	}
	return id;
}

/** First step for every operation: shows the API's own error text instead of a generic n8n one. */
export async function throwOnApiError(
	this: IExecuteSingleFunctions,
	items: INodeExecutionData[],
	response: IN8nHttpFullResponse,
): Promise<INodeExecutionData[]> {
	if (response.statusCode >= 400) {
		const body = response.body;
		const isRateLimit = response.statusCode === 429;
		const ErrorClass = isRateLimit ? RateLimitError : NodeOperationError;
		throw new ErrorClass(
			this.getNode(),
			getApiErrorMessage({
				statusCode: response.statusCode,
				body:
					typeof body === 'object' && body !== null
						? (body as IDataObject)
						: { detail: String(body ?? '') },
			}),
			{
				itemIndex: this.getItemIndex(),
				description: isRateLimit
					? 'Send fewer rows at once: Settings > Request Options > Batching'
					: `HTTP ${response.statusCode}`,
			},
		);
	}
	return items;
}

export async function unpackResponseData(
	this: IExecuteSingleFunctions,
	items: INodeExecutionData[],
	response: IN8nHttpFullResponse,
): Promise<INodeExecutionData[]> {
	const responseBody = response.body;

	if (typeof responseBody === 'object' && responseBody !== null && 'data' in responseBody) {
		const extractedContent = (responseBody as IDataObject).data;

		if (Array.isArray(extractedContent)) {
			return extractedContent.map(item => ({ json: item as IDataObject }));
		} else if (typeof extractedContent === 'string') {
			return [{ json: { data: extractedContent } as IDataObject }];
		} else if (typeof extractedContent === 'object' && extractedContent !== null) {
			return [{ json: extractedContent as IDataObject }];
		}
	}
	// If 'data' field is not present or not in expected format, return original items or handle error
	// For now, returning original items if 'data' is not what we expect.
	// You might want to throw an error or return a specific structure based on API contract.
	// console.warn("Response body did not contain a 'data' field or it was not an array/object:", responseBody);
	return items;
}

/** Waits for POST /extractor/extract_async. Returns the same rows as the synchronous /extract did. */
export async function pollExtractResult(
	this: IExecuteSingleFunctions,
	_items: INodeExecutionData[],
	response: IN8nHttpFullResponse,
): Promise<INodeExecutionData[]> {
	const taskId = getTaskId(this, response, 'task_id');
	const result = await pollStatus(this, {
		path: `/extractor/extract_async/${taskId}`,
		finalStatuses: ['completed', 'failed'],
	});

	if (!result) {
		throw new NodeOperationError(
			this.getNode(),
			`Extraction did not finish in ${MAX_WAIT_MINUTES} minutes (task_id: ${taskId})`,
		);
	}
	if (result.status === 'failed') {
		// Parsera often returns only the words "Extraction failed"
		const reason = String(result.error ?? '').replace(/^extraction failed\W*/i, '');
		throw new NodeOperationError(
			this.getNode(),
			`Extraction failed: ${reason || 'Parsera gave no reason. Check that the page opens, then check Proxy Country, the format of Cookies, and Columns'}`,
		);
	}

	const data = result.data;
	if (Array.isArray(data)) return toItems(data);
	return data === null || data === undefined ? [] : toItems([data]);
}

/** Waits for POST /scrapers/run_async. */
export async function pollAsyncRunResult(
	this: IExecuteSingleFunctions,
	_items: INodeExecutionData[],
	response: IN8nHttpFullResponse,
): Promise<INodeExecutionData[]> {
	const runId = getTaskId(this, response, 'run_id');
	const result = await pollStatus(this, {
		path: `/scrapers/run_async/${runId}`,
		finalStatuses: ['completed', 'completed_partial', 'failed'],
	});

	if (!result) {
		throw new NodeOperationError(
			this.getNode(),
			`Scraper run did not finish in ${MAX_WAIT_MINUTES} minutes (run_id: ${runId})`,
		);
	}
	if (result.status === 'failed') {
		throw new NodeOperationError(
			this.getNode(),
			`Scraper run failed: ${result.error || result.message || 'Parsera gave no reason. Check the URL and that this scraper works on parsera.org'}`,
		);
	}

	const data = result.data;
	let rows: unknown[] = [];
	if (Array.isArray(data)) {
		rows = data;
	} else if (typeof data === 'object' && data !== null) {
		// Generated scrapers return data keyed by URL
		rows = Object.values(data).flatMap((value) => value ?? []);
	}

	if (rows.length === 0) {
		return noDataItem(
			this,
			'Check that the page opens and looks like the page this scraper was generated from.',
		);
	}
	return toItems(rows);
}

/** Waits for POST /agent/extract. Pressing Stop in n8n also asks Parsera to stop the agent. */
export async function pollAgentExtractResult(
	this: IExecuteSingleFunctions,
	_items: INodeExecutionData[],
	response: IN8nHttpFullResponse,
): Promise<INodeExecutionData[]> {
	const taskId = getTaskId(this, response, 'task_id');

	let result: IDataObject | undefined;
	try {
		result = await pollStatus(this, {
			path: `/agent/extract/${taskId}`,
			finalStatuses: ['completed', 'failed', 'stopped'],
		});
	} catch (error) {
		if (isStopped(this)) {
			try {
				await apiRequest(ignoreStop(this), 'POST', `/agent/extract/${taskId}/stop`);
			} catch {
				// The execution is already cancelled, so there is nobody to show this error to
			}
		}
		throw error;
	}

	if (!result) {
		throw new NodeOperationError(
			this.getNode(),
			`AI agent did not finish in ${MAX_WAIT_MINUTES} minutes (task_id: ${taskId})`,
		);
	}
	if (result.status === 'failed') {
		throw new NodeOperationError(
			this.getNode(),
			`AI agent failed: ${result.error || result.message || 'unknown error'}`,
		);
	}

	const data = result.data;
	let rows: unknown[] = [];
	if (Array.isArray(data)) {
		rows = data;
	} else if (typeof data === 'object' && data !== null) {
		rows = [data];
	}

	if (rows.length === 0) {
		if (result.status === 'stopped') {
			throw new NodeOperationError(
				this.getNode(),
				'AI agent was stopped before it returned any data',
				{ description: `Task ID: ${taskId}` },
			);
		}
		return noDataItem(this, 'Check the URL and describe the data in Prompt more precisely.');
	}
	return toItems(rows);
}
