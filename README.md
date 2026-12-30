# n8n-nodes-aiscraper

This is an n8n community node, shown in n8n as **AI Scraper by Parsera**. It lets you use the Parsera API in your n8n workflows.

## Quickstart
[![Quickstart Video](https://img.youtube.com/vi/VUzKFRuqvGM/0.jpg)](https://www.youtube.com/watch?v=VUzKFRuqvGM)

Parsera AI Scraper is a service that uses AI to extract structured data from web pages, either by providing a URL or raw HTML content. It simplifies web scraping by allowing users to define data fields through natural language descriptions, or by generating a reusable scraping API for a website.

[https://parsera.org](https://parsera.org?ref=n8n)

[n8n](https://n8n.io/) is a [fair-code licensed](https://docs.n8n.io/reference/license/) workflow automation platform.

[Installation](#installation)  
[Operations](#operations)  
[Credentials](#credentials)
[Compatibility](#compatibility)  
[Usage](#usage)
[Resources](#resources)
[Version history](#version-history)

## Installation

Follow the [installation guide](https://docs.n8n.io/integrations/community-nodes/installation/) in the n8n community nodes documentation.

## Operations

*   **Extractor**
    *   **Extract Data From a URL:** Scrape structured data from one webpage. List the fields you need in Columns.
    *   **Parse HTML Into Structured Data:** Get structured rows from HTML or text you already have.
    *   **Scrape a URL to Markdown:** Get the main content of a webpage as clean markdown.
*   **AI Agent**
    *   **Scrape a Website With an AI Browser Agent:** An AI agent browses the website, clicks, scrolls and paginates, then returns structured data.
*   **Scraping API**
    *   **Generate a Scraping API:** Generate reusable scraper code from a URL and a prompt. Takes a few minutes and needs at least 50 credits on your balance.
    *   **Run a Generated Scraping API:** Run a scraping API on similar pages, with no AI cost per run.
    *   **Get Scraping API Generation Status:** Check whether a scraping API is ready, by its ID.

### Generate a Scraping API: Use Case

| Use Case | What it does | Example |
| --- | --- | --- |
| **One Scraper for Similar Pages** (default) | Generates once and reuses the scraper for all rows and all later runs | 1,000 product pages of one store = 1 scraper |
| **Generate Many Scrapers** | Generates a scraper for each URL, 5 at a time | 10 different stores = 10 scrapers |

**One Scraper** never generates a second scraper on its own. A URL from another site, a changed prompt or changed columns give an error. Turn on **Regenerate** to replace the saved scraper, and turn it off again after the run. If the new generation fails, the node keeps the previous scraper.

If the first generation fails, the next runs show the same error and do not spend credits again. Change the prompt, or turn on **Regenerate** to try again.

n8n saves the scraper only in runs of an active workflow. Each manual test run generates a new one. If you press Stop before the scraper is ready, the next run continues with the same scraper.

**Generate Many Scrapers** keeps going when one site fails. The failed row has `status: failed` and an `error`, so filter by `status` before the next node.

Each row returns `template_id` (the scraping API ID), `status`, `name`, `url`, `sample_data` and `parameters_schema`. To scrape your pages, add **Run a Generated Scraping API** after it and set the scraper to `{{ $json.template_id }}` and the URL to `{{ $json.url }}`.

### Parameters

Some scraping APIs need inputs at run time, for example `query` = `designer` and `city` = `Berlin`. Generate a Scraping API lists them in `parameters_schema`. Add one row per parameter in **Parameters**. A parameter without a `default` is required.

### Many rows

Parsera accepts 100 requests per minute. With more rows the node waits and sends the rest later, so 1,000 pages take about 10 minutes to start. To send rows more slowly, open the node's **Settings > Request Options > Batching**, for example 40 items per batch and an interval of 30000 ms.

## Credentials

To use this node, you need to create AI Scraper credentials within n8n. This requires an API Key from Parsera.

1.  Sign up for an account at [https://parsera.org](https://parsera.org?ref=n8n).
2.  Once logged in, copy your API key from the [API section](https://parsera.org/app/api?ref=n8n) of your dashboard.
3.  In n8n, create new credentials of type "AI Scraper API".
4.  Enter the API Key obtained from Parsera into the API Key field in the n8n credential configuration.

## Compatibility

*   **n8n 1.90 or newer** is recommended. On older versions Generate Many Scrapers shows no summary, and one failed site stops the node unless On Error is set to Continue.

## Usage

This node allows you to extract structured data from websites.

**Key Parameters:**

*   **Resource:** Choose between Extractor (one page, HTML or markdown), AI Agent (browsing a website) and Scraping API (reusable scrapers).
*   **Operation:** Select the specific action based on the chosen resource.
*   **URL/Content:** Provide the target URL or raw HTML content, depending on the operation.
*   **Prompt:** General instructions for the page (Extractor), or what to do and what to extract (AI Agent, Generate a Scraping API).
*   **Columns Input Mode:**
    *   **Fields:** Define columns using a user-friendly interface with separate fields for Name, Type, and Description. This is the default and recommended for most UI-based configurations.
    *   **JSON:** Define columns as a single JSON object. This mode is powerful for programmatic use, AI tool integration, or complex schemas. The expected format is `{"your_field_name": {"description": "What to extract", "type": "string"}}`.
*   **Columns:** Depending on the selected input mode, you will either fill out individual fields or provide a JSON object.
    *   **Name:** The key for the extracted data in the output (e.g., `productName`, `price`).
    *   **Type:** The expected data type (`any`, `string`, `integer`, `number`, `bool`, `list`).
    *   **Description:** Optional. A natural language instruction telling the AI what data to look for (e.g., "The main title of the product page").
*   **Proxy Country:** Optionally route your request through a proxy in a specific country to access geo-restricted content. Ignored by generated scraping APIs.
*   **Cookies:** Optionally provide cookies as a JSON array to be sent with the request (e.g., for authenticated sessions). Format: `[{"name": "cookieName", "value": "cookieValue", "domain": ".example.com"}]`. Ignored by generated scraping APIs.
*   **Scraper Name or ID (for Run a Generated Scraping API):** Select a scraper from your Parsera account, or pass the ID from Generate a Scraping API.

The output of the node will be a list of items containing the extracted data. If a scraping API or the AI agent finds nothing, the node returns one row with a `warning`.

For more detailed examples and advanced usage, refer to the [Parsera API documentation](https://parsera.org/docs/api?ref=n8n).
If you are new to n8n, you might find the [Try it out](https://docs.n8n.io/try-it-out/) documentation helpful to get started with the platform.

## Resources

*   [n8n community nodes documentation](https://docs.n8n.io/integrations/community-nodes/)
*   [Parsera Website](https://parsera.org?ref=n8n)
*   [n8n guide on parsera.org](https://parsera.org/docs/integrations/n8n?ref=n8n)
*   [Parsera API Documentation](https://parsera.org/docs/api?ref=n8n)

## Version history

*   **0.4.0** — Renamed to AI Scraper by Parsera. Added Generate a Scraping API and Get Scraping API Generation Status, Parameters for running a scraping API, and clearer operation names and error messages. Extract Data From a URL now waits for long pages. Removed Mode: extraction always uses the standard mode. Existing workflows keep working.
*   **0.3.0** — Added Extract Markdown operation, Scraping Agent (Interact and Extract) resource, renamed old scraping agents to Reusable Scrapers, restructured resources, URL validation, polished operation names.
*   **0.2.1** — Unified API, simplified scraper interface.
*   **0.2.0** — Added templates, load available agents from API, rearranged actions.
*   **0.1.6** — Documentation updates and naming tweaks.
*   **0.1.5** — Fixed broken extractor URL, refactored to separate files.

