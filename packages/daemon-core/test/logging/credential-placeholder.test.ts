import { describe, expect, it } from 'vitest';
import { containsEncodedOrRawSecret, isPlaceholderCredential } from '../../src/logging/credential-redactor.js';

describe('placeholder credentials (test fixtures, docs) are not secrets', () => {
    it.each([
        'ghp_' + 'a'.repeat(36),
        'adk_test1234567890',
        'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789',
        'AKIAIOSFODNN7EXAMPLE',
        'const apiKey = "your_api_key_here";',
        'token: "<token>"',
        'Authorization: Bearer ${TOKEN}',
        'GITHUB_TOKEN=xxxxxxxxxxxxxxxx',
        'token: "{{ api_key }}"',
        'Authorization: Bearer <access_token>',
        'API_KEY="YOUR_API_KEY"',
        '/// requests, auth headers, decision answers or bearer tokens.\n-final class PhoneBridge: NSObject {',
        'Never send bearer authorization or bearer credentials in push hints.',
    ])('%s', (text) => {
        expect(containsEncodedOrRawSecret(text)).toBe(false);
    });
});

describe('real-looking credentials still block', () => {
    it.each([
        'ghp_R8mK3vQ9tP2xL7wN4bZ1hJ6cF0gD5sYeA',
        'sk-ant-api03-Q7vK2mP9xR4tL8wN3bZ6hJ1cF5gD0sYe',
        'AKIAQ3M7XK2P9V4TL8WN',
        'adk_Zq8vR2mK7pX4tL9w',
        'password = "hunter123456"',
        'Bearer synthetic123456',
        'mcp_sess_aaaaaaaaaaaa',
        'ADHDEV_MCP_SESSION_CREDENTIAL',
        '-----BEGIN OPENSSH PRIVATE KEY-----',
        // a real body with a marker / ascending run appended or prepended is still real
        'ghp_R8mK3vQ9tP2xL7wN4bZ1hJ6cF0gD5sYeAexample',
        'ghp_exampleR8mK3vQ9tP2xL7wN4bZ1hJ6cF0gD5sYeA',
        'sk-ant-api03-Q7vK2mP9xR4tL8wN3bZ6hJ1cF5gD0sYe123456',
        'adk_Zq8vR2mK7pX4tL9wabcdef',
        'api_key = "Zq8vR2mK7pX4tL9w-placeholder"',
        'Bearer Zq8vR2mK7pX4tL9w<x>',
        'AKIAQ3M7XK2P9EXAMPLE',
        // a lone brace / short x-run / empty brackets are not placeholder constructs
        "password = 'ab1cd2}'",
        "secret: 'pxxxx9'",
        'Authorization: Bearer Q7vK2<>',
        // brackets around a random value do not make it a placeholder
        'Authorization: Bearer ${Q7vK2mP9xR4tL8w}',
        'token: "{{Zq8vR2mK7pX4tL9w}}"',
        'Authorization: Bearer <Q7vK2mP9xR4tL8w>',
    ])('%s', (text) => {
        expect(containsEncodedOrRawSecret(text)).toBe(true);
    });
    it('one real token next to placeholders still blocks', () => {
        expect(containsEncodedOrRawSecret('ghp_' + 'a'.repeat(36) + '\nghp_R8mK3vQ9tP2xL7wN4bZ1hJ6cF0gD5sYeA')).toBe(true);
    });
    it('isPlaceholderCredential never exempts the session credential family', () => {
        expect(isPlaceholderCredential('mcp_sess_example')).toBe(false);
    });
});

describe('artifact refusal message', () => {
    it('names the line and the fix, never the secret', async () => {
        const { assertNotSecretContent } = await import('../../src/artifacts/artifact-path-guard.js');
        const secret = 'ghp_R8mK3vQ9tP2xL7wN4bZ1hJ6cF0gD5sYeA';
        let msg = '';
        try { assertNotSecretContent(Buffer.from(`a\nb\nconst t = '${secret}';\n`), 'text' as any); } catch (e: any) { msg = e.message; }
        expect(msg).toMatch(/line 3/);
        expect(msg).toMatch(/placeholder/);
        expect(msg).not.toContain(secret);
    });
});
