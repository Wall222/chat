import { describe, expect, it, vi } from 'vitest';
import { ConversationController } from './conversation.controller.js';

/** 构造控制器：只关心 action 路由所依赖的两个协作者。 */
function createController(overrides: {
  findById?: ReturnType<typeof vi.fn>;
  handleAction?: ReturnType<typeof vi.fn>;
}) {
  const findById = overrides.findById ?? vi.fn().mockResolvedValue({ id: 'c1' });
  const handleAction = overrides.handleAction ?? vi.fn().mockResolvedValue([]);

  const controller = new ConversationController(
    {
      findById,
      getInteractionState: vi.fn().mockResolvedValue(null),
    } as never,
    {} as never,
    {} as never,
    { handleAction } as never,
  );

  return { controller, findById, handleAction };
}

describe('ConversationController.chatStream', () => {
  it('按 step → token → done 顺序写 SSE，并在结束时关闭响应', async () => {
    const frames: string[] = [];

    // 最小可用的 Response 替身：只实现 SSE 路径真正会用到的方法。
    const response = {
      writableEnded: false,
      destroyed: false,
      setHeader: vi.fn(),
      flushHeaders: vi.fn(),
      write: vi.fn((frame: string) => {
        frames.push(frame);
      }),
      end: vi.fn(() => {
        response.writableEnded = true;
      }),
    };

    // 分析服务模拟真实行为：先报步骤，再流 token，最后返回完整结果。
    const analyze = vi.fn().mockImplementation(
      async (
        _userId: string,
        _conversationId: string,
        _input: string,
        options: {
          onStep: (step: unknown) => void;
          stream: { onToken: (chunk: string) => void };
        },
      ) => {
        options.onStep({
          agent: 'classifier',
          status: 'succeeded',
          durationMs: 1,
        });
        // 摘要子图只推送最终版本，因此这里模拟一次完整输出。
        options.stream.onToken('你好世界');
        return { status: 'completed', reply: '你好世界' };
      },
    );

    const syncInteractionState = vi.fn().mockResolvedValue(undefined);
    const controller = new ConversationController(
      {
        findById: vi.fn().mockResolvedValue({ id: 'c1' }),
        getInteractionState: vi.fn().mockResolvedValue(null),
      } as never,
      {} as never,
      { analyze } as never,
      {
        syncInteractionState,
        isAwaitingSupplement: vi.fn().mockReturnValue(false),
        buildSupplementInput: vi.fn(),
      } as never,
    );

    await controller.chatStream(
      'u1',
      'c1',
      { input: '想做登录' },
      { on: vi.fn() } as never,
      response as never,
    );

    const output = frames.join('');
    expect(output).toContain('event: step');
    expect(output).toContain('event: token');
    expect(output).toContain('"content":"你好世界"');
    expect(output).not.toContain('event: reset');
    expect(output).toContain('event: done');
    expect(response.setHeader).toHaveBeenCalledWith(
      'Content-Type',
      'text/event-stream',
    );
    expect(syncInteractionState).toHaveBeenCalledWith(
      'c1',
      {
        status: 'completed',
        reply: '你好世界',
      },
      null,
    );
    expect(response.end).toHaveBeenCalledTimes(1);
  });
});

describe('ConversationController.action', () => {
  it('校验归属、校验 action 结构并委托交互服务', async () => {
    const { controller, findById, handleAction } = createController({
      handleAction: vi.fn().mockResolvedValue([{ id: 'm1' }]),
    });

    const action = {
      type: 'confirmation' as const,
      componentId: 'submit-analysis',
      confirmed: true,
    };

    await expect(controller.action('u1', 'c1', { action })).resolves.toEqual([
      { id: 'm1' },
    ]);
    expect(findById).toHaveBeenCalledWith('c1', 'u1');
    expect(handleAction).toHaveBeenCalledWith('u1', 'c1', action);
  });

  it('非法 action 结构抛错', async () => {
    const { controller } = createController({});

    await expect(
      controller.action('u1', 'c1', { action: { type: 'nope' } }),
    ).rejects.toThrow();
  });
});
