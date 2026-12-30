import {
    IAuthenticateGeneric,
    ICredentialType,
    INodeProperties,
    ICredentialTestRequest
} from 'n8n-workflow';

export class AIScraperApi implements ICredentialType {
    name = 'aiScraperApi';
    displayName = 'AI Scraper API';
    documentationUrl = 'https://parsera.org/docs/api?ref=n8n';
    properties: INodeProperties[] = [
        {
            displayName: 'API Key',
            name: 'apiKey',
            type: 'string',
            typeOptions: {
                password: true,
            },
            default: '',
            required: true,
            description: 'Get your API key at <a href="https://parsera.org/app/api?ref=n8n">parsera.org</a>, in the API section of your dashboard',
        },
    ];
    authenticate: IAuthenticateGeneric = {
        type: 'generic',
        properties: {
            headers: {
                'X-API-KEY': '={{$credentials.apiKey}}',
            },
        },
    };
    test: ICredentialTestRequest = {
        request: {
            baseURL: 'https://api.parsera.org/v1',
            url: '/scrapers',
        },
    };
}
