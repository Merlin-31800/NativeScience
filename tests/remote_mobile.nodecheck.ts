import { expect, it } from 'vitest';
import { messageBlocks, outputPreview, toolState } from '../apps/mobile/src/messagePresentation';
import type { ChatMessage, MessageBlock } from '../src/shared/types';
const tool: Extract<MessageBlock, { type: 'tool' }> = { type: 'tool', id: 'tool', toolCall: { id: 'tool', name: 'run_command', arguments: {} }, status: 'running' };
it('keeps structured text/tool order without duplicating the aggregate message text', () => {
  const blocks: MessageBlock[] = [{ type: 'text', id: 'first', content: 'before' }, tool, { type: 'text', id: 'last', content: 'after' }];
  const message: ChatMessage = { id: 'm', role: 'assistant', content: 'beforeafter', blocks, timestamp: 0 };
  expect(messageBlocks(message)).toEqual(blocks);
});
it('translates only a finished assistant empty-turn fallback', () => {
  const message: ChatMessage = { id:'m',role:'assistant',timestamp:0,content:'(No response returned from model)' };
  expect(messageBlocks(message)[0]).toMatchObject({content:'模型没有返回内容。'});
  expect(messageBlocks({...message,isStreaming:true})[0]).toMatchObject({content:message.content});
  expect(messageBlocks({...message,role:'user'})[0]).toMatchObject({content:message.content});
});
it('does not label an interrupted tool or failed result as successful', () => {
  expect(toolState(tool, false)).toBe('未完成');
  expect(toolState(tool, true)).toBe('执行中');
  expect(toolState({ ...tool, status: 'completed', result: { toolCallId: 'tool', name: 'run_command', isError: true, error: 'failed' } }, false)).toBe('失败');
});
it('retains the end of long output without mutating the underlying result', () => {
  const output = 'long-output\n'.repeat(2000) + 'last error';
  const preview = outputPreview(output);
  expect(preview.length).toBeLessThan(8100);
  expect(preview.endsWith('last error')).toBe(true);
  expect(output.length).toBeGreaterThan(20000);
});
