import { describe, expect, it } from 'vitest';
import { requirementPromptTemplate } from './requirement.prompt-builder.js';

const input = '用户注册时必须绑定手机号，密码至少8位';

describe('requirementPromptTemplate', () => {
  it('将输入渲染为系统消息和需求抽取消息', async () => {
    const messages = await requirementPromptTemplate.formatMessages({ input });

    expect(messages).toHaveLength(2);
    expect(messages[0].content).toBe('你是一名需求结构化抽取助手');
    expect(messages[1].content).toBe(
      '请从下面文本中抽取 action、constraints、entities：\n用户注册时必须绑定手机号，密码至少8位',
    );
  });
});
