import {
	INodeType,
	INodeTypeDescription,
	ILoadOptionsFunctions,
	INodePropertyOptions,
} from 'n8n-workflow';
import { ProxyCountryList, ProxyCountryOption } from './proxy-countries.data';
import {
	prepareParseRequestBody,
	prepareExtractRequestBody,
	prepareExtractMarkdownRequestBody,
	prepareScrapeRequestBody,
	prepareAgentExtractRequestBody,
} from './preSend';
import { sendWithinRateLimit } from './api';
import {
	throwOnApiError,
	unpackResponseData,
	pollExtractResult,
	pollAsyncRunResult,
	pollAgentExtractResult,
} from './postReceive';
import {
	formatGeneratedScraper,
	formatGenerationStatus,
	generateScrapers,
	prepareGenerateRequest,
} from './generate';

export class AiScraper implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'AI Scraper by Parsera',
		name: 'aiScraper',
		icon: 'file:aiscraper.svg',
		group: ['transform'],
		version: 1,
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description: 'Scrape any Website with just a URL and Data Description using Parsera API (10K+ downloads)',
		defaults: {
			name: 'AI Scraper by Parsera',
			attributesInputMode: 'fields',
			prompt: '',
		},
		usableAsTool: true,
		inputs: ['main'],
		outputs: ['main'],
		credentials: [
			{
				name: 'aiScraperApi',
				required: true,
			},
		],
		requestDefaults: {
			baseURL: 'https://api.parsera.org/v1',
			headers: {
				'Content-Type': 'application/json',
			},
			json: true,
			// Errors are handled by throwOnApiError
			ignoreHttpStatusErrors: true,
		},
		// Not real pagination: n8n lets a node resend a request only here. Used where `paginate` is true
		requestOperations: { pagination: sendWithinRateLimit },
		properties: [
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				options: [
					{ name: 'Extractor', value: 'url-extractor' },
					{ name: 'AI Agent', value: 'scraping-agent' },
					{ name: 'Scraping API', value: 'reusable-scrapers' },
				],
				default: 'url-extractor',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['url-extractor'] } },
				options: [
					{
						name: 'Extract Data From a URL',
						value: 'scrapeUrl',
						description: 'Scrapes structured data from one webpage and returns rows. List the fields you need in Columns.',
						action: 'Extract data from a URL',
						routing: {
							request: {
								method: 'POST',
								url: '/extractor/extract_async',
								body: {
									url: '={{$parameter["url"]}}',
									proxy_country: '={{$parameter["proxyCountry"]}}',
								}
							},
							send: {
								preSend: [
									prepareExtractRequestBody,
								],
								paginate: true,
							},
							output: {
								postReceive: [throwOnApiError, pollExtractResult],
							},
						},
					},
					{
						name: 'Parse HTML Into Structured Data',
						value: 'parseHtml',
						description: 'Returns structured rows from HTML or text you already have. List the fields you need in Columns.',
						action: 'Parse HTML into structured data',
						routing: {
							request: {
								method: 'POST',
								url: '/parse',
								body: {
									content: '={{$parameter["content"]}}',
								}
							},
							send: {
								preSend: [
									prepareParseRequestBody,
								],
								paginate: true,
							},
							output: {
								postReceive: [throwOnApiError, unpackResponseData],
							},
						},
					},
					{
						name: 'Scrape a URL to Markdown',
						value: 'extractMarkdown',
						description: 'Returns the main content of one webpage as clean markdown text for an LLM or AI agent',
						action: 'Scrape a URL to markdown',
						routing: {
							request: {
								method: 'POST',
								url: '/extract_markdown',
								body: {
									url: '={{$parameter["url"]}}',
									proxy_country: '={{$parameter["proxyCountry"]}}',
								},
							},
							send: {
								preSend: [
									prepareExtractMarkdownRequestBody,
								],
								paginate: true,
							},
							output: {
								postReceive: [throwOnApiError, unpackResponseData],
							},
						},
					},
				],
				default: 'scrapeUrl',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['scraping-agent'] } },
				options: [
					{
						name: 'Scrape a Website With an AI Browser Agent',
						value: 'agentExtract',
						description: 'Browses the website: clicks, scrolls, paginates and fills in search fields, then returns structured data. Slower and more expensive than Extract Data From a URL.',
						action: 'Scrape a website with an AI browser agent',
						routing: {
							request: {
								method: 'POST',
								url: '/agent/extract',
								body: {
									url: '={{$parameter["url"]}}',
								}
							},
							send: {
								preSend: [
									prepareAgentExtractRequestBody,
								],
								paginate: true,
							},
							output: {
								postReceive: [throwOnApiError, pollAgentExtractResult],
							},
						},
					},
				],
				default: 'agentExtract',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['reusable-scrapers'] } },
				options: [
					{
						name: 'Generate a Scraping API',
						value: 'generateScraper',
						description: 'Generates a scraping API (scraper code) from a URL and a prompt. Takes a few minutes. Do it once, then reuse it with Run a Generated Scraping API.',
						action: 'Generate a scraping API',
						// Used only where n8n ignores customOperations, see generate.ts
						routing: {
							request: {
								method: 'GET',
							},
							send: {
								preSend: [
									prepareGenerateRequest,
								],
							},
							output: {
								postReceive: [throwOnApiError, formatGeneratedScraper],
							},
						},
					},
					{
						name: 'Get Scraping API Generation Status',
						value: 'getGenerationStatus',
						description: 'Checks whether a scraping API is ready, by its ID. Returns the status, sample data and the parameters it needs at run time.',
						action: 'Get scraping API generation status',
						routing: {
							request: {
								method: 'GET',
								url: '=/agent/{{encodeURIComponent($parameter["templateId"].trim())}}',
							},
							output: {
								postReceive: [throwOnApiError, formatGenerationStatus],
							},
						},
					},
					{
						name: 'Run a Generated Scraping API',
						value: 'runScraper',
						description: 'Runs a scraping API on a URL and returns rows. No AI cost per run. Best for scheduled and repeated jobs.',
						action: 'Run a generated scraping API',
						routing: {
							request: {
								method: 'POST',
								baseURL: 'https://api.parsera.org/v1',
								url: '/scrapers/run_async',
								body: {
									name: '={{$parameter["existingScraperName"]}}',
									url: '={{$parameter["url"] || undefined}}',
									proxy_country: '={{$parameter["proxyCountry"]}}',
								},
							},
							send: {
								preSend: [
									prepareScrapeRequestBody,
								],
								paginate: true,
							},
							output: {
								postReceive: [throwOnApiError, pollAsyncRunResult],
							},
						},
					},
				],
				default: 'runScraper',
			},
			{
				displayName: 'Use Case',
				name: 'useCase',
				type: 'options',
				noDataExpression: true,
				default: 'oneScraper',
				options: [
					{
						name: 'One Scraper for Similar Pages',
						value: 'oneScraper',
						description: 'Generate once, run on many URLs. 1,000 product pages of one store = 1 scraper.',
					},
					{
						name: 'Generate Many Scrapers',
						value: 'manyScrapers',
						description: 'Generate a scraper for each URL. 10 different stores = 10 scrapers.',
					},
				],
				displayOptions: {
					show: {
						operation: ['generateScraper'],
					},
				},
			},
			{
				displayName: 'Scraping API ID',
				name: 'templateId',
				type: 'string',
				default: '',
				required: true,
				description: 'The scraping API ID (template_id) returned by Generate a Scraping API',
				displayOptions: {
					show: {
						operation: ['getGenerationStatus'],
					},
				},
			},
			{
				displayName: 'Scraper Name or ID',
				name: 'existingScraperName',
				type: 'options',
				default: '',
				required: true,
				description: 'A scraping API you generated on parsera.org or with Generate a Scraping API. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
				typeOptions: {
					loadOptionsMethod: 'loadExistingScrapers',
				},
				displayOptions: {
					show: {
						operation: ['runScraper'],
					},
				},
			},
			{
				displayName: 'URL',
				name: 'url',
				type: 'string',
				default: '',
				required: true,
				description: 'URL of the webpage to extract data from',
				placeholder: 'https://example.com/products',
				displayOptions: {
					show: {
						operation: ['scrapeUrl', 'extractMarkdown', 'agentExtract'],
					},
				},
			},
			{
				displayName: 'URL',
				name: 'url',
				type: 'string',
				default: '',
				description: 'Optional URL of the webpage to scrape. If not provided, the scraper will use its default URL configuration.',
				placeholder: 'Enter URL (optional)',
				displayOptions: {
					show: {
						operation: ['runScraper'],
					},
				},
			},
			{
				displayName: 'URL',
				name: 'url',
				type: 'string',
				default: '',
				required: true,
				description: 'A typical page to learn from, e.g. one product page or one category page. The scraping API will work on similar pages.',
				placeholder: 'https://example.com/products/1',
				displayOptions: {
					show: {
						operation: ['generateScraper'],
					},
				},
			},
			{
				displayName: 'Parameters',
				name: 'runParameters',
				type: 'fixedCollection',
				default: {},
				description: 'Only for scraping APIs that need inputs at run time, such as a search query. Generate a Scraping API and Get Scraping API Generation Status list them in parameters_schema.',
				placeholder: 'Add Parameter',
				typeOptions: {
					multipleValues: true,
				},
				options: [
					{
						name: 'parameterValues',
						displayName: 'Parameter',
						values: [
							{
								displayName: 'Name',
								name: 'name',
								type: 'string',
								default: '',
								required: true,
								description: 'Exact name from parameters_schema, e.g. query',
							},
							{
								displayName: 'Value',
								name: 'value',
								type: 'string',
								default: '',
								description: 'Value for this run, e.g. designer',
							},
						],
					},
				],
				displayOptions: {
					show: {
						operation: ['runScraper'],
					},
				},
			},
			{
				displayName: 'Content',
				name: 'content',
				type: 'string',
				default: '',
				required: true,
				typeOptions: {
					rows: 5,
				},
				description: 'Raw HTML or text content to extract data from',
				placeholder: 'Enter HTML or text content',
				displayOptions: {
					show: {
						operation: ['parseHtml'],
					},
				},
			},
			{
				displayName: 'Prompt (Optional)',
				name: 'prompt',
				type: 'string',
				default: '',
				description: 'General instructions for the whole page, e.g. "Only products in stock" or "Prices with currency". List the fields themselves in Columns.',
				displayOptions: {
					show: {
						operation: ['scrapeUrl', 'parseHtml'],
					},
				},
				placeholder: 'Enter a prompt',
				typeOptions: {
					rows: 3,
				},
			},
			{
				displayName: 'Prompt',
				name: 'agentPrompt',
				type: 'string',
				default: '',
				required: true,
				description: 'Tell the agent what to do on the site and what to extract, e.g. "Search for red cars, click Show more, go through 10 pages of results and extract car name, rating and description."',
				placeholder: 'Extract all product names and prices',
				displayOptions: {
					show: {
						operation: ['agentExtract'],
					},
				},
				typeOptions: {
					rows: 3,
				},
			},
			{
				displayName: 'Prompt',
				name: 'agentPrompt',
				type: 'string',
				default: '',
				required: true,
				description: 'Describe what to extract and any actions before it, e.g. "Product name, price with currency, rating" or "Search for red cars, go through 5 pages and extract name, price and rating"',
				placeholder: 'Extract product name, price and rating',
				displayOptions: {
					show: {
						operation: ['generateScraper'],
					},
				},
				typeOptions: {
					rows: 3,
				},
			},
			{
				displayName: 'Regenerate',
				name: 'regenerate',
				type: 'boolean',
				default: false,
				description: 'Whether to generate a new scraper instead of reusing the saved one. Turn it on after changing the site, prompt or columns, or after a failed generation, and off again after the run.',
				displayOptions: {
					show: {
						operation: ['generateScraper'],
						useCase: ['oneScraper'],
					},
				},
			},
			{
				displayName: 'Columns Input Mode',
				name: 'attributesInputMode',
				type: 'options',
				options: [
					{
						name: 'Fields',
						value: 'fields',
						description: 'Define in separate fields'
					},
					{
						name: 'JSON',
						value: 'json',
						description: 'Define with a JSON Schema'
					},
				],
				default: 'fields',
				description: 'Select how to define columns. "JSON" is often preferred for AI tool integration or complex schemas.',
				displayOptions: {
					show: {
						operation: ['scrapeUrl', 'parseHtml'],
					},
				},
				noDataExpression: true,
			},
			{
				displayName: 'Columns',
				name: 'attributesFields',
				type: 'fixedCollection',
				default: { fieldValues: [{ fieldName: '', fieldType: 'any', fieldDescription: '' }] },
				description: 'Each column becomes a field in every row. Name it like a spreadsheet header (price, product_url).',
				placeholder: 'Add Column',
				typeOptions: {
					multipleValues: true,
					sortable: true,
				},
				options: [
					{
						name: 'fieldValues',
						displayName: 'Column Definitions',
						values: [
							{
								displayName: 'Name',
								name: 'fieldName',
								type: 'string',
								default: '',
								required: true,
								description: 'The name of the column (e.g., productName, price). This will be the key in the output JSON.',
								placeholder: 'Enter field name',
							},
							{
								displayName: 'Type',
								name: 'fieldType',
								type: 'options',
								default: 'any',
								required: true,
								description: 'The type of the column',
								options: [
									{ name: 'Any', value: 'any', description: 'Any data type' },
									{ name: 'Boolean', value: 'bool', description: 'True or false' },
									{ name: 'Integer', value: 'integer', description: 'Whole number' },
									{ name: 'List', value: 'list', description: 'An array of values' },
									{ name: 'Number', value: 'number', description: 'Number with decimals' },
									{ name: 'String', value: 'string', description: 'Text value' },
								]
							},
							{
								displayName: 'Description (Optional)',
								name: 'fieldDescription',
								type: 'string',
								default: '',
								description: 'Describe what the column should contain. Add it if the name is not enough.',
								placeholder: 'Enter column description'
							},
						],
					},
				],
				displayOptions: {
					show: {
						operation: ['scrapeUrl', 'parseHtml'],
						attributesInputMode: ['fields'],
					},
				},
			},
			{
				displayName: 'Schema (JSON)',
				name: 'attributesJson',
				type: 'json',
				default: '{\n  "example_attribute_name": {\n    "description": "Optional: Natural language description of what data to extract.",\n    "type": "string"\n  }\n}',
				description: 'Define columns as a JSON object. Each key is a field name, and its value is an object like: `{"description": "details...", "type": "string"}`. Description is optional. Allowed types: any, string, integer, number, bool, list, object.',
				typeOptions: { rows: 8 },
				displayOptions: {
					show: {
						resource: ['url-extractor'],
						operation: ['scrapeUrl', 'parseHtml'],
						attributesInputMode: ['json'],
					},
				},
			},
			// Agent and Generate: optional output schema behind a toggle
			{
				displayName: 'Define Output Schema',
				name: 'enableColumns',
				type: 'boolean',
				default: false,
				description: 'Whether to define output columns to structure the extracted data',
				displayOptions: {
					show: {
						operation: ['agentExtract', 'generateScraper'],
					},
				},
			},
			{
				displayName: 'Columns Input Mode',
				name: 'attributesInputMode',
				type: 'options',
				options: [
					{
						name: 'Fields',
						value: 'fields',
						description: 'Define in separate fields'
					},
					{
						name: 'JSON',
						value: 'json',
						description: 'Define with a JSON Schema'
					},
				],
				default: 'fields',
				description: 'Select how to define columns',
				displayOptions: {
					show: {
						operation: ['agentExtract', 'generateScraper'],
						enableColumns: [true],
					},
				},
				noDataExpression: true,
			},
			{
				displayName: 'Columns',
				name: 'attributesFields',
				type: 'fixedCollection',
				default: { fieldValues: [] },
				description: 'Each column becomes a field in every row. Name it like a spreadsheet header (price, product_url). Columns give more accurate and consistent results.',
				placeholder: 'Add Column',
				typeOptions: {
					multipleValues: true,
					sortable: true,
				},
				options: [
					{
						name: 'fieldValues',
						displayName: 'Column Definitions',
						values: [
							{
								displayName: 'Name',
								name: 'fieldName',
								type: 'string',
								default: '',
								required: true,
								description: 'The name of the column (e.g., productName, price). This will be the key in the output JSON.',
								placeholder: 'Enter field name',
							},
							{
								displayName: 'Type',
								name: 'fieldType',
								type: 'options',
								default: 'any',
								required: true,
								description: 'The type of the column',
								options: [
									{ name: 'Any', value: 'any', description: 'Any data type' },
									{ name: 'Boolean', value: 'bool', description: 'True or false' },
									{ name: 'Integer', value: 'integer', description: 'Whole number' },
									{ name: 'List', value: 'list', description: 'An array of values' },
									{ name: 'Number', value: 'number', description: 'Number with decimals' },
									{ name: 'String', value: 'string', description: 'Text value' },
								]
							},
							{
								displayName: 'Description (Optional)',
								name: 'fieldDescription',
								type: 'string',
								default: '',
								description: 'Describe what the column should contain. Add it if the name is not enough.',
								placeholder: 'Enter column description'
							},
						],
					},
				],
				displayOptions: {
					show: {
						operation: ['agentExtract', 'generateScraper'],
						enableColumns: [true],
						attributesInputMode: ['fields'],
					},
				},
			},
			{
				displayName: 'Schema (JSON)',
				name: 'attributesJson',
				type: 'json',
				default: '{\n  "example_attribute_name": {\n    "description": "Optional: Natural language description of what data to extract.",\n    "type": "string"\n  }\n}',
				description: 'Define columns as a JSON object',
				typeOptions: { rows: 8 },
				displayOptions: {
					show: {
						operation: ['agentExtract', 'generateScraper'],
						enableColumns: [true],
						attributesInputMode: ['json'],
					},
				},
			},
			{
				displayName: 'Proxy Country',
				name: 'proxyCountry',
				type: 'options',
				default: '',
				options: ProxyCountryList.map((country: ProxyCountryOption) => ({
					name: country.name,
					value: country.value,
				})),
				description: 'Route request through a proxy in the selected country to access geo-specific content. Generated scraping APIs ignore it.',
				displayOptions: { show: { operation: ['scrapeUrl', 'extractMarkdown', 'runScraper'] } },
			},
			{
				displayName: 'Cookies',
				name: 'cookies',
				type: 'json',
				default: '[]',
				description: 'Optional. Provide cookies as a JSON array of objects, e.g., `[{"name": "session", "value": "abc", "domain": ".example.com"}]`. Generated scraping APIs ignore them.',
				displayOptions: { show: { operation: ['scrapeUrl', 'runScraper'] } },
			},
		]
	} as INodeTypeDescription;

	customOperations = {
		'reusable-scrapers': {
			generateScraper: generateScrapers,
		},
	};

	methods = {
		loadOptions: {
			async loadExistingScrapers(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				// Fetch scrapers/templates from unified v1/scrapers endpoint
				// This endpoint returns both templates and old scrapers (with "scraper:" prefix)
				try {
					const scrapersResponse = await this.helpers.requestWithAuthentication.call(this, 'aiScraperApi', {
						method: 'GET',
						baseURL: 'https://api.parsera.org/v1',
						url: '/scrapers',
						json: true,
					});

					const scrapers = Array.isArray(scrapersResponse) ? scrapersResponse : [];
					
					const scraperOptions = scrapers.map((scraper: any) => ({
						name: scraper.name || scraper.id,
						value: scraper.id, // ID already includes "scraper:" prefix for old scrapers
						description: scraper.id,
					}));
					
					return scraperOptions;
				} catch (error) {
					// Return empty array if endpoint is unavailable
					return [];
				}
			},
		},
	};
}
