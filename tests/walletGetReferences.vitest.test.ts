import { describe, it, expect, vi } from 'vitest';
import {
  type WalletToolCaller,
  type GetReferencesEntityType,
  callGetReferences,
  evaluateEntityReferences,
  WALLET_MCP_TOOL_NAMES,
  WALLET_MCP_ALLOWED_TOOL_NAMES,
  WalletMcpClientService,
} from '../src/wallet/index.js';

function createMockToolCaller(mockResponse: unknown = {}) {
  const mockCallMcpTool = vi.fn().mockResolvedValue(mockResponse);
  const caller: WalletToolCaller = { callMcpTool: mockCallMcpTool };
  return { caller, mockCallMcpTool };
}

function createClientWithMockedTool(mockImplementation: (toolName: string, args?: Record<string, unknown>) => Promise<unknown>) {
  const client = new WalletMcpClientService('https://wallet.example.com', 'dummy-token');
  const spyCallMcpTool = vi
    .spyOn(client, 'callMcpTool')
    .mockImplementation(mockImplementation as never);
  return { client, spyCallMcpTool };
}

const emptyKind = { ids: [] as string[], total: 0, limit: 50, hasMore: false };

/** Full reference kind set upstream returns, with per-kind overrides. */
function referenceEntry(overrides: Record<string, unknown> = {}) {
  return {
    records: { field: 'categoryId', ...emptyKind },
    standingOrders: { field: 'categoryId', ...emptyKind },
    budgets: { field: 'categoryIds', ...emptyKind },
    recordRules: { field: 'categoryId', ...emptyKind },
    other: { field: 'categoryId', ...emptyKind },
    ...overrides,
  };
}

const cleanEntry = referenceEntry();

describe('get_references tool registration', () => {
  it('registers get_references in tool names and allowed tool names', () => {
    expect(WALLET_MCP_TOOL_NAMES.GET_REFERENCES).toBe('get_references');
    expect(WALLET_MCP_ALLOWED_TOOL_NAMES).toContain('get_references');
  });
});

describe('callGetReferences', () => {
  it.each<GetReferencesEntityType>(['records', 'categories', 'accounts', 'labels'])(
    'dispatches get_references with type %s and batch ids',
    async type => {
      const expectedResponse = { 'entity-1': cleanEntry, 'entity-2': cleanEntry };
      const { caller, mockCallMcpTool } = createMockToolCaller(expectedResponse);

      const result = await callGetReferences(caller, {
        type,
        ids: ['entity-1', 'entity-2'],
      });

      expect(mockCallMcpTool).toHaveBeenCalledWith('get_references', {
        type,
        ids: ['entity-1', 'entity-2'],
      });
      expect(result).toEqual(expectedResponse);
    }
  );
});

describe('evaluateEntityReferences', () => {
  it('reports canDelete when no entity has active references', () => {
    const result = evaluateEntityReferences('categories', ['cat-1'], {
      'cat-1': cleanEntry,
    });

    expect(result.hasActiveReferences).toBe(false);
    expect(result.canDelete).toBe(true);
    expect(result.blockers).toEqual([]);
    expect(result.unresolved).toEqual([]);
    expect(result.message).toBeUndefined();
  });

  it('maps active references to blockers with actionable feedback', () => {
    const result = evaluateEntityReferences('categories', ['cat-1', 'cat-2'], {
      'cat-1': referenceEntry({
        records: { field: 'categoryId', ids: ['rec-1'], total: 3, limit: 50, hasMore: false },
        budgets: { field: 'categoryIds', ids: ['bgt-1'], total: 1, limit: 50, hasMore: false },
      }),
      'cat-2': cleanEntry,
    });

    expect(result.hasActiveReferences).toBe(true);
    expect(result.canDelete).toBe(false);
    expect(result.blockers).toHaveLength(1);
    expect(result.blockers[0]).toMatchObject({
      id: 'cat-1',
      totalReferences: 4,
      referencesByKind: { records: 3, budgets: 1 },
    });
    expect(result.message).toContain('3 record(s), 1 budget(s)');
    expect(result.message).toContain('Remove or reassign those references first');
  });

  it('falls back to returned ids when total is absent', () => {
    const result = evaluateEntityReferences('labels', ['lbl-1'], {
      'lbl-1': referenceEntry({
        records: { field: 'labelIds', ids: ['rec-1', 'rec-2'] },
      }),
    });

    expect(result.blockers[0].totalReferences).toBe(2);
    expect(result.canDelete).toBe(false);
  });

  it('maps per-ID errors and missing entries to unresolved', () => {
    const result = evaluateEntityReferences('accounts', ['acc-missing', 'acc-wrong', 'acc-absent'], {
      'acc-missing': { error: 'not found' },
      'acc-wrong': {
        error: 'type_mismatch',
        actualType: 'category',
        message: 'ID exists as a category, not an account.',
      },
    });

    expect(result.hasActiveReferences).toBe(false);
    expect(result.canDelete).toBe(false);
    expect(result.unresolved).toHaveLength(3);
    expect(result.unresolved[0]).toMatchObject({ id: 'acc-missing', error: 'not found' });
    expect(result.unresolved[1]).toMatchObject({
      id: 'acc-wrong',
      error: 'type_mismatch',
      actualType: 'category',
    });
    expect(result.unresolved[2]).toMatchObject({ id: 'acc-absent', error: 'not found' });
    expect(result.message).toContain('Cannot verify references');
  });

  it.each([
    ['empty object entry', { 'cat-1': {} }],
    ['array entry', { 'cat-1': [] }],
    ['unknown-fields-only entry', { 'cat-1': { somethingElse: { total: 0 } } }],
    ['malformed reference kind', { 'cat-1': { records: 'none' } }],
    ['partial kind set', { 'cat-1': { records: { total: 0 } } }],
    ['kind without a count', { 'cat-1': referenceEntry({ records: {} }) }],
    ['string total', { 'cat-1': referenceEntry({ records: { total: '3' } }) }],
    ['negative total', { 'cat-1': referenceEntry({ records: { total: -2 } }) }],
    ['fractional total', { 'cat-1': referenceEntry({ records: { total: 1.5 } }) }],
    ['non-string error', { 'cat-1': referenceEntry({ error: { code: 'x' } }) }],
    ['non-object response', 'unexpected'],
    ['array response', [{ records: { total: 0 } }]],
    ['null response', null],
  ])('fails closed on %s', (_label, response) => {
    const result = evaluateEntityReferences('categories', ['cat-1'], response);

    expect(result.canDelete).toBe(false);
    expect(result.hasActiveReferences).toBe(false);
    expect(result.unresolved).toHaveLength(1);
    expect(result.unresolved[0].id).toBe('cat-1');
  });

  it('counts unknown future reference kinds as blockers', () => {
    const result = evaluateEntityReferences('categories', ['cat-1'], {
      'cat-1': referenceEntry({ goals: { ids: ['goal-1'], total: 5 } }),
    });

    expect(result.canDelete).toBe(false);
    expect(result.blockers[0]).toMatchObject({
      totalReferences: 5,
      referencesByKind: { goals: 5 },
    });
  });

  it('reports blockers and unresolved ids together in the message', () => {
    const result = evaluateEntityReferences('labels', ['lbl-1', 'lbl-2'], {
      'lbl-1': referenceEntry({
        records: { field: 'labelIds', ids: ['rec-1'], total: 1 },
      }),
      'lbl-2': { error: 'not found' },
    });

    expect(result.canDelete).toBe(false);
    expect(result.message).toContain('Cannot delete labels yet');
    expect(result.message).toContain('Cannot verify references');
    expect(result.message).toContain('lbl-2');
  });
});

describe('WalletMcpClientService.checkEntityReferences', () => {
  it('trims, deduplicates, and resolves a batch of ids in one call', async () => {
    const { client, spyCallMcpTool } = createClientWithMockedTool(async () => ({
      'cat-1': cleanEntry,
      'cat-2': cleanEntry,
    }));

    const result = await client.checkEntityReferences('categories', [
      ' cat-1 ',
      'cat-2',
      'cat-1',
      '',
    ]);

    expect(spyCallMcpTool).toHaveBeenCalledTimes(1);
    expect(spyCallMcpTool).toHaveBeenCalledWith('get_references', {
      type: 'categories',
      ids: ['cat-1', 'cat-2'],
    });
    expect(result.ids).toEqual(['cat-1', 'cat-2']);
    expect(result.canDelete).toBe(true);
  });

  it('accepts a single id and surfaces active dependency feedback', async () => {
    const { client } = createClientWithMockedTool(async () => ({
      'acc-1': referenceEntry({
        records: { field: 'accountId', ids: ['rec-1'], total: 12, limit: 50, hasMore: false },
        other: { field: 'accountId', ids: ['goal-1'], total: 1, limit: 50, hasMore: false },
      }),
    }));

    const result = await client.checkEntityReferences('accounts', 'acc-1');

    expect(result.canDelete).toBe(false);
    expect(result.message).toContain('12 record(s), 1 other reference(s)');
  });

  it('rejects batches larger than the upstream per-request limit without dispatching', async () => {
    const ids = Array.from({ length: 21 }, (_, index) => `rec-${index + 1}`);
    const { client, spyCallMcpTool } = createClientWithMockedTool(async () => ({}));

    await expect(client.checkEntityReferences('records', ids)).rejects.toThrow(
      'Maximum 20 entity IDs'
    );
    expect(spyCallMcpTool).not.toHaveBeenCalled();
  });

  it('propagates upstream dispatch failures instead of fabricating a verdict', async () => {
    const { client } = createClientWithMockedTool(async () => {
      throw new Error('upstream unavailable');
    });

    await expect(client.checkEntityReferences('accounts', ['acc-1'])).rejects.toThrow(
      'upstream unavailable'
    );
  });

  it('rejects empty ids and unsupported types without dispatching', async () => {
    const { client, spyCallMcpTool } = createClientWithMockedTool(async () => ({}));

    await expect(client.checkEntityReferences('labels', [' ', ''])).rejects.toThrow(
      'No valid entity IDs'
    );
    await expect(
      client.checkEntityReferences('budgets' as GetReferencesEntityType, ['bgt-1'])
    ).rejects.toThrow('Unsupported entity type');
    expect(spyCallMcpTool).not.toHaveBeenCalled();
  });

  it('delegates callGetReferences through the client', async () => {
    const { client, spyCallMcpTool } = createClientWithMockedTool(async () => ({
      'lbl-1': cleanEntry,
    }));

    await client.callGetReferences({ type: 'labels', ids: ['lbl-1'] });

    expect(spyCallMcpTool).toHaveBeenCalledWith('get_references', {
      type: 'labels',
      ids: ['lbl-1'],
    });
  });
});
