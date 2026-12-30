import {
	DeclarativeRestApiSettings,
	IDataObject,
	IExecuteFunctions,
	IExecutePaginationFunctions,
	IExecuteSingleFunctions,
	IHttpRequestMethods,
	IHttpRequestOptions,
	INodeExecutionData,
	NodeOperationError,
	sleep,
} from 'n8n-workflow';

export const API_BASE_URL = 'https://api.parsera.org/v1';
export const MAX_WAIT_MS = 1_800_000; // 30 minutes

const ABORT_CHECK_MS = 500;
const MAX_POLL_FAILURES = 5;
const RATE_LIMIT_RESET_MS = 60_000;
const MAX_RATE_LIMIT_WAIT_MS = 7_200_000; // 2 hours, enough for about 12,000 rows

export type ApiContext = IExecuteFunctions | IExecuteSingleFunctions;

export type ApiResponse = {
	statusCode: number;
	body: IDataObject;
};

type RequestOptionsParameter = {
	proxy?: string;
	allowUnauthorizedCerts?: boolean;
	timeout?: number;
};

function parseProxy(context: ApiContext, proxy: string): IHttpRequestOptions['proxy'] {
	const match = /^(\w+):\/\/(?:([^:@/]*)(?::([^@/]*))?@)?(\[[^\]]+\]|[^:/@]+):(\d+)\/?$/.exec(proxy.trim());
	if (!match) {
		throw new NodeOperationError(context.getNode(), 'The proxy is not valid', {
			description: 'Use the format http://username:password@myproxy:3128',
		});
	}
	const [, protocol, username, password = '', host, port] = match;
	return {
		protocol,
		host,
		port: Number(port),
		...(username
			? {
					auth: {
						username: decodeURIComponent(username),
						password: decodeURIComponent(password),
					},
				}
			: {}),
	};
}

/** The node's Request Options. n8n applies them only to the requests it sends itself. */
function getRequestOptions(context: ApiContext): Partial<IHttpRequestOptions> {
	const { proxy, allowUnauthorizedCerts, timeout } = (
		'getItemIndex' in context
			? context.getNodeParameter('requestOptions', {})
			: context.getNodeParameter('requestOptions', 0, {})
	) as RequestOptionsParameter;
	return {
		...(proxy ? { proxy: parseProxy(context, proxy) } : {}),
		...(allowUnauthorizedCerts ? { skipSslCertificateValidation: true } : {}),
		...(timeout ? { timeout } : {}),
	};
}

/** Calls the Parsera API. HTTP errors are returned with their status code, not thrown. */
export async function apiRequest(
	context: ApiContext,
	method: IHttpRequestMethods,
	path: string,
	body?: IDataObject,
): Promise<ApiResponse> {
	const response = await context.helpers.httpRequestWithAuthentication.call(
		context,
		'aiScraperApi',
		{
			method,
			url: `${API_BASE_URL}${path}`,
			body,
			json: true,
			returnFullResponse: true,
			ignoreHttpStatusErrors: true,
			...getRequestOptions(context),
		},
	);

	const responseBody = response.body;
	return {
		statusCode: response.statusCode as number,
		body:
			typeof responseBody === 'object' && responseBody !== null
				? (responseBody as IDataObject)
				: { detail: responseBody as string },
	};
}

/** Turns an API error response into a message the user can act on. */
export function getApiErrorMessage({ statusCode, body }: ApiResponse): string {
	const detail = Array.isArray(body.detail)
		? (body.detail as IDataObject[]).map((entry) => entry.msg ?? JSON.stringify(entry)).join('; ')
		: String(body.detail ?? body.error ?? body.message ?? '');

	if (statusCode === 402 && /scrapers limit/i.test(detail)) {
		return 'Scrapers limit reached. Delete old scrapers or upgrade.';
	}
	if (statusCode === 429) {
		return 'Too many requests. Parsera allows 100 requests per minute, wait a minute and try again.';
	}
	return detail || `Parsera API returned an error (HTTP ${statusCode})`;
}

/**
 * Same context, but its requests still go through after Stop:
 * n8n aborts every request of a stopped execution, including one that stops the agent.
 */
export function ignoreStop(context: ApiContext): ApiContext {
	return Object.create(context, {
		getExecutionCancelSignal: { value: () => undefined },
	}) as ApiContext;
}

export function isStopped(context: ApiContext): boolean {
	return context.getExecutionCancelSignal()?.aborted === true;
}

/** Throws when the user pressed Stop (or the workflow timed out). */
export function throwIfStopped(context: ApiContext): void {
	if (isStopped(context)) {
		throw new NodeOperationError(context.getNode(), 'Execution was stopped');
	}
}

export async function waitUnlessStopped(context: ApiContext, ms: number): Promise<void> {
	const end = Date.now() + ms;
	throwIfStopped(context);
	while (Date.now() < end) {
		await sleep(Math.min(ABORT_CHECK_MS, end - Date.now()));
		throwIfStopped(context);
	}
}

/** Parsera refused the request because of its rate limit and started nothing, so it can be sent again. */
export class RateLimitError extends NodeOperationError {}

/**
 * Sends the row's request, and sends it again when Parsera is over its limit of requests per minute.
 * n8n sends all rows at once, so without this more than 100 rows would fail.
 */
export async function sendWithinRateLimit(
	this: IExecutePaginationFunctions,
	requestData: DeclarativeRestApiSettings.ResultOptions,
): Promise<INodeExecutionData[]> {
	const startTime = Date.now();
	for (;;) {
		try {
			return await this.makeRoutingRequest(requestData);
		} catch (error) {
			const isTooLong = Date.now() - startTime > MAX_RATE_LIMIT_WAIT_MS;
			if (!(error instanceof RateLimitError) || isTooLong) throw error;
		}
		await waitUnlessStopped(this, RATE_LIMIT_RESET_MS + Math.random() * 5000);
	}
}

type PollOptions = {
	path: string;
	finalStatuses: string[];
	intervalMs?: number;
	/** Check the status right away instead of waiting for the first interval. */
	immediate?: boolean;
};

/**
 * Polls a status endpoint until it reports one of the final statuses.
 * Short API or network failures are retried, because the task keeps running on Parsera.
 * Returns undefined when the task is still not finished after 30 minutes.
 */
export async function pollStatus(
	context: ApiContext,
	{ path, finalStatuses, intervalMs = 2000, immediate = false }: PollOptions,
): Promise<IDataObject | undefined> {
	const startTime = Date.now();
	let failures = 0;
	let skipWait = immediate;

	while (Date.now() - startTime < MAX_WAIT_MS) {
		if (skipWait) {
			skipWait = false;
			throwIfStopped(context);
		} else {
			await waitUnlessStopped(context, intervalMs * (failures + 1));
		}

		let response: ApiResponse;
		try {
			response = await apiRequest(context, 'GET', path);
		} catch (error) {
			failures++;
			if (failures >= MAX_POLL_FAILURES) throw error;
			continue;
		}

		if (response.statusCode === 429 || response.statusCode >= 500) {
			failures++;
			if (failures < MAX_POLL_FAILURES) continue;
		}
		if (response.statusCode >= 400) {
			throw new NodeOperationError(context.getNode(), getApiErrorMessage(response), {
				description: `HTTP ${response.statusCode} from ${path}`,
			});
		}

		failures = 0;
		if (finalStatuses.includes(response.body.status as string)) {
			return response.body;
		}
	}

	return undefined;
}
